/**
 * Network-level image guard for the agent host. The prompt-level guard
 * (image-guard.ts) only sees the main agent's requests; the Observational
 * Memory observer and reflector, the goal judge, subagents and title
 * generation all call models on their own and would still fail outright on
 * one oversized image. Every model request leaves the host through
 * globalThis.fetch as a JSON body, so this wraps fetch and fixes oversized
 * inline images in that body, whatever produced it.
 *
 * Provider-agnostic by design: images are found by their base64 signature,
 * not by field name, so Anthropic (`source.data`), OpenAI (`data:` URLs),
 * Google (`inlineData.data`) and Bedrock (`source.bytes`) bodies are all
 * covered. Pure apart from the injected resizer.
 */
import {
  MANY_IMAGES,
  MAX_IMAGE_EDGE,
  MAX_IMAGE_EDGE_MANY,
  RESIZE_TARGET_EDGE,
  imageDimensions,
  oversizeReason,
  type ImageResizer
} from './image-guard'

/** Base64 prefixes of the image formats providers accept. */
const BASE64_SIGNATURES: Array<{ prefix: string; mediaType: string }> = [
  { prefix: 'iVBORw0KGgo', mediaType: 'image/png' },
  { prefix: '/9j/', mediaType: 'image/jpeg' },
  { prefix: 'R0lGOD', mediaType: 'image/gif' },
  { prefix: 'UklGR', mediaType: 'image/webp' }
]
/** Strings shorter than this cannot be an image worth checking. */
const MIN_IMAGE_BASE64 = 200
const DATA_URL = /^data:(image\/[a-z0-9.+-]+);base64,/i

/** Cheap test: does this body possibly carry an inline image? */
export function mayContainInlineImage(body: string): boolean {
  if (body.length < MIN_IMAGE_BASE64) return false
  return (
    body.includes('data:image/') || BASE64_SIGNATURES.some((s) => body.includes(`"${s.prefix}`))
  )
}

interface FoundImage {
  holder: Record<string, unknown> | unknown[]
  key: string | number
  /** `data:image/…;base64,` prefix when the string was a data URL, else ''. */
  urlPrefix: string
  base64: string
  mediaType: string
  /** Nearest enclosing array element (a content block), for replacement. */
  block: { array: unknown[]; index: number } | null
}

function sniff(value: string): { urlPrefix: string; base64: string; mediaType: string } | null {
  if (value.length < MIN_IMAGE_BASE64) return null
  const url = DATA_URL.exec(value)
  if (url) {
    return {
      urlPrefix: value.slice(0, url[0].length),
      base64: value.slice(url[0].length),
      mediaType: url[1].toLowerCase()
    }
  }
  const sig = BASE64_SIGNATURES.find((s) => value.startsWith(s.prefix))
  return sig ? { urlPrefix: '', base64: value, mediaType: sig.mediaType } : null
}

function findImages(
  node: unknown,
  out: FoundImage[],
  block: FoundImage['block'],
  depth: number
): void {
  if (depth > 40 || node === null || typeof node !== 'object') return
  const visit = (
    holder: Record<string, unknown> | unknown[],
    key: string | number,
    value: unknown,
    nextBlock: FoundImage['block']
  ): void => {
    if (typeof value === 'string') {
      const hit = sniff(value)
      if (hit) out.push({ holder, key, block: nextBlock, ...hit })
    } else {
      findImages(value, out, nextBlock, depth + 1)
    }
  }
  if (Array.isArray(node)) {
    node.forEach((value, index) => visit(node, index, value, { array: node, index }))
  } else {
    const record = node as Record<string, unknown>
    for (const key of Object.keys(record)) visit(record, key, record[key], block)
  }
}

/** Keep sibling type fields truthful when the encoding changed (e.g. PNG → JPEG). */
function retagSiblings(holder: Record<string, unknown> | unknown[], mediaType: string): void {
  if (Array.isArray(holder)) return
  for (const key of ['media_type', 'mediaType', 'mimeType', 'mime_type']) {
    if (typeof holder[key] === 'string' && (holder[key] as string).startsWith('image/')) {
      holder[key] = mediaType
    }
  }
  // Bedrock names the format without the "image/" prefix.
  if (typeof holder.format === 'string' && /^(png|jpe?g|gif|webp)$/i.test(holder.format)) {
    holder.format = mediaType.replace('image/', '')
  }
}

/** Replace a content block with a text note, in the shape of the block it replaces. */
function noteBlock(original: unknown, text: string): unknown {
  if (original !== null && typeof original === 'object' && !Array.isArray(original)) {
    const o = original as Record<string, unknown>
    // Google "parts" have no type discriminator: { inlineData } → { text }.
    if (!('type' in o) && ('inlineData' in o || 'inline_data' in o)) return { text }
    if (o.type === 'input_image') return { type: 'input_text', text }
  }
  return { type: 'text', text }
}

export interface FetchGuardResult {
  body: string
  resized: number
  dropped: number
}

/**
 * Fix oversized inline images in a JSON request body. Returns null when the
 * body is not JSON, has no inline images, or none of them is oversized — the
 * caller then sends the original untouched.
 */
export async function guardRequestBody(
  body: string,
  resize: ImageResizer
): Promise<FetchGuardResult | null> {
  if (!mayContainInlineImage(body)) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return null
  }
  const found: FoundImage[] = []
  findImages(parsed, found, null, 0)
  if (found.length === 0) return null
  const edgeLimit = found.length > MANY_IMAGES ? MAX_IMAGE_EDGE_MANY : MAX_IMAGE_EDGE
  let resized = 0
  let dropped = 0
  for (const image of found) {
    const bytes = new Uint8Array(Buffer.from(image.base64, 'base64'))
    const reason = oversizeReason(imageDimensions(bytes), bytes.length, edgeLimit)
    if (!reason) continue
    let smaller: Awaited<ReturnType<ImageResizer>> = null
    try {
      smaller = await resize(bytes, image.mediaType, Math.min(RESIZE_TARGET_EDGE, edgeLimit))
    } catch {
      smaller = null
    }
    const ok =
      smaller !== null &&
      oversizeReason(imageDimensions(smaller.data), smaller.data.length, edgeLimit) === null
    if (smaller && ok) {
      const encoded = Buffer.from(smaller.data).toString('base64')
      const prefix = image.urlPrefix ? `data:${smaller.mediaType};base64,` : ''
      ;(image.holder as Record<string | number, unknown>)[image.key] = prefix + encoded
      retagSiblings(image.holder, smaller.mediaType)
      resized++
    } else if (image.block) {
      image.block.array[image.block.index] = noteBlock(
        image.block.array[image.block.index],
        `[Image not sent to the model: it is ${reason}, and it could not be downscaled automatically.]`
      )
      dropped++
    }
  }
  if (resized + dropped === 0) return null
  return { body: JSON.stringify(parsed), resized, dropped }
}

type FetchFn = typeof globalThis.fetch

/**
 * Wrap a fetch so every POSTed JSON string body passes guardRequestBody.
 * Anything else (GETs, streams, Request objects, non-JSON) goes straight
 * through, and a guard failure never blocks the request.
 */
export function wrapFetchWithImageGuard(
  inner: FetchFn,
  resize: ImageResizer,
  onFixed: (result: { resized: number; dropped: number }) => void,
  /** While this returns false (resizer not wired yet) requests pass straight through. */
  isReady: () => boolean = () => true
): FetchFn {
  const guarded = async (input: Parameters<FetchFn>[0], init?: Parameters<FetchFn>[1]) => {
    const body = init?.body
    if (typeof body === 'string' && (init?.method ?? 'GET').toUpperCase() === 'POST' && isReady()) {
      try {
        const fixed = await guardRequestBody(body, resize)
        if (fixed) {
          try {
            onFixed({ resized: fixed.resized, dropped: fixed.dropped })
          } catch {}
          // Drop any explicit content-length: the body size changed.
          const headers = new Headers(init?.headers as ConstructorParameters<typeof Headers>[0])
          headers.delete('content-length')
          return inner(input, { ...init, headers, body: fixed.body })
        }
      } catch {
        // fall through to the original request
      }
    }
    // Some SDK paths (OAuth-wrapped providers) call fetch(new Request(...)):
    // the body lives on the Request, so read a clone and rebuild as plain init.
    const request = input as unknown as {
      url?: unknown
      method?: unknown
      headers?: unknown
      signal?: unknown
      clone?: () => { text(): Promise<string> }
    }
    if (
      body === undefined &&
      isReady() &&
      typeof request === 'object' &&
      request !== null &&
      typeof request.url === 'string' &&
      typeof request.method === 'string' &&
      request.method.toUpperCase() === 'POST' &&
      typeof request.clone === 'function'
    ) {
      try {
        const fixed = await guardRequestBody(await request.clone().text(), resize)
        if (fixed) {
          try {
            onFixed({ resized: fixed.resized, dropped: fixed.dropped })
          } catch {}
          const headers = new Headers(request.headers as ConstructorParameters<typeof Headers>[0])
          headers.delete('content-length')
          return inner(request.url, {
            method: 'POST',
            headers,
            signal: request.signal as AbortSignal | undefined,
            ...init,
            body: fixed.body
          })
        }
      } catch {
        // fall through to the original request
      }
    }
    return inner(input, init)
  }
  return guarded as FetchFn
}
