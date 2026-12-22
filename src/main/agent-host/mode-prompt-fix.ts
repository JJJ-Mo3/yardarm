/**
 * Keeps the mode section of the system prompt truthful after a plan is
 * approved. The SDK resumes the suspended plan run with the instructions it
 * started with, so the model keeps reading "# Plan Mode — READ-ONLY" for the
 * rest of that run — and with an approved plan running as a goal, that run
 * lasts many turns. The session is in build mode and edits are allowed, but a
 * model that takes its instructions literally stops and says it cannot act.
 *
 * This runs on the outgoing prompt only: when the session is no longer in
 * plan mode, a leftover plan-mode section is replaced with the current build
 * prompt (or, if its end cannot be found, overridden by a notice placed
 * directly above it). Pure — the host supplies the mode and the build prompt.
 */

/** Heading the SDK's plan-mode prompt starts with. */
export const PLAN_MODE_HEADING = '# Plan Mode — READ-ONLY'
/** Last sentence of the SDK's plan-mode prompt. */
export const PLAN_MODE_TERMINATOR = 'Do NOT start implementing until the plan is approved.'

/** Placed above a plan-mode section whose end could not be located. */
export const BUILD_MODE_OVERRIDE =
  '# Mode update — you are in BUILD mode\n\n' +
  'The plan was approved and the session has switched to build mode. The "Plan Mode — ' +
  'READ-ONLY" section below is out of date: ignore it. You have full access to your tools ' +
  'and may read, write, edit files and run commands to implement the approved plan.\n\n'

export interface ModePromptMessage {
  role: string
  content: unknown
  providerOptions?: unknown
}

/** The base prompt's environment line naming the mode. */
const CURRENT_MODE_LINE = /^(Current mode:[ \t]*)plan[ \t]*$/m
/** Plan-mode-only tool guidance blocks (each runs to the next tool entry or heading). */
const PLAN_SUBMIT_BLOCK =
  /\n\*\*submit_plan\*\* — Submit a completed implementation plan for user review\n(?:(?!\n\*\*|\n#)[\s\S])*/
const PLAN_FILE_ACCESS_BLOCK = /\n\*\*Plan file access\*\*(?:(?!\n\*\*|\n#)[\s\S])*/
/** What replaces the plan-mode submit_plan guidance once a plan is approved. */
const BUILD_SUBMIT_BLOCK =
  '\n**submit_plan** — Submit a plan for user review\n' +
  '- The current plan is already approved: implement it. Use this tool only when the user ' +
  'asks for a new or revised plan.'

/**
 * Replace stale plan-mode instructions in one system-prompt string: the mode
 * section itself, the "Current mode: plan" environment line, and the
 * plan-only tool guidance. Each step is a no-op when its text is absent.
 */
export function fixStaleModeText(
  text: string,
  buildPrompt: string | null,
  modeId = 'build'
): string {
  let out = text
  // The section can appear more than once (the SDK assembles the system prompt
  // from several sources); fix every copy. Bounded so a surprise can't loop.
  let from = 0
  for (let i = 0; i < 8; i++) {
    const start = out.indexOf(PLAN_MODE_HEADING, from)
    if (start < 0) break
    const endMarker = out.indexOf(PLAN_MODE_TERMINATOR, start)
    if (endMarker >= 0 && buildPrompt) {
      // First copy becomes the build prompt; any further copy is dropped.
      const replacement = i === 0 ? buildPrompt.trim() : ''
      out = out.slice(0, start) + replacement + out.slice(endMarker + PLAN_MODE_TERMINATOR.length)
      from = start + replacement.length
    } else {
      const noticeStart = start - BUILD_MODE_OVERRIDE.length
      const alreadyNoticed =
        noticeStart >= 0 && out.slice(noticeStart, start) === BUILD_MODE_OVERRIDE
      if (!alreadyNoticed) out = out.slice(0, start) + BUILD_MODE_OVERRIDE + out.slice(start)
      from = out.indexOf(PLAN_MODE_HEADING, from) + PLAN_MODE_HEADING.length
    }
  }
  return out
    .replace(new RegExp(CURRENT_MODE_LINE.source, 'gm'), `$1${modeId}`)
    .replace(new RegExp(PLAN_SUBMIT_BLOCK.source, 'g'), BUILD_SUBMIT_BLOCK)
    .replace(new RegExp(PLAN_FILE_ACCESS_BLOCK.source, 'g'), '')
}

export interface ModePromptFixResult {
  /** Original array reference when nothing changed. */
  prompt: ModePromptMessage[]
  changed: boolean
}

/**
 * Fix stale plan-mode instructions in the system messages of a prompt. A
 * no-op while the session really is in plan mode, or when no system message
 * carries the plan-mode section. Never mutates the input.
 */
export function fixStaleModePrompt(
  prompt: ModePromptMessage[],
  modeId: string | undefined,
  buildPrompt: string | null
): ModePromptFixResult {
  if (!modeId || modeId === 'plan') return { prompt, changed: false }
  let changed = false
  const next = prompt.map((message) => {
    if (message.role !== 'system') return message
    if (typeof message.content === 'string') {
      const fixed = fixStaleModeText(message.content, buildPrompt, modeId)
      if (fixed === message.content) return message
      changed = true
      return { ...message, content: fixed }
    }
    if (Array.isArray(message.content)) {
      let partChanged = false
      const parts = message.content.map((part: unknown) => {
        if (
          part !== null &&
          typeof part === 'object' &&
          typeof (part as { text?: unknown }).text === 'string'
        ) {
          const text = (part as { text: string }).text
          const fixed = fixStaleModeText(text, buildPrompt, modeId)
          if (fixed !== text) {
            partChanged = true
            return { ...(part as object), text: fixed }
          }
        }
        return part
      })
      if (!partChanged) return message
      changed = true
      return { ...message, content: parts }
    }
    return message
  })
  return changed ? { prompt: next, changed } : { prompt, changed: false }
}

/** How many plan-mode headings a prompt still carries, by where they are (diagnostics). */
export function countPlanModeHeadings(prompt: ModePromptMessage[]): {
  system: number
  other: number
} {
  const count = (text: string): number => text.split(PLAN_MODE_HEADING).length - 1
  const textOf = (content: unknown): string =>
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content
            .map((p) =>
              p !== null &&
              typeof p === 'object' &&
              typeof (p as { text?: unknown }).text === 'string'
                ? (p as { text: string }).text
                : ''
            )
            .join('\n')
        : ''
  let system = 0
  let other = 0
  for (const m of prompt) {
    if (m.role === 'system') system += count(textOf(m.content))
    else other += count(textOf(m.content))
  }
  return { system, other }
}
