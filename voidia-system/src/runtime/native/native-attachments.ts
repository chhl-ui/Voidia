/**
 * native-host.ts 的附件存储：图片尺寸识别 + dataRoot/native-attachments 读写。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sha256hex } from '../../chain/index.ts'
import type { ImageMediaType, LoadedImageAttachment, SavedImageAttachment } from '../context/prompt-attachments.ts'

  function parseImageDimensions(bytes: Uint8Array, mediaType: string): { width: number; height: number } {
    const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    if (mediaType === 'image/png' && buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
    }
    if (mediaType === 'image/gif' && buf.length >= 10 && buf.subarray(0, 3).toString('ascii') === 'GIF') {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) }
    }
    if (mediaType === 'image/webp' && buf.length >= 30 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
      const chunkType = buf.subarray(12, 16).toString('ascii')
      if (chunkType === 'VP8X') {
        const w = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16))
        const h = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16))
        return { width: w, height: h }
      }
      if (chunkType === 'VP8 ' && buf.length >= 30) {
        return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff }
      }
      if (chunkType === 'VP8L' && buf.length >= 25) {
        const bits = buf.readUInt32LE(21)
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
      }
    }
    if (mediaType === 'image/jpeg' && buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      let off = 2
      while (off + 9 < buf.length) {
        if (buf[off] !== 0xff) break
        const marker = buf[off + 1]!
        const len = buf.readUInt16BE(off + 2)
        if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)) {
          return { height: buf.readUInt16BE(off + 5), width: buf.readUInt16BE(off + 7) }
        }
        if (len < 2) break
        off += 2 + len
      }
    }
    return { width: 0, height: 0 }
  }

export function createNativeAttachmentsService(dataRoot: string) {
  const ATTACHMENT_ID_RE = /^att-[a-f0-9]{20}$/
  const attachmentsDir = join(dataRoot, 'native-attachments')
  const attachmentsService = {
    async saveImage(input: { data: Uint8Array; mediaType: ImageMediaType | string; name?: string }): Promise<SavedImageAttachment & { id: string; width: number; height: number; bytes: number }> {
      const digest = sha256hex(Buffer.from(input.data).toString('base64'))
      const id = `att-${digest.slice(0, 20)}`
      mkdirSync(attachmentsDir, { recursive: true })
      const file = join(attachmentsDir, `${id}.bin`)
      const metaFile = join(attachmentsDir, `${id}.meta.json`)
      if (!existsSync(file)) writeFileSync(file, input.data)
      const { width, height } = parseImageDimensions(input.data, input.mediaType)
      const meta = {
        id,
        mediaType: input.mediaType,
        width,
        height,
        bytes: input.data.byteLength,
        ...(input.name ? { name: input.name } : {}),
      }
      if (!existsSync(metaFile)) {
        writeFileSync(metaFile, JSON.stringify(meta), 'utf8')
      }
      return meta
    },
    readImage(id: string): LoadedImageAttachment | undefined {
      if (typeof id !== 'string' || !ATTACHMENT_ID_RE.test(id)) return undefined
      const file = join(attachmentsDir, `${id}.bin`)
      if (!existsSync(file)) return undefined
      try {
        const data = new Uint8Array(readFileSync(file))
        const metaFile = join(attachmentsDir, `${id}.meta.json`)
        let mediaType = 'image/png'
        let width = 0
        let height = 0
        let name: string | undefined
        if (existsSync(metaFile)) {
          const parsed = JSON.parse(readFileSync(metaFile, 'utf8')) as Partial<SavedImageAttachment>
          if (typeof parsed.mediaType === 'string' && parsed.mediaType !== '') mediaType = parsed.mediaType
          if (typeof parsed.width === 'number') width = parsed.width
          if (typeof parsed.height === 'number') height = parsed.height
          if (typeof parsed.name === 'string' && parsed.name !== '') name = parsed.name
        }
        return {
          id,
          data,
          mediaType,
          width,
          height,
          bytes: data.byteLength,
          ...(name ? { name } : {}),
        }
      } catch {
        return undefined
      }
    },
  }
  return attachmentsService
}
