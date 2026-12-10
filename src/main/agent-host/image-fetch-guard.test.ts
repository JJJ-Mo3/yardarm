import { describe, expect, it, vi } from 'vitest'
import {
  guardRequestBody,
  mayContainInlineImage,
  wrapFetchWithImageGuard
} from './image-fetch-guard'
import { imageDimensions, type ImageResizer } from './image-guard'

/** PNG header with the given size, padded so its base64 is long enough to count. */
function png(width: number, height: number): string {
  const b = new Uint8Array(400)
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  const view = new DataView(b.buffer)
  view.setUint32(16, width)
  view.setUint32(20, height)
  return Buffer.from(b).toString('base64')
}
function jpegBytes(width: number, height: number): Uint8Array {
  const b = new Uint8Array(400)
  b.set([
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
    0x03
  ])
  return b
}
const sizeOf = (base64: string): { width: number; height: number } | null =>
  imageDimensions(new Uint8Array(Buffer.from(base64, 'base64')))

/** Resizer that returns a small JPEG — also exercises media-type retagging. */
const toSmallJpeg: ImageResizer = async (_d, _m, maxEdge) => ({
  data: jpegBytes(maxEdge, 100),
  mediaType: 'image/jpeg'
})

describe('guardRequestBody', () => {
  it('ignores bodies without inline images or with only small ones', async () => {
    expect(
      await guardRequestBody('{"messages":[{"role":"user","content":"hi"}]}', toSmallJpeg)
    ).toBeNull()
    expect(await guardRequestBody('not json iVBORw0KGgo', toSmallJpeg)).toBeNull()
    const small = JSON.stringify({
      messages: [{ content: [{ type: 'image', source: { type: 'base64', data: png(800, 600) } }] }]
    })
    expect(mayContainInlineImage(small)).toBe(true)
    expect(await guardRequestBody(small, toSmallJpeg)).toBeNull()
  })

  it('fixes an Anthropic-style image block and retags its media type', async () => {
    const body = JSON.stringify({
      model: 'm',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look' },
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: png(9000, 9000) }
            }
          ]
        }
      ]
    })
    const out = await guardRequestBody(body, toSmallJpeg)
    expect(out).toMatchObject({ resized: 1, dropped: 0 })
    const source = JSON.parse(out!.body).messages[0].content[1].source
    expect(source.media_type).toBe('image/jpeg')
    expect(sizeOf(source.data)?.width).toBe(2000)
    expect(JSON.parse(out!.body).messages[0].content[0]).toEqual({ type: 'text', text: 'look' })
  })

  it('fixes OpenAI data URLs, Google inlineData and Bedrock bytes', async () => {
    const body = JSON.stringify({
      a: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${png(8500, 100)}` } }],
      b: [{ inlineData: { mimeType: 'image/png', data: png(100, 12000) } }],
      c: [{ image: { format: 'png', source: { bytes: png(5000, 5000) } } }]
    })
    const out = await guardRequestBody(body, toSmallJpeg)
    expect(out?.resized).toBe(3)
    const parsed = JSON.parse(out!.body)
    expect(parsed.a[0].image_url.url.startsWith('data:image/jpeg;base64,/9j/')).toBe(true)
    expect(parsed.b[0].inlineData.mimeType).toBe('image/jpeg')
    expect(sizeOf(parsed.c[0].image.source.bytes)?.width).toBe(2000)
  })

  it('replaces the block with a note when the image cannot be resized', async () => {
    const body = JSON.stringify({
      messages: [
        {
          content: [
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: png(9000, 9000) }
            }
          ]
        }
      ],
      contents: [{ parts: [{ inlineData: { mimeType: 'image/png', data: png(9000, 9000) } }] }]
    })
    const out = await guardRequestBody(body, async () => null)
    expect(out).toMatchObject({ resized: 0, dropped: 2 })
    const parsed = JSON.parse(out!.body)
    expect(parsed.messages[0].content[0].type).toBe('text')
    expect(parsed.messages[0].content[0].text).toContain('9000×9000')
    expect(Object.keys(parsed.contents[0].parts[0])).toEqual(['text'])
  })
})

describe('wrapFetchWithImageGuard', () => {
  const big = JSON.stringify({
    messages: [
      { content: [{ type: 'image', source: { media_type: 'image/png', data: png(9000, 10) } }] }
    ]
  })

  it('rewrites oversized POST bodies and reports it', async () => {
    const inner = vi.fn(async (_input: unknown, _init?: RequestInit) => new Response('ok'))
    const onFixed = vi.fn()
    const guarded = wrapFetchWithImageGuard(inner as never, toSmallJpeg, onFixed)
    await guarded('https://api.example/v1/messages', {
      method: 'POST',
      headers: { 'content-length': '999', 'x-api-key': 'k' },
      body: big
    })
    const init = inner.mock.calls[0][1] as RequestInit
    expect(init.body).not.toBe(big)
    expect(new Headers(init.headers).get('content-length')).toBeNull()
    expect(new Headers(init.headers).get('x-api-key')).toBe('k')
    expect(onFixed).toHaveBeenCalledWith({ resized: 1, dropped: 0 })
  })

  it('passes everything else through untouched', async () => {
    const inner = vi.fn(async (_input: unknown, _init?: RequestInit) => new Response('ok'))
    const guarded = wrapFetchWithImageGuard(inner as never, toSmallJpeg, () => {})
    const getInit = { method: 'GET' }
    await guarded('https://x/y', getInit)
    expect(inner.mock.calls[0][1]).toBe(getInit)
    const small = { method: 'POST', body: '{"a":1}' }
    await guarded('https://x/y', small)
    expect(inner.mock.calls[1][1]).toBe(small)
  })

  it('still sends the original request when the resizer throws', async () => {
    const inner = vi.fn(async (_input: unknown, _init?: RequestInit) => new Response('ok'))
    const failing: ImageResizer = async () => {
      throw new Error('boom')
    }
    const guarded = wrapFetchWithImageGuard(inner as never, failing, () => {})
    await guarded('https://x/y', { method: 'POST', body: big })
    expect(inner).toHaveBeenCalledTimes(1)
  })

  it('passes through until the resizer is ready', async () => {
    const inner = vi.fn(async (_input: unknown, _init?: RequestInit) => new Response('ok'))
    const init = { method: 'POST', body: big }
    const guarded = wrapFetchWithImageGuard(
      inner as never,
      toSmallJpeg,
      () => {},
      () => false
    )
    await guarded('https://x/y', init)
    expect(inner.mock.calls[0][1]).toBe(init)
  })

  it('also fixes bodies carried on a Request object', async () => {
    const inner = vi.fn(async (_input: unknown, _init?: RequestInit) => new Response('ok'))
    const guarded = wrapFetchWithImageGuard(inner as never, toSmallJpeg, () => {})
    const request = new Request('https://api.example/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': 'k' },
      body: big
    })
    await guarded(request)
    expect(inner.mock.calls[0][0]).toBe('https://api.example/v1/messages')
    const init = inner.mock.calls[0][1] as RequestInit
    expect(typeof init.body).toBe('string')
    expect(init.body).not.toBe(big)
    expect(new Headers(init.headers).get('x-api-key')).toBe('k')
    // A small Request is forwarded as the same object.
    const small = new Request('https://x/y', { method: 'POST', body: '{"a":1}' })
    await guarded(small)
    expect(inner.mock.calls[1][0]).toBe(small)
  })
})
