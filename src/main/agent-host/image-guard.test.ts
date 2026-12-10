import { describe, expect, it } from 'vitest'
import {
  MAX_IMAGE_BYTES,
  MAX_IMAGE_EDGE,
  RESIZE_TARGET_EDGE,
  guardPromptImages,
  imageDimensions,
  oversizeReason,
  type GuardPromptMessage,
  type ImageResizer
} from './image-guard'

/** Minimal PNG header carrying the given size (enough for the sniffers). */
function png(width: number, height: number, pad = 0): Uint8Array {
  const b = new Uint8Array(24 + pad)
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  const view = new DataView(b.buffer)
  view.setUint32(16, width)
  view.setUint32(20, height)
  return b
}
const b64 = (b: Uint8Array): string => Buffer.from(b).toString('base64')

function jpeg(width: number, height: number): Uint8Array {
  return new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xe0,
    0x00,
    0x04,
    0x00,
    0x00,
    0xff,
    0xc0,
    0x00,
    0x11,
    0x08,
    height >> 8,
    height & 0xff,
    width >> 8,
    width & 0xff,
    0x03,
    0,
    0,
    0,
    0
  ])
}

describe('imageDimensions', () => {
  it('reads PNG, JPEG and GIF sizes', () => {
    expect(imageDimensions(png(9000, 120))).toEqual({ width: 9000, height: 120 })
    expect(imageDimensions(jpeg(1234, 8765))).toEqual({ width: 1234, height: 8765 })
    const gif = new Uint8Array(10)
    gif.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x10, 0x27, 0x20, 0x03])
    expect(imageDimensions(gif)).toEqual({ width: 10000, height: 800 })
  })

  it('returns null for unknown or truncated data', () => {
    expect(imageDimensions(new Uint8Array([1, 2, 3]))).toBeNull()
    expect(imageDimensions(new Uint8Array(40))).toBeNull()
  })
})

describe('oversizeReason', () => {
  it('flags a side over the limit or too many bytes, and passes the rest', () => {
    expect(oversizeReason({ width: 4001, height: 10 }, 100, 4000)).toContain('4001×10')
    expect(oversizeReason({ width: 4000, height: 4000 }, 100, 4000)).toBeNull()
    expect(oversizeReason({ width: 10, height: 10 }, MAX_IMAGE_BYTES + 1, 4000)).toContain('MB')
    expect(oversizeReason(null, 100, 4000)).toBeNull()
  })
})

describe('guardPromptImages', () => {
  const shrink: ImageResizer = async (_d, _m, maxEdge) => ({
    data: png(maxEdge, 100),
    mediaType: 'image/png'
  })

  it('returns the same prompt when no image is oversized', async () => {
    const prompt: GuardPromptMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      {
        role: 'user',
        content: [{ type: 'file', mediaType: 'image/png', data: b64(png(800, 600)) }]
      }
    ]
    const out = await guardPromptImages(prompt, shrink)
    expect(out.changed).toBe(false)
    expect(out.prompt).toBe(prompt)
  })

  it('downscales an oversized attachment without touching the original prompt', async () => {
    const big = b64(png(12000, 3000))
    const prompt: GuardPromptMessage[] = [
      { role: 'user', content: [{ type: 'file', mediaType: 'image/png', data: big }] }
    ]
    const out = await guardPromptImages(prompt, shrink)
    expect(out).toMatchObject({ changed: true, resized: 1, dropped: 0 })
    const part = (out.prompt[0].content as Array<Record<string, unknown>>)[0]
    expect(typeof part.data).toBe('string')
    const size = imageDimensions(new Uint8Array(Buffer.from(part.data as string, 'base64')))
    expect(size?.width).toBe(RESIZE_TARGET_EDGE)
    expect((prompt[0].content as Array<Record<string, unknown>>)[0].data).toBe(big)
  })

  it('handles images inside tool results and Uint8Array data', async () => {
    const prompt: GuardPromptMessage[] = [
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 't1',
            output: {
              type: 'content',
              value: [
                { type: 'text', text: 'screenshot' },
                { type: 'media', mediaType: 'image/jpeg', data: jpeg(1280, 20000) }
              ]
            }
          }
        ]
      }
    ]
    const out = await guardPromptImages(prompt, shrink)
    expect(out.resized).toBe(1)
    const result = (out.prompt[0].content as Array<Record<string, unknown>>)[0]
    const value = (result.output as { value: Array<Record<string, unknown>> }).value
    expect(value[1].data).toBeInstanceOf(Uint8Array)
    expect(value[1].mediaType).toBe('image/png')
  })

  it('replaces an image with a note when it cannot be resized', async () => {
    const prompt: GuardPromptMessage[] = [
      {
        role: 'user',
        content: [{ type: 'file', mediaType: 'image/png', data: b64(png(9000, 9000)) }]
      }
    ]
    for (const resizer of [
      (async () => null) as ImageResizer,
      (async () => {
        throw new Error('boom')
      }) as ImageResizer,
      // A resizer that returns something still too large is not trusted.
      (async () => ({ data: png(9000, 9000), mediaType: 'image/png' })) as ImageResizer
    ]) {
      const out = await guardPromptImages(prompt, resizer)
      expect(out).toMatchObject({ changed: true, resized: 0, dropped: 1 })
      const part = (out.prompt[0].content as Array<Record<string, unknown>>)[0]
      expect(part.type).toBe('text')
      expect(part.text).toContain('9000×9000')
    }
  })

  it('applies the stricter limit once a request carries many images', async () => {
    const medium = b64(png(3000, 2000))
    expect(MAX_IMAGE_EDGE).toBeGreaterThan(3000)
    const content = Array.from({ length: 21 }, () => ({
      type: 'file',
      mediaType: 'image/png',
      data: medium
    }))
    const few = await guardPromptImages([{ role: 'user', content: content.slice(0, 3) }], shrink)
    expect(few.changed).toBe(false)
    const many = await guardPromptImages([{ role: 'user', content }], shrink)
    expect(many.resized).toBe(21)
  })

  it('leaves URLs and SVGs alone', async () => {
    const prompt: GuardPromptMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'file', mediaType: 'image/png', data: 'https://example.com/huge.png' },
          { type: 'file', mediaType: 'image/svg+xml', data: b64(png(9000, 9000)) }
        ]
      }
    ]
    expect((await guardPromptImages(prompt, shrink)).changed).toBe(false)
  })

  it('catches a 6000 px image — well before any provider hard limit', async () => {
    const prompt: GuardPromptMessage[] = [
      {
        role: 'user',
        content: [{ type: 'file', mediaType: 'image/png', data: b64(png(6000, 4500)) }]
      }
    ]
    expect((await guardPromptImages(prompt, shrink)).resized).toBe(1)
  })

  it('handles the tagged data form and a bare "image" media type (newer prompt format)', async () => {
    const prompt: GuardPromptMessage[] = [
      {
        role: 'user',
        content: [
          {
            type: 'file',
            mediaType: 'image',
            data: { type: 'data', data: b64(png(9000, 500)) }
          },
          { type: 'file', mediaType: 'image/png', data: { type: 'url', url: 'https://x/y.png' } }
        ]
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            output: {
              type: 'content',
              value: [
                {
                  type: 'file',
                  mediaType: 'image/jpeg',
                  data: { type: 'data', data: jpeg(7000, 7000) }
                }
              ]
            }
          }
        ]
      }
    ]
    const out = await guardPromptImages(prompt, shrink)
    expect(out).toMatchObject({ changed: true, resized: 2, dropped: 0 })
    const userParts = out.prompt[0].content as Array<Record<string, unknown>>
    const first = userParts[0].data as { type: string; data: unknown }
    expect(first.type).toBe('data')
    expect(typeof first.data).toBe('string')
    expect(userParts[0].mediaType).toBe('image/png')
    // URL variants are left exactly as they were.
    expect(userParts[1].data).toEqual({ type: 'url', url: 'https://x/y.png' })
    const toolPart = (out.prompt[1].content as Array<Record<string, unknown>>)[0]
    const inner = (toolPart.output as { value: Array<Record<string, unknown>> }).value[0]
    const innerData = inner.data as { type: string; data: unknown }
    expect(innerData.type).toBe('data')
    expect(innerData.data).toBeInstanceOf(Uint8Array)
  })
})
