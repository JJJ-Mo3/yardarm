import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ATTACHMENTS_DIR,
  MAX_SAVED_ATTACHMENTS,
  attachmentNote,
  saveAttachments,
  savedAttachmentName
} from './attachment-store'

const b64 = (text: string): string => Buffer.from(text).toString('base64')
let cwd: string
beforeEach(async () => {
  cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'yardarm-attach-'))
})
afterEach(async () => {
  await fs.rm(cwd, { recursive: true, force: true })
})

describe('savedAttachmentName', () => {
  const bytes = new Uint8Array([1, 2, 3])

  it('keeps a plain name and prefixes a content hash', () => {
    expect(
      savedAttachmentName({ data: '', mediaType: 'text/markdown', filename: 'spec.md' }, bytes)
    ).toMatch(/^[0-9a-f]{8}-spec\.md$/)
  })

  it('never lets a name escape the folder', () => {
    for (const filename of [
      '../../etc/passwd',
      '..\\..\\win.ini',
      '/abs/path/x.png',
      '.hidden',
      ''
    ]) {
      const name = savedAttachmentName({ data: '', mediaType: 'image/png', filename }, bytes)
      expect(name).not.toMatch(/[\\/]/)
      expect(name).not.toContain('..')
      expect(name).toMatch(/^[0-9a-f]{8}-[A-Za-z0-9]/)
    }
  })

  it('adds an extension from the media type when the name has none', () => {
    expect(savedAttachmentName({ data: '', mediaType: 'image/png' }, bytes)).toMatch(
      /-attachment\.png$/
    )
    expect(
      savedAttachmentName({ data: '', mediaType: 'image/jpeg', filename: 'photo' }, bytes)
    ).toMatch(/-photo\.jpg$/)
  })
})

describe('attachmentNote', () => {
  it('names every path and is null when nothing was saved', () => {
    expect(attachmentNote([])).toBeNull()
    const note = attachmentNote(['.yardarm/attachments/a.md', '.yardarm/attachments/b.png'])
    expect(note).toContain('.yardarm/attachments/a.md, .yardarm/attachments/b.png')
  })
})

describe('saveAttachments', () => {
  it('writes the files inside the working directory and returns relative paths', async () => {
    const saved = await saveAttachments(cwd, [
      { data: b64('# Spec\nhello'), mediaType: 'text/markdown', filename: 'spec.md' },
      { data: b64('png-bytes'), mediaType: 'image/png', filename: 'mock.png' }
    ])
    expect(saved).toHaveLength(2)
    for (const rel of saved) expect(rel.startsWith(`${ATTACHMENTS_DIR}/`)).toBe(true)
    expect(await fs.readFile(path.join(cwd, saved[0]), 'utf8')).toBe('# Spec\nhello')
  })

  it('is idempotent for the same file and distinguishes different content', async () => {
    const file = { data: b64('same'), mediaType: 'text/plain', filename: 'a.txt' }
    const first = await saveAttachments(cwd, [file, file])
    expect(first).toHaveLength(1)
    const again = await saveAttachments(cwd, [file])
    expect(again).toEqual(first)
    const other = await saveAttachments(cwd, [{ ...file, data: b64('different') }])
    expect(other[0]).not.toBe(first[0])
    expect(await fs.readdir(path.join(cwd, ATTACHMENTS_DIR))).toHaveLength(2)
  })

  it('skips empty data, caps the count, and never throws', async () => {
    const many = Array.from({ length: MAX_SAVED_ATTACHMENTS + 5 }, (_, i) => ({
      data: b64(`file ${i}`),
      mediaType: 'text/plain',
      filename: `f${i}.txt`
    }))
    expect(await saveAttachments(cwd, many)).toHaveLength(MAX_SAVED_ATTACHMENTS)
    expect(await saveAttachments(cwd, [{ data: '', mediaType: 'text/plain' }])).toEqual([])
    expect(await saveAttachments(cwd, [])).toEqual([])
  })

  it('refuses to write through a symlinked attachments folder', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'yardarm-outside-'))
    try {
      await fs.mkdir(path.join(cwd, '.yardarm'))
      await fs.symlink(outside, path.join(cwd, ATTACHMENTS_DIR))
      const saved = await saveAttachments(cwd, [
        { data: b64('secret'), mediaType: 'text/plain', filename: 'a.txt' }
      ])
      expect(saved).toEqual([])
      expect(await fs.readdir(outside)).toEqual([])
    } finally {
      await fs.rm(outside, { recursive: true, force: true })
    }
  })
})
