/**
 * Main-process image downscaler backing the agent host's image guard
 * (agent-host/image-guard.ts). Hosts are utility processes without an image
 * codec, so they ask main to shrink images a provider would reject. Uses
 * Electron's nativeImage: PNG and JPEG always decode; other formats decode
 * where the platform supports them and otherwise return null (the guard then
 * swaps the image for a note).
 */
import { nativeImage } from 'electron'

/** Raw byte budget that keeps the base64-encoded result under ~5 MB. */
const MAX_OUTPUT_BYTES = 3_000_000

export function resizeImageForModel(
  data: Buffer,
  maxEdge: number
): { data: Buffer; mediaType: string } | null {
  try {
    const image = nativeImage.createFromBuffer(data)
    if (image.isEmpty()) return null
    const { width, height } = image.getSize()
    if (!width || !height) return null
    const scale = Math.min(1, maxEdge / Math.max(width, height))
    const out =
      scale < 1
        ? image.resize({
            width: Math.max(1, Math.round(width * scale)),
            height: Math.max(1, Math.round(height * scale)),
            quality: 'best'
          })
        : image
    const png = out.toPNG({ scaleFactor: 1 })
    if (png.length > 0 && png.length <= MAX_OUTPUT_BYTES)
      return { data: png, mediaType: 'image/png' }
    // Large photos: PNG is too heavy — fall back to JPEG at decreasing quality.
    for (const quality of [85, 70, 55]) {
      const jpeg = out.toJPEG(quality)
      if (jpeg.length > 0 && jpeg.length <= MAX_OUTPUT_BYTES) {
        return { data: jpeg, mediaType: 'image/jpeg' }
      }
    }
    return null
  } catch {
    return null
  }
}
