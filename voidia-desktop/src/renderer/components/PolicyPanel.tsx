/**
 * 权限治理 Phase 2 · 统一「权限与工具」面板：
 * - 策略与授权：默认模式、出网白名单、公开抓取/污点开关、localOnlyRoots、活跃 Grant 一键吊销；
 * - 工具总目录：L0–L4 分组工具与风险级、内置插件组、宿主桥接（含 allowRun / computerUse）、共享 MCP、扩展与组合插件。
 */
import { useEffect, useMemo, useState } from 'react'
import type { Mutate } from '../lib/workspace'
import {
  modeInfo,
  readonlyLayerLabel,
  type EffectivePolicyData,
  type GrantRow,
} from '../lib/policy'
import type { SharedServices } from './PackagePanel'
import { Icon } from './Icon'

interface CatalogTool {
  name: string
  origin: string
  group: string
  lifecycle: string
  riskTier: string
  taintBehavior?: string
  visible?: boolean
  blockedReason?: string
}
interface CatalogData {
  mode?: string
  total?: number
  grouped?: Record<string, CatalogTool[]>
}
interface BuiltinRow {
  id: string
  title: string
  state: 'active' | 'disabled' | 'unavailable'
  enabledNextBoot: boolean
  tools: string[]
  reason?: string
}
interface HostBridgeRow {
  id: string
  title: string
  toolName: string
  state: 'active' | 'disabled' | 'unavailable'
  configFile: string
  allowRun?: boolean
  reason?: string
}
interface PluginsData {
  builtins?: BuiltinRow[]
  hostBridges?: HostBridgeRow[]
  packages?: Array<{ id: string; name: string; version: string; state: string; enabled: boolean; cli?: unknown[]; mcp?: unknown[]; skills?: unknown[] }>
  managed?: { pending?: unknown[]; active?: unknown[]; retired?: unknown[] }
  __error?: { message: string }
}
interface Props {
  policy?: EffectivePolicyData
  grants?: { grants?: GrantRow[] }
  catalog?: CatalogData
  plugins?: PluginsData
  mcp?: SharedServices
  busy: boolean
  mutate: Mutate
  notify?: (message: string) => void
}

const ORIGIN_LABELS: Record<string, string> = {
  'L0-core': 'L0 核心',
  'L1-builtin': 'L1 内置',
  'L2-bridge': 'L2 桥接',
  'L3-extension': 'L3 扩展',
  'L4-mcp': 'L4 MCP',
}
const ORIGIN_ORDER = ['L0-core', 'L1-builtin', 'L2-bridge', 'L3-extension', 'L4-mcp']
const LIFECYCLE_LABELS: Record<string, string> = { core: '常驻', boot: '重启生效', hot: '热生效' }
const HOST_BRIDGE_KEYS: Record<string, 'zemaxReadonly' | 'zemaxDesign'> = {
  'zemax-readonly': 'zemaxReadonly',
  'zemax-design': 'zemaxDesign',
}

function StrategyPage({ policy, grants, busy, mutate }: Pick<Props, 'policy' | 'grants' | 'busy' | 'mutate'>) {
  const perm = policy?.permissions
  const [defaultMode, setDefaultMode] = useState(perm?.defaultMode ?? policy?.defaultMode ?? 'standard')
  const [allowHosts, setAllowHosts] = useState((perm?.net?.allowHosts ?? []).join('\n'))
  const [allowPublicReadInAuto, setAllowPublicReadInAuto] = useState(perm?.net?.allowPublicReadInAuto === true)
  const [taintOnWebHit, setTaintOnWebHit] = useState(perm?.net?.taintOnWebHit === true)
  const [surface, setSurface] = useState(policy?.surfaceProfile ?? 'auto')
  const [error, setError] = useState('')

  useEffect(() => {
    const next = policy?.permissions
    setDefaultMode(next?.defaultMode ?? policy?.defaultMode ?? 'standard')
    setAllowHosts((next?.net?.allowHosts ?? []).join('\n'))
    setAllowPublicReadInAuto(next?.net?.allowPublicReadInAuto === true)
    setTaintOnWebHit(next?.net?.taintOnWebHit === true)
    setSurface(policy?.surfaceProfile ?? 'auto')
  }, [policy])

  const locks = policy?.securityLocks ?? {}
  const roots = Array.isArray(locks.localOnlyRoots) ? locks.localOnlyRoots : []
  const layers = Array.isArray(policy?.readonlyLayers) ? policy.readonlyLayers : []
  const rows = Array.isArray(grants?.grants) ? grants!.grants! : []
  const effMode = policy?.mode ?? 'standard'
  const effInfo = modeInfo(effMode)

  function save() {
    setError('')
    const hosts = [...new Set(allowHosts.split(/[\r\n,]+/).map((h) => h.trim().toLowerCase()).filter(Boolean))]
    mutate('permissions.update', {
      permissions: {
        defaultMode,
        net: { allowHosts: hosts, allowPublicReadInAuto, taintOnWebHit },
      },
      tools: { surface },
    }, (message) => {
      if (message) setError(message)
    })
  }

  return <section className="stack">
    <div className="box policy-summary">
      <div className="line">
        <h2>当前会话策略</h2>
        <span className="plugin-tag" data-testid="policy-mode-badge">{effInfo.label} · {effMode}</span>
        {policy?.executionScope && <code>scope={policy.executionScope}</code>}
        {policy?.approvalPolicy && <code>approval={policy.approvalPolicy}</code>}
        {policy?.sandboxActive === false && <span className="plugin-tag danger-tag">脱沙箱</span>}
      </div>
      <div className="policy-locks">
        <span className={locks.localOnly ? 'policy-chip lock' : 'policy-chip'} data-lock="local-only">local-only {locks.localOnly ? '开启' : '关闭'}</span>
        <span className={locks.tainted ? 'policy-chip taint' : 'policy-chip'} data-lock="taint:external">taint:external {locks.tainted ? '开启' : '关闭'}</span>
        {layers.map((l) => <span key={l} className="policy-chip readonly" data-layer={l}>{readonlyLayerLabel(l)}</span>)}
        {Array.isArray(policy?.envOverrides) && policy!.envOverrides!.length > 0 && (
          <span className="policy-chip">envOverrides: {policy!.envOverrides!.join(', ')}</span>
        )}
      </div>
      {roots.length > 0 && <div className="policy-roots"><b>localOnlyRoots</b>{roots.map((r) => <code key={r}>{r}</code>)}</div>}
    </div>

    <div className="box stack policy-form">
      <div className="line"><h3>默认权限配置</h3><small>写入 voidia.config.json · 重启后生效</small></div>
      <label className="stack gap-1">默认模式
        <select aria-label="默认权限模式" value={defaultMode} disabled={busy} onChange={(e) => setDefaultMode(e.target.value)}>
          <option value="plan">plan · 只读推演</option>
          <option value="standard">standard · 标准协作</option>
          <option value="auto">auto · 自主推进</option>
          <option value="host-full">host-full · 全权排障</option>
        </select>
      </label>
      <label className="stack gap-1">出网白名单 <small>每行一个主机名，可写 *.example.com</small>
        <textarea rows={4} aria-label="出网白名单" value={allowHosts} disabled={busy}
          onChange={(e) => setAllowHosts(e.target.value)} placeholder="api.firecrawl.dev" />
      </label>
      <div className="line">
        <label className="check-line"><input type="checkbox" aria-label="auto 档免问公开抓取" checked={allowPublicReadInAuto} disabled={busy}
          onChange={(e) => setAllowPublicReadInAuto(e.target.checked)} />auto 档免问非白名单公开抓取（allowPublicReadInAuto）</label>
      </div>
      <div className="line">
        <label className="check-line"><input type="checkbox" aria-label="联网命中打外部污点" checked={taintOnWebHit} disabled={busy}
          onChange={(e) => setTaintOnWebHit(e.target.checked)} />联网/学术检索命中打 taint:external（taintOnWebHit）</label>
      </div>
      <label className="stack gap-1">工具面形态
        <select aria-label="工具面形态" value={surface} disabled={busy} onChange={(e) => setSurface(e.target.value)}>
          <option value="auto">auto · 云端 lean / 本地 guided</option>
          <option value="guided">guided · 全套脚手架</option>
          <option value="lean">lean · 精简工具面</option>
          <option value="full">full · 全量工具</option>
          <option value="ondemand">ondemand · 内部实验</option>
        </select>
      </label>
      {error && <p role="alert" className="danger">{error}</p>}
      <div className="line">
        <button type="button" className="btn primary" disabled={busy} onClick={save} aria-label="保存权限配置">保存配置（重启后生效）</button>
      </div>
    </div>

    <div className="box stack">
      <div className="line"><h3>活跃授权 <small>{rows.length} 条 · 前后台与所有者手工签发合并</small></h3></div>
      {rows.length === 0 ? <div className="empty">当前没有活跃授权</div> : (
        <div className="policy-grant-list">
          {rows.map((g) => (
            <div key={g.grantId} className="policy-grant-row" data-grant={g.grantId}>
              <div className="min-w-0 flex-1">
                <code>{g.grantId}</code>
                <div className="line"><span>{g.capability}</span><span className="plugin-tag">{g.origin ?? 'unknown'}</span>
                  <small>{g.sessionId ? `会话 ${g.sessionId}` : '全局'}</small>
                  <small>{g.expiresAt ? `到期 ${new Date(g.expiresAt).toLocaleString('zh-CN')}` : '不过期'}</small>
                </div>
              </div>
              <button type="button" className="btn" disabled={busy} aria-label={'吊销 ' + g.grantId}
                onClick={() => mutate('grant.revoke', { grantId: g.grantId })}>吊销</button>
            </div>
          ))}
        </div>
      )}
    </div>
  </section>
}

function CatalogPage({ catalog, plugins, mcp, policy, busy, mutate }: Pick<Props, 'catalog' | 'plugins' | 'mcp' | 'policy' | 'busy' | 'mutate'>) {
  const [query, setQuery] = useState('')
  const q = query.trim().toLowerCase()
  const grouped = catalog?.grouped ?? {}
  const builtins = plugins?.builtins ?? []
  const bridges = plugins?.hostBridges ?? []
  const packages = plugins?.packages ?? []
  const managed = plugins?.managed ?? { pending: [], active: [], retired: [] }
  const servers = mcp?.servers ?? []
  const presets = mcp?.presets ?? []
  const computerUseEnabled = policy?.tools?.computerUse?.enabled === true

  const groups = useMemo(() => {
    const keys = ORIGIN_ORDER.filter((k) => (grouped[k] ?? []).length > 0)
    for (const k of Object.keys(grouped)) if (!keys.includes(k)) keys.push(k)
    return keys
  }, [grouped])

  const matches = (text: string) => q === '' || text.toLowerCase().includes(q)
  const visibleBuiltins = builtins.filter((b) => matches([b.id, b.title, ...b.tools].join(' ')))
  const visibleBridges = bridges.filter((b) => matches([b.id, b.title, b.toolName, b.configFile].join(' ')))
  const visibleServers = servers.filter((s) => matches([s.serverName, ...(s.tools ?? [])].join(' ')))

  function updateBridge(bridge: HostBridgeRow, patch: Record<string, unknown>) {
    const key = HOST_BRIDGE_KEYS[bridge.id]
    if (!key) return
    mutate('permissions.update', { tools: { hostBridges: { [key]: patch } } })
  }

  return <section className="stack">
    <div className="toolbar">
      <h2>工具总目录 <small>· {catalog?.total ?? 0} 个工具 · 当前模式 {catalog?.mode ?? '—'}</small></h2>
      <label className="search"><Icon name="search" size={16}/><input aria-label="搜索工具或插件" placeholder="搜索工具或插件" value={query} onChange={(e) => setQuery(e.target.value)}/></label>
    </div>

    <div className="box policy-catalog">
      <h3>核心与受管工具（L0–L4）</h3>
      {groups.length === 0 ? <div className="empty">{catalog ? '目录为空' : '正在读取工具目录…'}</div> : groups.map((origin) => {
        const items = (grouped[origin] ?? []).filter((t) => matches([t.name, t.group, t.riskTier].join(' ')))
        if (items.length === 0) return null
        return <div key={origin} className="policy-catalog-group" data-origin={origin}>
          <div className="line"><b>{ORIGIN_LABELS[origin] ?? origin}</b><small>{items.length} 个</small></div>
          <div className="plugin-list">
            {items.map((t) => <div key={t.name} className="plugin-row policy-tool-row" data-tool={t.name}>
              <div className="min-w-0 flex-1">
                <div className="line">
                  <code>{t.name}</code>
                  <span className={`risk-badge risk-${t.riskTier.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`} data-risk={t.riskTier}>{t.riskTier}</span>
                  <span className="plugin-tag">{LIFECYCLE_LABELS[t.lifecycle] ?? t.lifecycle}</span>
                  {t.group && <small>{t.group}</small>}
                </div>
                {t.blockedReason && <small className="danger">{t.blockedReason}</small>}
              </div>
            </div>)}
          </div>
        </div>
      })}
    </div>

    <div className="box stack">
      <div className="line"><h3>内置插件组 <small>{visibleBuiltins.length} / {builtins.length} · 重启生效</small></h3></div>
      {visibleBuiltins.length === 0 ? <div className="empty">没有匹配的内置插件</div> : visibleBuiltins.map((p) => {
        const pending = (p.state !== 'disabled') !== p.enabledNextBoot
        return <article className="plugin-row" key={p.id}>
          <div className="min-w-0 flex-1">
            <div className="line">
              <i className={'plugin-indicator ' + p.state}/><h3>{p.title}</h3>
              <small>{p.state === 'active' ? '已加载' : p.state === 'disabled' ? '已停用' : '不可用'}</small>
              {pending && <span className="plugin-tag">重启后{p.enabledNextBoot ? '启用' : '停用'}</span>}
            </div>
            {p.tools.length > 0 && <details><summary>{p.id} · {p.tools.length} 个工具</summary><pre>{p.tools.join('\n')}</pre></details>}
            {p.reason && <small>{p.reason}</small>}
          </div>
          <button type="button" className="btn" disabled={busy} aria-label={(pending ? '撤销' : p.enabledNextBoot ? '停用' : '启用') + p.title + '（工具目录）'}
            onClick={() => mutate('plugins.toggle', { pluginId: p.id, enabled: !p.enabledNextBoot })}>
            {pending ? '撤销' : p.enabledNextBoot ? '停用' : '启用'}
          </button>
        </article>
      })}
    </div>

    <div className="box stack">
      <div className="line"><h3>宿主桥接 <small>含 zemax_design.allowRun 与 computerUse.enabled · 重启生效</small></h3></div>
      {visibleBridges.map((b) => (
        <article className="plugin-row" key={b.id}>
          <div className="min-w-0 flex-1">
            <div className="line">
              <i className={'plugin-indicator ' + b.state}/><h3>{b.title}</h3>
              <small>{b.state === 'active' ? '已加载' : b.state === 'disabled' ? '未启用' : '不可用'}</small>
              {b.allowRun === true && <span className="plugin-tag">allowRun</span>}
            </div>
            <small>{b.toolName} · {b.configFile}{b.reason ? ' · ' + b.reason : ''}</small>
          </div>
          {HOST_BRIDGE_KEYS[b.id] && (
            <div className="line">
              <button type="button" className="btn" disabled={busy}
                onClick={() => updateBridge(b, { enabled: b.state !== 'active' })}>
                {b.state === 'active' ? '停用' : '启用'}
              </button>
              {b.id === 'zemax-design' && (
                <button type="button" className="btn" disabled={busy} aria-label="切换 zemax_design allowRun"
                  onClick={() => updateBridge(b, { allowRun: b.allowRun !== true })}>
                  {b.allowRun === true ? '关闭 allowRun' : '开启 allowRun'}
                </button>
              )}
            </div>
          )}
        </article>
      ))}
      <div className="plugin-row">
        <div className="min-w-0 flex-1"><h3>Windows 电脑操作（computerUse）</h3>
          <small>system:computer-use 逐次审批 · R4 不可签持久授权 · 当前{computerUseEnabled ? '已启用' : '未启用'}</small></div>
        <button type="button" className="btn" disabled={busy} aria-label="切换 computerUse 启用"
          aria-pressed={computerUseEnabled}
          onClick={() => mutate('permissions.update', { tools: { computerUse: { enabled: !computerUseEnabled } } })}>
          {computerUseEnabled ? '停用（重启后生效）' : '启用（重启后生效）'}
        </button>
      </div>
    </div>

    <div className="box stack" data-services>
      <div className="line"><h3>共享 MCP 服务 <small>{visibleServers.filter((s) => s.state === 'connected').length} 已连接 · 一级入口</small></h3></div>
      {visibleServers.length === 0 ? <div className="empty">暂无共享 MCP 服务</div> : visibleServers.map((s) => (
        <div className="plugin-row" key={s.serverName}>
          <div className="flex-1 min-w-0">
            <div className="line"><h3>{s.serverName}</h3><span className="plugin-tag">{s.transport}</span></div>
            <small>{s.state === 'connected' ? '已连接' : s.enabled ? '等待重启或连接失败' : '已停用'} · {s.tools.length} 个工具</small>
            {!!s.missingSecrets?.length && <p className="danger">缺少凭证 {s.missingSecrets.join('、')}</p>}
            {!!s.tools.length && <details><summary>工具清单</summary><pre>{s.tools.join('\n')}</pre></details>}
          </div>
          <button type="button" className="btn" disabled={busy}
            onClick={() => mutate('mcp.toggle', { serverName: s.serverName, enabled: !s.enabled })}>
            {s.enabled ? '停用服务' : '启用服务'}
          </button>
        </div>
      ))}
      {presets.filter((p) => !servers.some((s) => s.serverName === p.entry.serverName)).map((p) => (
        <div className="plugin-row" key={p.id}>
          <div className="flex-1 min-w-0"><h3>{p.title}</h3><small>{p.description}</small></div>
          <button type="button" className="btn" disabled={busy}
            onClick={() => mutate('mcp.add-preset', { presetId: p.id, enabled: false })}>添加预置</button>
        </div>
      ))}
    </div>

    <div className="box stack">
      <div className="line"><h3>扩展与组合插件 <small>扩展 待审 {managed.pending?.length ?? 0} / 已批准 {managed.active?.length ?? 0} / 已退役 {managed.retired?.length ?? 0} · 组合插件 {packages.length}</small></h3></div>
      {packages.length === 0 && (managed.active?.length ?? 0) === 0 && (managed.pending?.length ?? 0) === 0
        ? <div className="empty">暂无扩展或组合插件；在「扩展插件 / 组合插件」页管理</div>
        : <>
          {packages.map((p) => <div className="plugin-row" key={p.id}>
            <div className="min-w-0 flex-1"><h3>{p.name}</h3><small>{p.id} · v{p.version} · {p.state}</small></div>
            <span className="plugin-tag">{p.enabled ? '已启用' : '未启用'}</span>
          </div>)}
          {[...(managed.pending ?? []), ...(managed.active ?? [])].map((item: any) => (
            <div className="plugin-row" key={item.assetId}>
              <div className="min-w-0 flex-1"><h3>{item.title ?? item.assetId}</h3><small>{item.toolName} · {item.state}</small></div>
              <span className="plugin-tag">{LIFECYCLE_LABELS.boot}</span>
            </div>
          ))}
        </>}
    </div>
  </section>
}

export function PolicyPanel(props: Props) {
  const [tab, setTab] = useState<'strategy' | 'catalog'>('strategy')
  return <div className="stack">
    <div className="segments" aria-label="权限与工具">
      <button type="button" data-policy-tab="strategy" aria-pressed={tab === 'strategy'} onClick={() => setTab('strategy')}>策略与授权</button>
      <button type="button" data-policy-tab="catalog" aria-pressed={tab === 'catalog'} onClick={() => setTab('catalog')}>工具总目录</button>
    </div>
    {tab === 'strategy' ? <StrategyPage {...props} /> : <CatalogPage {...props} />}
  </div>
}
