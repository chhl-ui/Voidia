/**
 * 原生多模态附件装配（WP3 / M1-3：桌面端/所有者通道图片与文件附件 → 零 DSH `ImageBlock`）。
 *
 * 路径域硬红线（AGENTS.md 核心红线 2）：
 * 本模块接收来自 `PromptRequest.attachments` 的文件路径，**绝不信任入参路径**——
 * 每条路径必须经 `resolveWorkspacePath`（`isWithin(realpathBestEffort(...))` 包含工作区且排除
 * `protectedRoots` / `dataRoot`）收敛后才允许读盘并提交给 `attachmentsStore`；
 * 越界路径一律拒收并记录到 `rejected`，绝不读盘、绝不泄露给模型。
 */
import { formatUnknownError } from '../../core/error-text.ts'
import { readFileSync, statSync } from 'node:fs'
import { basename, extname } from 'node:path'
import { resolveWorkspacePath } from '../../authority/index.ts'
import type { PromptAttachment } from '../owner-protocol.ts'

export type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

export interface SavedImageAttachment {
  id?: string
  mediaType: string
  width?: number
  height?: number
  bytes?: number
  name?: string
}

export interface LoadedImageAttachment extends SavedImageAttachment {
  id: string
  width: number
  height: number
  bytes: number
  data: Uint8Array
}

export interface ImageAttachmentStore {
  saveImage(input: { data: Uint8Array; mediaType: ImageMediaType; name?: string }): Promise<SavedImageAttachment>
  readImage?(id: string): LoadedImageAttachment | undefined
}

export interface PromptTurnInput {
  text: string
  attachments?: readonly PromptAttachment[]
}

export type ChatLineInput = string | PromptTurnInput

export interface BuildUserMessageContentOptions {
  text: string
  attachments?: readonly PromptAttachment[]
  workspace: string
  protectedRoots: readonly string[]
  attachmentsStore?: Pick<ImageAttachmentStore, 'saveImage'>
  maxImageBytes?: number
}

export interface BuildUserMessageContentResult {
  content: Array<
    | { type: 'text'; text: string }
    | { type: 'image'; attachment: SavedImageAttachment }
  >
  attachedImages: number
  rejected: Array<{ path: string; reason: string }>
}

export const DEFAULT_MAX_IMAGE_BYTES = 20 * 1024 * 1024 // 20 MiB
const SUPPORTED_IMAGE_MIMES: ReadonlySet<ImageMediaType> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
])

const EXT_TO_IMAGE_MIME: Record<string, ImageMediaType> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

const IMAGE_REF_RE = /\[voidia:image\s+id=(att-[a-f0-9]{20})\s+mime=([a-z0-9/+-]+)\s+dims=(\d+)x(\d+)\s+bytes=(\d+)(?:\s+name=([^\]]+))?\]/g

export function inferImageMediaType(filePath: string, declared?: string): ImageMediaType | undefined {
  if (declared !== undefined) {
    const clean = declared.split(';')[0]!.trim().toLowerCase()
    if (clean === 'image/jpg') return 'image/jpeg'
    if (SUPPORTED_IMAGE_MIMES.has(clean as ImageMediaType)) return clean as ImageMediaType
  }
  return EXT_TO_IMAGE_MIME[extname(filePath).toLowerCase()]
}

export function validateImageMagicBytes(bytes: Uint8Array, mediaType: ImageMediaType): boolean {
  if (bytes.byteLength < 12) return false
  switch (mediaType) {
    case 'image/png':
      return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
        && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
    case 'image/jpeg':
      return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
    case 'image/gif': {
      const hdr = Buffer.from(bytes.buffer, bytes.byteOffset, 6).toString('ascii')
      return hdr === 'GIF87a' || hdr === 'GIF89a'
    }
    case 'image/webp': {
      const riff = Buffer.from(bytes.buffer, bytes.byteOffset, 4).toString('ascii')
      const webp = Buffer.from(bytes.buffer, bytes.byteOffset + 8, 4).toString('ascii')
      return riff === 'RIFF' && webp === 'WEBP'
    }
    default:
      return false
  }
}

export function formatImageAttachmentRef(ref: SavedImageAttachment): string {
  const id = ref.id ?? 'att-00000000000000000000'
  const safeName = ref.name ? ref.name.replace(/[\r\n\]]+/g, '_').trim() : ''
  const dims = `${Math.max(0, Math.floor(ref.width ?? 0))}x${Math.max(0, Math.floor(ref.height ?? 0))}`
  const bytes = Math.max(0, Math.floor(ref.bytes ?? 0))
  return safeName
    ? `[voidia:image id=${id} mime=${ref.mediaType} dims=${dims} bytes=${bytes} name=${safeName}]`
    : `[voidia:image id=${id} mime=${ref.mediaType} dims=${dims} bytes=${bytes}]`
}

export function parseImageAttachmentRefs(text: string): SavedImageAttachment[] {
  const refs: SavedImageAttachment[] = []
  IMAGE_REF_RE.lastIndex = 0
  for (const m of text.matchAll(IMAGE_REF_RE)) {
    refs.push({
      id: m[1]!,
      mediaType: m[2]!,
      width: Number(m[3]!),
      height: Number(m[4]!),
      bytes: Number(m[5]!),
      ...(m[6] ? { name: m[6].trim() } : {}),
    })
  }
  return refs
}

export function stripOrReplaceImageRefs(
  text: string,
  replacer: (ref: SavedImageAttachment) => string,
): string {
  return text.replace(IMAGE_REF_RE, (_full, id: string, mime: string, w: string, h: string, b: string, name?: string) =>
    replacer({
      id,
      mediaType: mime,
      width: Number(w),
      height: Number(h),
      bytes: Number(b),
      ...(name ? { name: name.trim() } : {}),
    }),
  )
}

/**
 * 将文本与可选附件列表装配为 `createUserMessage({ content })` 的内容块数组：
 * - 合法工作区内图片经 `dsh-attachment-local` 落为不可变 `ImageBlock`（视觉模型首轮直看，纯文本模型自动占位降级）；
 * - 非图片文件（PDF/DOCX/XLSX/文本）保留在文本路径指引中供模型按需调用 `voidia_doc_inspect`/`read`；
 * - 越界或指向 `protectedRoots`/`dataRoot` 的路径一律拒绝。
 */
export async function buildUserMessageContent(
  opts: BuildUserMessageContentOptions,
): Promise<BuildUserMessageContentResult> {
  const content: BuildUserMessageContentResult['content'] = []
  const rejected: Array<{ path: string; reason: string }> = []
  let attachedImages = 0
  const maxBytes = opts.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES

  const items = opts.attachments ?? []
  for (const att of items) {
    let safePath: string
    try {
      safePath = resolveWorkspacePath(att.path, {
        workspace: opts.workspace,
        protectedRoots: opts.protectedRoots,
        paramName: 'attachment.path',
        label: '附件路径',
      })
    } catch (error) {
      rejected.push({
        path: att.path,
        reason: formatUnknownError(error),
      })
      continue
    }

    if (att.kind !== 'image') continue
    if (opts.attachmentsStore === undefined) continue

    const mediaType = inferImageMediaType(safePath, att.mimeType)
    if (mediaType === undefined) {
      rejected.push({ path: att.path, reason: `不支持的图片格式：${att.mimeType ?? extname(safePath)}` })
      continue
    }

    try {
      const st = statSync(safePath)
      if (!st.isFile()) {
        rejected.push({ path: att.path, reason: '附件路径不是普通文件' })
        continue
      }
      if (st.size <= 0 || st.size > maxBytes) {
        rejected.push({ path: att.path, reason: `图片体积超出范围（${st.size} 字节，上限 ${maxBytes}）` })
        continue
      }
      const data = new Uint8Array(readFileSync(safePath))
      const ref = await opts.attachmentsStore.saveImage({
        data,
        mediaType,
        name: att.name?.trim() || basename(safePath),
      })
      content.push({ type: 'image', attachment: ref })
      attachedImages += 1
    } catch (error) {
      rejected.push({
        path: att.path,
        reason: formatUnknownError(error),
      })
    }
  }

  content.push({ type: 'text', text: opts.text })
  return { content, attachedImages, rejected }
}
