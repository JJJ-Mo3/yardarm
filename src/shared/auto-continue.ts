/**
 * Tasks auto-continue: opt-in behavior that keeps long task lists moving.
 * When a run ends normally ('complete') but the agent's task list still has
 * unfinished items — and nothing is waiting on the user — the session manager
 * sends a hidden continue prompt instead of making the user queue "continue"
 * messages by hand. Pure helpers shared across processes; the session manager
 * resolves the effective per-chat value (subchat override falling back to the
 * global app_settings default) and enforces the budget/progress guards.
 */

import type { TaskItem } from './ui-message'

/**
 * Hard cap on auto-continue rounds per user prompt, so a confused model can
 * never loop forever. Each real user send re-arms the budget.
 */
export const AUTO_CONTINUE_MAX_ROUNDS = 25

/**
 * How many rounds in a row may finish without changing the task list before
 * auto-continue pauses. A single round often does real work on one large task
 * without completing it, so one unchanged list is not a stall.
 */
export const AUTO_CONTINUE_STALL_ROUNDS = 3

export type AutoContinueDecision =
  | { action: 'continue'; stalledRounds: number }
  /** Budget for this user prompt is used up. */
  | { action: 'stop'; reason: 'budget' }
  /** The last round did nothing at all: no tool calls and no task changes. */
  | { action: 'stop'; reason: 'idle' }
  /** Several rounds worked but never moved the task list. */
  | { action: 'stop'; reason: 'stalled' }

/**
 * Decide whether to send another hidden continue prompt after a run ended
 * with unfinished tasks. Progress is judged by more than the task list: a
 * round that used tools but left the list unchanged is tolerated for a few
 * rounds (long tasks), while a round that did nothing stops immediately.
 */
export function decideAutoContinue(input: {
  /** Auto-continue rounds already sent for this user prompt. */
  rounds: number
  /** Task list identical to the one seen when the previous round was sent. */
  tasksUnchanged: boolean
  /** Tool calls the agent made during the round that just ended. */
  toolCalls: number
  /** Consecutive unchanged-list rounds before this one. */
  stalledRounds: number
}): AutoContinueDecision {
  if (input.rounds >= AUTO_CONTINUE_MAX_ROUNDS) return { action: 'stop', reason: 'budget' }
  if (input.rounds === 0 || !input.tasksUnchanged) return { action: 'continue', stalledRounds: 0 }
  if (input.toolCalls === 0) return { action: 'stop', reason: 'idle' }
  const stalledRounds = input.stalledRounds + 1
  if (stalledRounds >= AUTO_CONTINUE_STALL_ROUNDS) return { action: 'stop', reason: 'stalled' }
  return { action: 'continue', stalledRounds }
}

/**
 * Effective auto-continue value for a session: the per-subchat override wins
 * when set; otherwise the global default applies (absent/undefined = off —
 * this feature is opt-in).
 */
export function resolveAutoContinue(
  subchatValue: boolean | null | undefined,
  globalValue: unknown
): boolean {
  if (typeof subchatValue === 'boolean') return subchatValue
  return globalValue === true
}

/** Tasks that still need work: anything not completed or cancelled. */
export function countUnfinishedTasks(tasks: TaskItem[]): number {
  return tasks.filter((t) => t.status !== 'completed' && t.status !== 'cancelled').length
}

/**
 * Stable fingerprint of the task list's identities + statuses, used to detect
 * a round that left the list unchanged (see decideAutoContinue).
 */
export function tasksFingerprint(tasks: TaskItem[]): string {
  return JSON.stringify(tasks.map((t) => [t.id ?? t.content ?? '', t.status ?? '']))
}

/**
 * Hidden continue prompt. The `<system-reminder>` wrapper makes the SDK
 * filter it from later recalls, so no fake user turn pollutes agent memory —
 * the transcript record is the session manager's info marker.
 */
export function buildTasksContinuePrompt(remaining: number): string {
  return (
    '<system-reminder>\nThe previous run ended, but the task list still has ' +
    `${remaining} unfinished task${remaining === 1 ? '' : 's'}. Continue working through ` +
    'the remaining tasks from where you left off. If a task cannot be completed or ' +
    'genuinely needs the user, say so explicitly instead of stopping silently.\n' +
    '</system-reminder>'
  )
}
