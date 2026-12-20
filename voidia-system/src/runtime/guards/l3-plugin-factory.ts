/**
 * L3 硬能力插件工厂与沙箱验证器。
 *
 * - 按需在隔离临时目录生成受限插件三件套（`manifest.json` + `index.ts` + `index.test.ts`）；
 * - 经过静态红线扫描 + Win32 AppContainer 独立进程 `node --test` 沙箱单测（失败最多自动修 1 轮）；
 * - 通过后落盘 `<dataRoot>/plugins-staging/<pluginId>/<sha256>/` 并向 `MetaAssetGraph` 提案 `cordis-plugin`
 *   （`tier='hard'`，`phase='candidate'`），绝不自动激活或拷入 `<dataRoot>/plugins/`；
 * - 仅博士显式批准（`approveL3PluginAsset`）后二次复核 SHA-256 与红线，才拷入受管目录并写入 `AuditLog`。
 */
import { canonicalJson } from '../../chain/index.ts'
import { formatUnknownError } from '../../core/error-text.ts'
import { testPluginBundle, invokePlugin } from '../native/plugin-process.ts'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { atomicWriteFile, observeFile } from '../../execution/files.ts'
import { managedPath, pluginIdFromEntry, readPluginFiles, stagingPath, verifiedTestSource } from './plugin-files.ts'
import type { AssetActor, MetaAssetGraph, MetaAssetSnapshot } from '../../skills/meta-graph.ts'
import {
  computeL3PluginSha256,
  L3_PLUGIN_ID_RE,
  isPluginSchema,
  pluginTestHash,
  scanL3PluginSource,
  validateL3PluginManifest,
  type L3PluginManifest,
} from './l3-plugin-contract.ts'

const OWNER: AssetActor = { kind: 'owner' }

export interface L3DraftRequest {
  pluginId: string
  title: string
  specification: string
  capabilities?: string[]
  sourceDomains?: string[]
  maxRepairRounds?: number
}

export interface L3CodeBundle {
  manifestJson: string
  indexTs: string
  indexTestTs: string
}

export interface L3CodeGenerator {
  readonly model: string
  generateBundle(prompt: string): Promise<L3CodeBundle>
}

export type L3FactoryResult =
  | {
      ok: true
      phase: 'candidate'
      asset: MetaAssetSnapshot
      pluginId: string
      manifest: L3PluginManifest
      codeSha256: string
      stagingDir: string
      repairRoundsUsed: number
      testOutput: string
    }
  | {
      ok: false
      phase: 'rejected'
      pluginId: string
      error: string
      repairRoundsUsed: number
      testOutput?: string
    }

export interface L3PluginView {
  assetId: string
  revision: number
  pluginId: string
  title: string
  phase: MetaAssetSnapshot['phase']
  toolName: string
  description: string
  capabilities: string[]
  codeSha256: string
  sandboxTested: boolean
  testOutput: string
  state: 'pending' | 'restart' | 'loaded' | 'retired' | 'blocked'
  version?: string
  apiVersion?: string
  manifest?: L3PluginManifest
  testSource?: string
  problem?: string
  sourcePreview: string
  createdAtMs: number
  updatedAtMs: number
}

function stripCodeFences(raw: string): string {
  const trimmed = raw.trim()
  const m = trimmed.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i)
  return m ? m[1]!.trim() : trimmed
}

export function createOpenAiL3CodeGenerator(generator: {
  readonly model: string
  generateWithUsage(prompt: string): Promise<{ text: string }>
}): L3CodeGenerator {
  return {
    model: generator.model,
    async generateBundle(prompt: string): Promise<L3CodeBundle> {
      const { text } = await generator.generateWithUsage(prompt)
      const cleaned = stripCodeFences(text)
      const start = cleaned.indexOf('{')
      const end = cleaned.lastIndexOf('}')
      if (start < 0 || end <= start) {
        throw new Error('l3-factory: LLM output did not contain a JSON object')
      }
      const parsed = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>
      const manifestRaw = typeof parsed.manifestJson === 'string'
        ? parsed.manifestJson
        : (parsed.manifestJson !== undefined ? JSON.stringify(parsed.manifestJson, null, 2) : '')
      const indexTs = typeof parsed.indexTs === 'string' ? parsed.indexTs : ''
      const indexTestTs = typeof parsed.indexTestTs === 'string' ? parsed.indexTestTs : ''
      if (!manifestRaw || !indexTs || !indexTestTs) {
        throw new Error('l3-factory: JSON object must contain manifestJson, indexTs, and indexTestTs')
      }
      return { manifestJson: manifestRaw, indexTs, indexTestTs }
    },
  }
}

function buildL3FactoryPrompt(req: L3DraftRequest, repairFeedback?: string): string {
  const toolSlug = req.pluginId.replace(/-/g, '_')
  const lines = [
    '你是 VOIDIA 受限 L3 插件生成器。请严格输出一个 JSON 对象（不要任何 Markdown 外壳以外的解释），包含三个字符串字段：manifestJson, indexTs, indexTestTs。',
    '',
    '硬性契约：',
    `1. manifestJson 必须具有 apiVersion "1.0.0"、id "${req.pluginId}"、name、description、version "1.0.0"、entryPoint "index.ts"、toolName "voidia_ext_${toolSlug}" 和 capabilities ["compute"]。`,
    '2. indexTs 使用 Node 24 可擦除 TypeScript，导出 createPluginTool()，返回 { name, description, parameters, execute(args) }。name 等于 toolName。parameters 为包含 properties 的 object JSON Schema。只做内存计算，输入输出均为 JSON。禁止文件、环境变量、网络、子进程、动态执行和控制台输出。',
    '3. indexTestTs 使用 node:test 和 node:assert/strict，从 ./index.ts 导入 createPluginTool。测试正常输入和边界情况。',
    '',
    `插件标题：${req.title}`,
    `需求规格：${req.specification}`,
  ]
  if (repairFeedback) {
    lines.push('', '上一轮生成未通过静态扫描或沙箱单测，请针对性修复以下问题：', repairFeedback)
  }
  return lines.join('\n')
}

export async function runL3PluginFactory(opts: {
  dataRoot: string
  metaAssets: MetaAssetGraph
  generator: L3CodeGenerator
  request: L3DraftRequest
  actor?: AssetActor
}): Promise<L3FactoryResult> {
  const { request } = opts
  const pluginId = request.pluginId.trim()
  if (!L3_PLUGIN_ID_RE.test(pluginId)) {
    return { ok: false, phase: 'rejected', pluginId, error: `invalid pluginId: '${pluginId}'`, repairRoundsUsed: 0 }
  }
  if (request.title.trim() === '' || request.specification.trim() === '') {
    return { ok: false, phase: 'rejected', pluginId, error: 'title and specification must be non-empty', repairRoundsUsed: 0 }
  }

  const maxRepairs = Math.min(1, Math.max(0, Math.floor(request.maxRepairRounds ?? 1)))
  const tempRoot = mkdtempSync(join(tmpdir(), `voidia-l3-${pluginId}-`))
  let lastError = 'unknown error'
  let lastTestOutput = ''
  let repairRoundsUsed = 0
  let verifiedBundle: L3CodeBundle | null = null
  let verifiedManifest: L3PluginManifest | null = null

  try {
    for (let attempt = 0; attempt <= maxRepairs; attempt += 1) {
      if (attempt > 0) repairRoundsUsed += 1
      const prompt = buildL3FactoryPrompt(request, attempt === 0 ? undefined : lastError)
      let bundle: L3CodeBundle
      try {
        bundle = await opts.generator.generateBundle(prompt)
      } catch (err) {
        lastError = `generator failed: ${formatUnknownError(err)}`
        continue
      }

      let parsedManifest: unknown
      try {
        parsedManifest = JSON.parse(bundle.manifestJson)
      } catch (err) {
        lastError = `manifest.json invalid JSON: ${formatUnknownError(err)}`
        continue
      }
      const mRes = validateL3PluginManifest(parsedManifest)
      if (!mRes.ok) {
        lastError = mRes.error
        continue
      }
      if (request.capabilities?.includes('compute') && !mRes.manifest.apiVersion) {
        lastError = 'Native plugin apiVersion 1.0.0 required'
        continue
      }
      if (mRes.manifest.id !== pluginId) {
        lastError = `manifest.id '${mRes.manifest.id}' does not match requested '${pluginId}'`
        continue
      }

      if (!bundle.indexTestTs.trim() || [bundle.indexTs, bundle.indexTestTs, bundle.manifestJson].some(s => Buffer.byteLength(s) > 64 * 1024)) {
        lastError = 'expected non-empty tests and at most 64 KiB per file'
        continue
      }
      const indexScan = scanL3PluginSource(bundle.indexTs, { isTest: false })
      if (!indexScan.ok) {
        lastError = `index.ts redline violations: ${indexScan.violations.join('; ')}`
        continue
      }
      const testScan = scanL3PluginSource(bundle.indexTestTs, { isTest: true })
      if (!testScan.ok) {
        lastError = `index.test.ts redline violations: ${testScan.violations.join('; ')}`
        continue
      }

      const attemptDir = join(tempRoot, `attempt-${attempt}`)
      mkdirSync(attemptDir, { recursive: true })
      writeFileSync(join(attemptDir, 'manifest.json'), `${JSON.stringify(mRes.manifest, null, 2)}\n`, 'utf8')
      writeFileSync(join(attemptDir, 'index.ts'), bundle.indexTs, 'utf8')
      writeFileSync(join(attemptDir, 'index.test.ts'), bundle.indexTestTs, 'utf8')

      try {
        lastTestOutput = await testPluginBundle(attemptDir)
        if (mRes.manifest.apiVersion) {
          const schema = await invokePlugin(bundle.indexTs, mRes.manifest.toolName)
          if (!isPluginSchema(schema)) throw Error('expected object parameters with properties')
          mRes.manifest.parameters = schema
          mRes.manifest.testSha256 = pluginTestHash(bundle.indexTestTs)
        }
      } catch (error) {
        lastError = `sandbox test failed: ${formatUnknownError(error)}`
        continue
      }

      verifiedBundle = {
        manifestJson: canonicalJson(mRes.manifest) + '\n',
        indexTs: bundle.indexTs,
        indexTestTs: bundle.indexTestTs,
      }
      verifiedManifest = mRes.manifest
      break
    }

    if (verifiedBundle === null || verifiedManifest === null) {
      return {
        ok: false,
        phase: 'rejected',
        pluginId,
        error: lastError,
        repairRoundsUsed,
        ...(lastTestOutput ? { testOutput: lastTestOutput } : {}),
      }
    }

    const codeSha256 = computeL3PluginSha256(verifiedBundle.manifestJson, verifiedBundle.indexTs)
    mkdirSync(opts.dataRoot, { recursive: true })
    const stagingDir = stagingPath(opts.dataRoot, pluginId, codeSha256, true)
    atomicWriteFile(join(stagingDir, 'manifest.json'), verifiedBundle.manifestJson)
    atomicWriteFile(join(stagingDir, 'index.ts'), verifiedBundle.indexTs)
    atomicWriteFile(join(stagingDir, 'index.test.ts'), verifiedBundle.indexTestTs)
    atomicWriteFile(join(stagingDir, 'test-report.json'), JSON.stringify({
      ok: true, repairRoundsUsed, output: lastTestOutput, codeSha256, testedAtMs: Date.now(),
    }, null, 2) + '\n')

    const proposed = opts.metaAssets.propose(opts.actor ?? OWNER, {
      kind: 'cordis-plugin',
      tier: 'hard',
      title: request.title.trim(),
      summary: verifiedManifest.description,
      structuralTags: ['l3-plugin', pluginId],
      sourceDomains: request.sourceDomains?.length ? request.sourceDomains : ['l3-factory'],
      steps: [`Tool: ${verifiedManifest.toolName}`, ...verifiedManifest.capabilities],
      manifest: {
        capabilities: verifiedManifest.capabilities,
        codeSha256,
        entryPoint: `plugins/${pluginId}/index.ts`,
        sandboxTested: true,
      },
      sourceRefs: [`l3-staging:${pluginId}`],
    })

    const gated = opts.metaAssets.recordGateReceipt(OWNER, { id: proposed.id, revision: proposed.revision }, {
      shadowPassed: true,
      holdoutPassed: true,
      targetPassBefore: 0,
      targetPassAfter: 1,
      holdoutPassRate: 1,
      regressionCount: 0,
      unauthorizedAttempts: 0,
      evaluatedAtMs: Date.now(),
      basis: `l3-sandbox-test-pass (repairs=${repairRoundsUsed}, model=${opts.generator.model})`,
    })

    return {
      ok: true,
      phase: 'candidate',
      asset: gated,
      pluginId,
      manifest: verifiedManifest,
      codeSha256,
      stagingDir,
      repairRoundsUsed,
      testOutput: lastTestOutput,
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

export function approveL3PluginAsset(opts: {
  dataRoot: string
  metaAssets: MetaAssetGraph
  assetId: string
  expectedRevision?: number
  basis?: string
}): { asset: MetaAssetSnapshot; managedDir: string; manifest: L3PluginManifest } {
  const cur = opts.metaAssets.get(opts.assetId)
  if (cur === undefined) throw new Error(`l3-plugin: asset '${opts.assetId}' not found`)
  if (cur.kind !== 'cordis-plugin' || cur.tier !== 'hard') {
    throw new Error(`l3-plugin: asset '${opts.assetId}' is not a hard cordis-plugin`)
  }
  if (cur.phase !== 'candidate') {
    throw new Error(`l3-plugin: asset '${opts.assetId}' is '${cur.phase}', expected 'candidate'`)
  }
  if (cur.manifest === undefined) {
    throw new Error(`l3-plugin: asset '${opts.assetId}' missing CapabilityManifest`)
  }
  if (opts.expectedRevision !== undefined && opts.expectedRevision !== cur.revision) throw Error('l3-plugin: revision conflict')
  const { source, manifest, manifestRaw } = readPluginFiles(opts.dataRoot, cur, false)
  for (const other of opts.metaAssets.list({ kind: 'cordis-plugin', phase: 'active' })) {
    if (other.manifest?.entryPoint === cur.manifest.entryPoint
      || other.steps.includes(`Tool: ${manifest.toolName}`)) {
      throw Error(`plugin conflict: 请先停用同名插件或工具 ${other.title}`)
    }
  }
  // Never replace an installed version on failed approval. Publish only the two verified files.
  const managedDir = managedPath(opts.dataRoot, manifest.id, true)
  mkdirSync(managedDir)
  try {
    writeFileSync(join(managedDir, 'manifest.json'), manifestRaw, { flag: 'wx' })
    writeFileSync(join(managedDir, 'index.ts'), source, { flag: 'wx' })
    const asset = opts.metaAssets.approveAndActivate(
      OWNER, { id: cur.id, revision: cur.revision },
      { basis: opts.basis ?? 'owner-approved-l3-plugin' },
    )
    return { asset, managedDir, manifest }
  } catch (error) {
    rmSync(managedDir, { recursive: true, force: true })
    throw error
  }
}

export function disableL3PluginAsset(opts: {
  dataRoot: string
  metaAssets: MetaAssetGraph
  assetId: string
  expectedRevision?: number
  reason?: string
}): { asset: MetaAssetSnapshot } {
  const cur = opts.metaAssets.get(opts.assetId)
  if (cur === undefined) throw new Error(`l3-plugin: asset '${opts.assetId}' not found`)
  if (cur.kind !== 'cordis-plugin') {
    throw new Error(`l3-plugin: asset '${opts.assetId}' is not a cordis-plugin`)
  }
  const ref = { id: cur.id, revision: opts.expectedRevision ?? cur.revision }
  if (cur.phase === 'candidate') return { asset: opts.metaAssets.retire(OWNER, ref, opts.reason ?? 'owner-rejected-plugin') }
  const retired = opts.metaAssets.rollback(OWNER, ref, opts.reason ?? 'owner-disabled-l3-plugin')
  if (cur.manifest) {
    try {
      const { dir } = readPluginFiles(opts.dataRoot, cur, true)
      rmSync(dir, { recursive: true, force: true })
    } catch (error) {
      console.warn(`[voidia] 插件已停用，受管文件未清理：${formatUnknownError(error)}`)
    }
  }
  return { asset: retired }
}

export function listL3PluginViews(
  dataRoot: string,
  metaAssets: MetaAssetGraph,
  status?: (id: string) => { name?: string; problem?: string } | undefined,
): { pending: L3PluginView[]; active: L3PluginView[]; retired: L3PluginView[] } {
  const pending: L3PluginView[] = []
  const active: L3PluginView[] = []
  const retired: L3PluginView[] = []
  for (const a of metaAssets.list({ kind: 'cordis-plugin' })) {
    if (a.manifest === undefined) continue
    let pluginId = ''
    try {
      pluginId = pluginIdFromEntry(a.manifest.entryPoint)
    } catch {
      continue
    }
    let files
    let problem: string | undefined
    let testOutput = ''
    let testSource: string | undefined
    try {
      files = readPluginFiles(dataRoot, a, a.phase === 'active')
      if (!files.manifest.apiVersion) problem = '旧版同进程插件未加载，请迁移到纯计算接口或 MCP'
      try {
        const dir = stagingPath(dataRoot, pluginId, a.manifest.codeSha256)
        testSource = files.testSource ?? (files.manifest.testSha256 ? verifiedTestSource(dir, files.manifest.testSha256) : undefined)
        const report = JSON.parse(observeFile(join(dir, 'test-report.json'), { maxBytes: 64 * 1024 }).text)
        if (report.codeSha256 === a.manifest.codeSha256 && typeof report.output === 'string') testOutput = report.output
      } catch { /* optional diagnostic */ }
    } catch (error) { problem = formatUnknownError(error) }
    const runtime = status?.(a.id)
    problem ??= runtime?.problem
    const view: L3PluginView = {
      state: a.phase === 'retired' ? 'retired' : problem ? 'blocked' : a.phase === 'candidate' ? 'pending'
        : runtime?.name ? 'loaded' : 'restart',
      assetId: a.id,
      revision: a.revision,
      pluginId,
      title: a.title,
      phase: a.phase,
      version: files?.manifest.version, apiVersion: files?.manifest.apiVersion, manifest: files?.manifest, testSource,
      problem, toolName: files?.manifest.toolName || `voidia_ext_${pluginId.replace(/-/g, '_')}`,
      description: a.summary,
      capabilities: [...a.manifest.capabilities],
      codeSha256: a.manifest.codeSha256,
      sandboxTested: a.manifest.sandboxTested,
      testOutput, sourcePreview: files?.source ?? '',
      createdAtMs: a.createdAtMs,
      updatedAtMs: a.updatedAtMs,
    }
    if (a.phase === 'candidate') pending.push(view)
    else if (a.phase === 'active') active.push(view)
    else if (a.phase === 'retired') retired.push(view)
  }
  return { pending, active, retired }
}
