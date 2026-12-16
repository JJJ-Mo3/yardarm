/**
 * Durable copies of chat attachments. An attachment otherwise exists only
 * inside the message it was sent with: once the runtime's memory compacts
 * older messages (routine on long runs and goals), or when the work moves to
 * a subagent, the agent can no longer see the file and asks the user to paste
 * it or put it somewhere readable. So every attachment is also written into
 * the chat's working directory, kept out of git, and the prompt names the
 * paths so the agent can reopen the files with its own tools at any time.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { simpleGit } from 'simple-git'
import type { FileAttachment } from '../../../shared/ipc-types'
import { resolveInside } from '../git/safe-ref'
import { ensureExcludeLine } from '../wiki/wiki-fs'

/** Folder (relative to the chat's working directory) attachments are saved in. */
export const ATTACHMENTS_DIR = '.yardarm/attachments'
/** Largest single attachment that is saved (decoded bytes). */
export const MAX_SAVED_ATTACHMENT_BYTES = 25 * 1024 * 1024
/** Most attachments saved from one message. */
export const MAX_SAVED_ATTACHMENTS = 20

const EXTENSION_BY_TYPE: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'application/pdf': 'pdf',
  'text/markdown': 'md',
  'text/plain': 'txt',
  'application/json': 'json'
}

/**
 * A safe file name for a saved attachment: the content hash keeps distinct
 * files apart (and makes re-sending the same file a no-op), and the original
 * name is reduced to plain characters so it can never escape the folder.
 */
export function savedAttachmentName(file: FileAttachment, bytes: Uint8Array): string {
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 8)
  const base = path
    .basename((file.filename ?? '').replace(/\\/g, '/'))
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[.-]+/, '')
    .slice(-80)
  const fallbackExt = EXTENSION_BY_TYPE[file.mediaType.split(';')[0].trim().toLowerCase()]
  const name = base || `attachment${fallbackExt ? `.${fallbackExt}` : ''}`
  const withExt = !name.includes('.') && fallbackExt ? `${name}.${fallbackExt}` : name
  return `${hash}-${withExt}`
}

/** The line appended to the prompt so the agent knows where the copies are. */
export function attachmentNote(relativePaths: string[]): string | null {
  if (relativePaths.length === 0) return null
  return (
    '[The attached files are also saved in the working directory, so you can open them again ' +
    'with your file tools at any time — including later, when this message is no longer in ' +
    `your context: ${relativePaths.join(', ')}]`
  )
}

/**
 * Write the attachments under `<cwd>/.yardarm/attachments/` and return their
 * paths relative to cwd. Best-effort per file: anything that cannot be saved
 * is skipped, never thrown — the message itself must still be sent.
 */
export async function saveAttachments(cwd: string, files: FileAttachment[]): Promise<string[]> {
  if (files.length === 0) return []
  const dir = resolveInside(cwd, ATTACHMENTS_DIR)
  try {
    // Refuse to write through a symlinked folder that could point elsewhere.
    for (const p of [path.dirname(dir), dir]) {
      const stat = await fs.lstat(p).catch(() => null)
      if (stat?.isSymbolicLink()) return []
    }
    await fs.mkdir(dir, { recursive: true })
  } catch {
    return []
  }
  try {
    // info/exclude (shared common dir for worktrees), never the user's .gitignore.
    const rel = (await simpleGit(cwd).raw(['rev-parse', '--git-path', 'info/exclude'])).trim()
    await ensureExcludeLine(path.resolve(cwd, rel), `${ATTACHMENTS_DIR}/`)
  } catch {
    // not a git repo — exclusion is best-effort
  }
  const saved: string[] = []
  for (const file of files.slice(0, MAX_SAVED_ATTACHMENTS)) {
    try {
      const bytes = Buffer.from(file.data, 'base64')
      if (bytes.length === 0 || bytes.length > MAX_SAVED_ATTACHMENT_BYTES) continue
      const name = savedAttachmentName(file, bytes)
      const target = resolveInside(dir, name)
      const existing = await fs.stat(target).catch(() => null)
      if (!existing || existing.size !== bytes.length) await fs.writeFile(target, bytes)
      const relative = `${ATTACHMENTS_DIR}/${name}`
      if (!saved.includes(relative)) saved.push(relative)
    } catch {
      // skip this file
    }
  }
  return saved
}
