/** A picture on its way to a model or to the owner. */
export interface Picture {
  type: string
  /** Base64. */
  data: string
}

/** Telegram makes photos smaller than this, and so does `browse`. */
export const PICTURE_BYTES = 3 * 1024 * 1024

/** What kind of picture these bytes are, by how they start. Undefined for anything else. */
export function pictureType(bytes: Uint8Array): string | undefined {
  const start = Buffer.from(bytes.subarray(0, 12)).toString('latin1')
  if (start.startsWith('\xff\xd8\xff')) return 'image/jpeg'
  if (start.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png'
  if (start.startsWith('GIF8')) return 'image/gif'
  if (start.startsWith('RIFF') && start.slice(8, 12) === 'WEBP') return 'image/webp'
}
