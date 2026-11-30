/**
 * Plan approval can start the approved plan as a goal: the agent then keeps
 * working, judged after every turn, until the plan is done or the turn limit
 * is reached — instead of running once and stopping at the default limit.
 *
 * The renderer's plan card adds a `startGoal` field to the submit_plan
 * approval resume; the session manager strips it (the SDK must never see it),
 * sets the goal, and then forwards the plain resume.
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
