/**
 * Image guard for prompts sent to the model. Providers reject a request
 * outright when any image is too large (Anthropic: more than 8000 px on a
 * side, or more than 2000 px once a request carries over 20 images, or about
 * 5 MB encoded) — which kills the whole run, whether the image came from an
 * attachment, a file the agent opened, or a browser screenshot.
 *
 * This runs on the outgoing prompt only (the stored thread is untouched):
 * each oversized image is replaced by a downscaled copy, or — when it cannot
 * be decoded or resized — by a short text note so the run continues and the
 * agent can resize the file itself. Pure apart from the injected resizer.
 */

/**
 * Per-side size above which an image is downscaled. Deliberately well under
 * the strictest hard limit (8000 px): limits differ by provider and by how
 * the image is encoded, and models downsample large images internally anyway,
 * so nothing useful is lost by acting early.
 */
export const MAX_IMAGE_EDGE = 4000
/** Per-side limit once a request carries more than MANY_IMAGES images. */
export const MAX_IMAGE_EDGE_MANY = 2000
export const MANY_IMAGES = 20
/** Raw byte budget that keeps the base64-encoded image well under ~5 MB. */
export const MAX_IMAGE_BYTES = 3_000_000
/** Longest side oversized images are scaled down to — safe under every limit. */
export const RESIZE_TARGET_EDGE = 2000

export interface ImageSize {
  width: number
  height: number
}

export interface ResizedImage {
  data: Uint8Array
  mediaType: string
}

/** Downscale so the longest side is at most maxEdge; null when it cannot be done. */
export type ImageResizer = (
  data: Uint8Array,
  mediaType: string,
  maxEdge: number
) => Promise<ResizedImage | null>

/** Loose structural view of a prompt message (same as the compression pass). */
export interface GuardPromptMessage {
  role: string
  content: unknown
  providerOptions?: unknown
}

function u16be(b: Uint8Array, o: number): number {
  return (b[o] << 8) | b[o + 1]
}
function u32be(b: Uint8Array, o: number): number {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0
}
function u16le(b: Uint8Array, o: number): number {
  return b[o] | (b[o + 1] << 8)
}
function u24le(b: Uint8Array, o: number): number {
  return b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)
}
function ascii(b: Uint8Array, o: number, n: number): string {
  return String.fromCharCode(...b.subarray(o, o + n))
}

/** Pixel size from the header of a PNG, JPEG, GIF or WebP; null when unknown. */
export function imageDimensions(b: Uint8Array): ImageSize | null {
  // PNG: signature, then IHDR with width/height.
  if (b.length >= 24 && u32be(b, 0) === 0x89504e47 && ascii(b, 12, 4) === 'IHDR') {
    return { width: u32be(b, 16), height: u32be(b, 20) }
  }
  // GIF: logical screen size, little-endian.
  if (b.length >= 10 && ascii(b, 0, 3) === 'GIF') {
    return { width: u16le(b, 6), height: u16le(b, 8) }
  }
  // WebP: RIFF container; three bitstream flavours.
  if (b.length >= 30 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP') {
    const kind = ascii(b, 12, 4)
    if (kind === 'VP8X') return { width: u24le(b, 24) + 1, height: u24le(b, 27) + 1 }
    if (kind === 'VP8 ') return { width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff }
    if (kind === 'VP8L') {
      const bits = (b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24)) >>> 0
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
    }
    return null
  }
  // JPEG: walk the segments to the first start-of-frame marker.
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let o = 2
    while (o + 9 < b.length) {
      if (b[o] !== 0xff) {
        o++
        continue
      }
      const marker = b[o + 1]
      if (marker === 0xff) {
        o++
        continue
      }
      // Standalone markers carry no length.
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
        o += 2
        continue
      }
      const isSof =
        marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
      if (isSof) return { width: u16be(b, o + 7), height: u16be(b, o + 5) }
      const len = u16be(b, o + 2)
      if (len < 2) return null
      o += 2 + len
    }
  }
  return null
}

/** Why an image cannot be sent as is, or null when it is fine. */
export function oversizeReason(
  size: ImageSize | null,
  byteLength: number,
  edgeLimit: number
): string | null {
  if (size && (size.width > edgeLimit || size.height > edgeLimit)) {
    return `${size.width}×${size.height} px is larger than models accept reliably (over ${edgeLimit} px on a side)`
  }
  if (byteLength > MAX_IMAGE_BYTES) {
    return `${(byteLength / 1_000_000).toFixed(1)} MB is larger than models accept reliably`
  }
  return null
}

interface ImageRef {
  /** Array holding the part, and its index — so it can be replaced in a copy. */
  parent: unknown[]
  index: number
  part: Record<string, unknown>
  bytes: Uint8Array
  mediaType: string
  /** Whether the part's data was a base64 string (preserved on rewrite). */
  base64: boolean
  /** Data was wrapped as `{ type: 'data', data }` (newer prompt format). */
  tagged: boolean
  /** Key holding the payload on the part: 'data' or 'image'. */
  key: 'data' | 'image'
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function decodeData(
  input: unknown
): { bytes: Uint8Array; base64: boolean; tagged: boolean } | null {
  // Newer prompt format: a tagged union. Only inline data is ours to fix —
  // url / reference / text variants are resolved elsewhere.
  let data = input
  let tagged = false
  if (isRecord(input) && !(input instanceof Uint8Array)) {
    if (input.type !== 'data') return null
    data = input.data
    tagged = true
  }
  if (data instanceof Uint8Array) return { bytes: data, base64: false, tagged }
  if (typeof data !== 'string' || data.length === 0) return null
  // URLs (http/https/data:) are fetched by the provider SDK, not inlined here.
  if (/^[a-z][a-z0-9+.-]*:/i.test(data)) {
    const m = /^data:[^;,]*;base64,(.*)$/is.exec(data)
    if (!m) return null
    return { bytes: new Uint8Array(Buffer.from(m[1], 'base64')), base64: true, tagged }
  }
  return { bytes: new Uint8Array(Buffer.from(data, 'base64')), base64: true, tagged }
}

/** Collect inline image parts from an array of content parts (recursing into tool results). */
function collect(parts: unknown, out: ImageRef[]): void {
  if (!Array.isArray(parts)) return
  parts.forEach((part, index) => {
    if (!isRecord(part)) return
    const mediaType =
      typeof part.mediaType === 'string'
        ? part.mediaType
        : typeof part.mimeType === 'string'
          ? part.mimeType
          : part.type === 'image'
            ? 'image/png'
            : ''
    const key: 'data' | 'image' = part.data !== undefined ? 'data' : 'image'
    const data = part[key]
    // The media type may be a full type ("image/png") or only the top-level
    // segment ("image", "image/*") in the newer prompt format.
    const isImage =
      (mediaType === 'image' || mediaType.startsWith('image/')) && mediaType !== 'image/svg+xml'
    if (isImage && data !== undefined) {
      const decoded = decodeData(data)
      if (decoded) {
        out.push({ parent: parts, index, part, mediaType, key, ...decoded })
      }
      return
    }
    // tool-result parts: output { type: 'content', value: [...] }
    if (isRecord(part.output) && Array.isArray(part.output.value)) {
      collect(part.output.value, out)
    }
  })
}

export interface ImageGuardResult {
  /** Original array reference when nothing changed. */
  prompt: GuardPromptMessage[]
  changed: boolean
  /** Inline images found in the prompt (for diagnostics). */
  images: number
  resized: number
  /** Images replaced by a text note because they could not be resized. */
  dropped: number
}

/**
 * Check every inline image in the prompt and fix the ones a provider would
 * reject. Never mutates the input: changed messages/parts are deep-copied.
 */
export async function guardPromptImages(
  prompt: GuardPromptMessage[],
  resize: ImageResizer
): Promise<ImageGuardResult> {
  const unchanged: ImageGuardResult = { prompt, changed: false, images: 0, resized: 0, dropped: 0 }
  // Cheap pre-scan on the original: most prompts have no images at all.
  const probe: ImageRef[] = []
  for (const m of prompt) collect(m.content, probe)
  if (probe.length === 0) return unchanged
  unchanged.images = probe.length
  const edgeLimit = probe.length > MANY_IMAGES ? MAX_IMAGE_EDGE_MANY : MAX_IMAGE_EDGE
  const anyOversize = probe.some(
    (r) => oversizeReason(imageDimensions(r.bytes), r.bytes.length, edgeLimit) !== null
  )
  if (!anyOversize) return unchanged

  // Work on a structural copy so the caller's prompt (and stored thread) is untouched.
  const copy = structuredClone(prompt)
  const refs: ImageRef[] = []
  for (const m of copy) collect(m.content, refs)
  let resized = 0
  let dropped = 0
  for (const ref of refs) {
    const size = imageDimensions(ref.bytes)
    const reason = oversizeReason(size, ref.bytes.length, edgeLimit)
    if (!reason) continue
    const target = Math.min(RESIZE_TARGET_EDGE, edgeLimit)
    let smaller: ResizedImage | null = null
    try {
      smaller = await resize(ref.bytes, ref.mediaType, target)
    } catch {
      smaller = null
    }
    // Trust nothing: the result must itself pass the limits.
    const ok =
      smaller !== null &&
      oversizeReason(imageDimensions(smaller.data), smaller.data.length, edgeLimit) === null
    if (smaller && ok) {
      const next: Record<string, unknown> = { ...ref.part }
      const raw = ref.base64 ? Buffer.from(smaller.data).toString('base64') : smaller.data
      next[ref.key] = ref.tagged ? { type: 'data', data: raw } : raw
      if ('mediaType' in next) next.mediaType = smaller.mediaType
      if ('mimeType' in next) next.mimeType = smaller.mediaType
      ref.parent[ref.index] = next
      resized++
    } else {
      ref.parent[ref.index] = {
        type: 'text',
        text:
          `[Image not sent to the model: it is ${reason}, and it could not be downscaled ` +
          'automatically. If you need to see it, make a smaller copy of the file first ' +
          `(longest side ${RESIZE_TARGET_EDGE} px or less) and open that instead.]`
      }
      dropped++
    }
  }
  return { prompt: copy, changed: resized + dropped > 0, images: refs.length, resized, dropped }
}
