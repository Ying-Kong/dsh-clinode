/**
 * Uploads from the terminal: stage a path, then turn it into durable parts.
 *
 * The Web surface gets an <input type=file>; a terminal gets a path you type or
 * paste. Both end at the same place — DSH's attachment service — so an image
 * attached here is byte-for-byte the object the browser would have sent, and a
 * file is stored verbatim and referenced, never inlined into the prompt.
 *
 * Terminal images are not rendered (no kitty/sixel here), but they still reach
 * the model: this module is about transport, not display.
 *
 * @module dsh-clinode/dsh/attach
 */

import { readFile, stat } from 'node:fs/promises'
import { basename, extname, resolve } from 'node:path'

/** Extensions DSH's image admission accepts in practice. */
const IMAGE_TYPES = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
])

/** Refuse anything absurd before it becomes a memory problem. */
const MAX_BYTES = 128 * 1024 * 1024

/**
 * Read one path and describe it.
 * @param {string} input - user-supplied path (absolute or relative to cwd).
 * @returns {Promise<{path: string, name: string, bytes: Buffer, mediaType?: string, size: number}>}
 *   the staged file.
 */
export async function stageFile(input) {
  const path = resolve(String(input ?? '').replace(/^~(?=\/|$)/u, process.env.HOME ?? '~'))
  if (path === '') throw new Error('路径为空')
  const info = await stat(path)
  if (!info.isFile()) throw new Error('不是一个文件')
  if (info.size > MAX_BYTES) throw new Error(`文件过大（${String(Math.round(info.size / 1048576))}MB）`)
  const bytes = await readFile(path)
  const mediaType = IMAGE_TYPES.get(extname(path).toLowerCase())
  return { path, name: basename(path), bytes, mediaType, size: info.size }
}

/**
 * Turn staged files into durable prompt parts.
 *
 * Images go through image admission (they get normalized variants); everything
 * else is stored verbatim as a file reference. The returned parts are exactly
 * what `admitPromptContent` produces for a browser upload.
 * @param {object[]} staged - results of {@link stageFile}.
 * @param {object} attachments - the DSH attachment service (`ctx.get('attachments')`).
 * @returns {Promise<object[]>} content parts for a user message.
 */
export async function toParts(staged, attachments) {
  if (staged.length === 0) return []
  if (attachments === undefined || attachments === null) {
    throw new Error('宿主没有提供 attachment 服务')
  }
  const parts = []
  const images = staged.filter((file) => file.mediaType !== undefined)
  const files = staged.filter((file) => file.mediaType === undefined)

  if (images.length > 0) {
    const refs = await attachments.saveImages(
      images.map((file) => ({ data: new Uint8Array(file.bytes), mediaType: file.mediaType })),
    )
    refs.forEach((ref) => parts.push({ type: 'image', attachment: ref }))
  }
  for (const file of files) {
    const ref = await attachments.admitEncodedFile({ data: file.bytes.toString('base64'), name: file.name })
    parts.push({ type: 'file', attachment: ref })
  }
  return parts
}

/** Human-sized size tag for the status line. @param {number} bytes @returns {string} */
export function humanSize(bytes) {
  if (bytes < 1024) return `${String(bytes)}B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)}K`
  return `${(bytes / 1048576).toFixed(1)}M`
}
