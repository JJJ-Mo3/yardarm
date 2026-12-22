/**
 * Plan approval can start the approved plan as a goal: the agent then keeps
 * working, judged after every turn, until the plan is done or the turn limit
 * is reached — instead of running once and stopping at the default limit.
 *
 * The renderer's plan card adds a `startGoal` field to the submit_plan
 * approval resume; the session manager strips it (the SDK must never see it),
 * sets the goal, and then forwards the plain resume.
 *
 * Also here: the ESTIMATED TURNS guidance + parser. The planning agent is
 * asked to estimate how many turns its plan needs; the card shows that and
 * uses it to size the turn limit.
 */

/** Goal turn limit used when neither the card nor Settings → Models sets one. */
export const DEFAULT_PLAN_GOAL_TURNS = 50
/** Upper bound accepted from the plan card. */
export const MAX_PLAN_GOAL_TURNS = 1000

export interface PlanGoalRequest {
  /** Goal objective: the approved plan, titled. */
  objective: string
  /** Turn limit for the goal. */
  maxRuns: number
}

export interface PlanGoalSplit {
  /** Resume payload to forward to the host (`startGoal` always removed). */
  resumeData: unknown
  /** The goal to set before resuming; null when none was requested. */
  goal: PlanGoalRequest | null
}

/** The goal objective for an approved plan — same shape the CLI uses. */
export function formatPlanGoalObjective(title: string | undefined, plan: string): string {
  const heading = title?.trim()
  return heading ? `# ${heading}\n\n${plan}` : plan
}

/** Clamp a user-entered turn limit to a positive integer within bounds. */
export function clampPlanGoalTurns(value: unknown, fallback = DEFAULT_PLAN_GOAL_TURNS): number {
  const n = typeof value === 'number' ? value : Number.NaN
  if (!Number.isFinite(n)) return fallback
  return Math.min(MAX_PLAN_GOAL_TURNS, Math.max(1, Math.floor(n)))
}

/**
 * Split a `startGoal` request out of a submit_plan approval resume. A goal is
 * only produced for an approved plan; rejections, other tools, and resumes
 * without the field pass through (minus the field). When the plan text is
 * missing (its file could not be read for the card) the goal points at the
 * plan file instead, so the request is never silently dropped.
 */
export function splitPlanGoal(toolName: string | undefined, resumeData: unknown): PlanGoalSplit {
  if (!resumeData || typeof resumeData !== 'object' || Array.isArray(resumeData)) {
    return { resumeData, goal: null }
  }
  const data = resumeData as Record<string, unknown>
  if (!('startGoal' in data)) return { resumeData, goal: null }
  const rest = { ...data }
  delete rest.startGoal
  const request = data.startGoal
  const plan = typeof data.plan === 'string' ? data.plan.trim() : ''
  const planPath = typeof data.path === 'string' ? data.path.trim() : ''
  if (
    toolName !== 'submit_plan' ||
    data.action !== 'approved' ||
    !request ||
    typeof request !== 'object' ||
    (!plan && !planPath)
  ) {
    return { resumeData: rest, goal: null }
  }
  const title = typeof data.title === 'string' ? data.title : undefined
  return {
    resumeData: rest,
    goal: {
      objective: plan
        ? formatPlanGoalObjective(title, plan)
        : `Carry out the approved plan in ${planPath} until every step is complete and verified.`,
      maxRuns: clampPlanGoalTurns((request as Record<string, unknown>).maxRuns)
    }
  }
}

// ---- Turn estimate ----------------------------------------------------------

/**
 * Stable prefix of the estimate guidance — the agent host removes stale
 * entries by this prefix, so rewording the guidance still clears variants
 * persisted by earlier boots.
 */
export const PLAN_ESTIMATE_GUIDANCE_PREFIX =
  'When you submit a plan, include a single line of the form "ESTIMATED TURNS:'

/**
 * Injected into the SDK's pluginInstructions state at host boot. Asks the
 * planning agent for its own estimate of how many turns the plan needs; the
 * plan card shows it and uses it to size the goal's turn limit. The UI must
 * degrade to nothing when the line is absent (weaker models may omit it).
 */
export const PLAN_ESTIMATE_GUIDANCE =
  PLAN_ESTIMATE_GUIDANCE_PREFIX +
  ' <whole number> — <one short reason>" in the plan file. A turn is one uninterrupted ' +
  'working session that ends when you stop to report progress; after each one your work is ' +
  'checked against the plan and you continue if it is not finished. Estimate how many such ' +
  'turns implementing and verifying the whole plan will realistically take — count roughly ' +
  'one turn per substantial step, plus turns for running checks and fixing what they find. ' +
  'Give your honest best estimate, not a minimum.'

export interface PlanTurnEstimate {
  turns: number
  reason: string
}

/**
 * Lenient one-line matcher: tolerates markdown bold/list/quote prefixes,
 * casing, "~"/"about", a range ("8-12" → the upper end), and a missing reason.
 */
const ESTIMATE_RE =
  /^[>\s*-]*(?:\*\*)?estimated\s+turns(?:\*\*)?\s*[:=\-–—]\s*(?:\*\*)?\s*(?:~|≈|about\s+|approx(?:imately|\.)?\s+)?(\d{1,4})(?:\s*(?:-|–|—|to)\s*(\d{1,4}))?(?:\*\*)?\s*(?:turns?\b)?[\s.:,—–-]*(.*)$/imu

/** Parse the agent's ESTIMATED TURNS line from a plan, if present and sane. */
export function parsePlanTurnEstimate(text: string): PlanTurnEstimate | null {
  const m = ESTIMATE_RE.exec(text)
  if (!m) return null
  const turns = Math.max(Number(m[1]), m[2] ? Number(m[2]) : 0)
  if (!Number.isFinite(turns) || turns < 1) return null
  const reason = (m[3] ?? '').replace(/\*\*\s*$/, '').trim()
  return { turns: Math.min(turns, MAX_PLAN_GOAL_TURNS), reason }
}

/** Remove the ESTIMATED TURNS line (the plan card shows it separately). */
export function stripPlanEstimateLine(text: string): string {
  if (!ESTIMATE_RE.test(text)) return text
  return text
    .split('\n')
    .filter((line) => !ESTIMATE_RE.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Turn limit to prefill for a plan: the user's default, raised when the
 * agent's estimate (plus half again and a little slack for fix-up turns)
 * would not fit under it. An estimate never lowers the limit — it is a
 * guess, and the limit is a safety cap, not a target.
 */
export function suggestPlanGoalTurns(estimate: number | null, defaultTurns: number): number {
  const base = clampPlanGoalTurns(defaultTurns)
  if (estimate === null || !Number.isFinite(estimate) || estimate < 1) return base
  const withHeadroom = Math.ceil(estimate * 1.5) + 2
  return clampPlanGoalTurns(Math.max(base, withHeadroom))
}

// ---- Display ----------------------------------------------------------------

export interface GoalDisplay {
  /** One clean line naming the goal (markdown markers removed). */
  title: string
  /** The rest of the objective as markdown; empty for one-line goals. */
  body: string
}

/**
 * Split a goal objective for display. A plan-as-goal objective is a whole
 * markdown document ("# Title" + the plan, with the agent's marker lines), so
 * showing it as one run of plain text reads as noise: the UI shows the title
 * on its own line and renders the body as markdown on demand.
 */
export function goalDisplayParts(objective: string): GoalDisplay {
  const cleaned = stripPlanEstimateLine(objective)
    .split('\n')
    .filter((line) => !/^[>\s*-]*(?:\*\*)?confidence(?:\*\*)?\s*[:=\-–—]/i.test(line))
    .join('\n')
    .trim()
  const lines = cleaned.split('\n')
  const first = lines.findIndex((line) => line.trim().length > 0)
  if (first < 0) return { title: objective.trim(), body: '' }
  const title = lines[first]
    .trim()
    .replace(/^#{1,6}\s+/, '')
    .replace(/^[-*+]\s+/, '')
    .replace(/^\d+[.)]\s+/, '')
    .replace(/[*_`]/g, '')
    .trim()
  const body = lines
    .slice(first + 1)
    .join('\n')
    .trim()
  return { title: title || cleaned, body }
}

// ---- After approval ---------------------------------------------------------

/** Stable prefix of the guidance below (prefix-reconciled like the others). */
export const PLAN_APPROVED_GUIDANCE_PREFIX = 'After a plan has been approved, implement it.'

/**
 * Injected into the SDK's pluginInstructions state at host boot. submit_plan
 * stays available outside plan mode, and a careful model will re-submit the
 * plan it is already carrying out (to report progress, or after judge
 * feedback) — which re-prompts the user every turn and restarts the goal.
 */
export const PLAN_APPROVED_GUIDANCE =
  PLAN_APPROVED_GUIDANCE_PREFIX +
  ' While you are carrying out an approved plan, do not call submit_plan again for that ' +
  'same plan — not to report progress, not to tick off steps, and not in response to goal or ' +
  'judge feedback; just keep working through it. Call submit_plan again when the user asks ' +
  'for a new or revised plan, or when you must materially change the approved approach. ' +
  'This never applies in plan mode: there, every planning request still ends with submit_plan ' +
  'so the user can review the plan, even if an earlier plan was approved before.'

/** Same plan file? Compares full paths, falling back to the file name. */
export function isSamePlanFile(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false
  const norm = (p: string): string => p.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  const x = norm(a)
  const y = norm(b)
  if (x === y) return true
  const base = (p: string): string => p.slice(p.lastIndexOf('/') + 1)
  return (
    base(x).length > 0 &&
    base(x) === base(y) &&
    (x.endsWith(`/${y}`) || y.endsWith(`/${x}`) || !x.includes('/') || !y.includes('/'))
  )
}

/**
 * Fingerprint of a plan's text for "is this the plan that was approved?".
 * Whitespace-insensitive so a re-read of the same file compares equal, but
 * any change to the words — including ticking a checkbox — makes it differ.
 */
export function planFingerprint(plan: string): string {
  return plan.replace(/\s+/g, ' ').trim()
}
