import { describe, expect, it } from 'vitest'
import {
  DEFAULT_PLAN_GOAL_TURNS,
  MAX_PLAN_GOAL_TURNS,
  PLAN_APPROVED_GUIDANCE,
  PLAN_APPROVED_GUIDANCE_PREFIX,
  PLAN_ESTIMATE_GUIDANCE,
  PLAN_ESTIMATE_GUIDANCE_PREFIX,
  clampPlanGoalTurns,
  formatPlanGoalObjective,
  goalDisplayParts,
  isSamePlanFile,
  parsePlanTurnEstimate,
  planFingerprint,
  splitPlanGoal,
  stripPlanEstimateLine,
  suggestPlanGoalTurns
} from './plan-goal'

const approved = { action: 'approved', path: '/p.md', title: 'Add dark mode', plan: '1. Do it' }

describe('splitPlanGoal', () => {
  it('turns an approved plan with startGoal into a goal and strips the field', () => {
    const out = splitPlanGoal('submit_plan', { ...approved, startGoal: { maxRuns: 80 } })
    expect(out.goal).toEqual({ objective: '# Add dark mode\n\n1. Do it', maxRuns: 80 })
    expect(out.resumeData).toEqual(approved)
  })

  it('passes resumes without startGoal through untouched', () => {
    const out = splitPlanGoal('submit_plan', approved)
    expect(out.goal).toBeNull()
    expect(out.resumeData).toBe(approved)
  })

  it('never starts a goal for a rejection, another tool, or a plan with no text', () => {
    const startGoal = { maxRuns: 10 }
    for (const [tool, data] of [
      ['submit_plan', { ...approved, action: 'rejected', startGoal }],
      ['request_access', { ...approved, startGoal }],
      ['submit_plan', { action: 'approved', title: 'T', plan: '   ', path: ' ', startGoal }],
      ['submit_plan', { ...approved, startGoal: null }]
    ] as const) {
      const out = splitPlanGoal(tool, data)
      expect(out.goal).toBeNull()
      expect(out.resumeData).not.toHaveProperty('startGoal')
    }
  })

  it('points the goal at the plan file when the plan text is unavailable', () => {
    const out = splitPlanGoal('submit_plan', {
      action: 'approved',
      path: '.mastracode/plans/dark-mode.md',
      startGoal: { maxRuns: 20 }
    })
    expect(out.goal?.maxRuns).toBe(20)
    expect(out.goal?.objective).toContain('.mastracode/plans/dark-mode.md')
  })

  it('falls back to the default limit and clamps out-of-range values', () => {
    const goalFor = (maxRuns: unknown): number | undefined =>
      splitPlanGoal('submit_plan', { ...approved, startGoal: { maxRuns } }).goal?.maxRuns
    expect(goalFor(undefined)).toBe(DEFAULT_PLAN_GOAL_TURNS)
    expect(goalFor('40')).toBe(DEFAULT_PLAN_GOAL_TURNS)
    expect(goalFor(0)).toBe(1)
    expect(goalFor(-5)).toBe(1)
    expect(goalFor(12.9)).toBe(12)
    expect(goalFor(1e9)).toBe(MAX_PLAN_GOAL_TURNS)
  })

  it('ignores non-object resumes', () => {
    expect(splitPlanGoal('submit_plan', 'yes')).toEqual({ resumeData: 'yes', goal: null })
    expect(splitPlanGoal('submit_plan', null)).toEqual({ resumeData: null, goal: null })
  })
})

describe('helpers', () => {
  it('formats the objective with and without a title', () => {
    expect(formatPlanGoalObjective('T', 'plan')).toBe('# T\n\nplan')
    expect(formatPlanGoalObjective('  ', 'plan')).toBe('plan')
    expect(formatPlanGoalObjective(undefined, 'plan')).toBe('plan')
  })

  it('clamps turn limits with a custom fallback', () => {
    expect(clampPlanGoalTurns(Number.NaN, 30)).toBe(30)
    expect(clampPlanGoalTurns(25, 30)).toBe(25)
  })
})

describe('turn estimate', () => {
  it('keeps the guidance prefix stable', () => {
    expect(PLAN_ESTIMATE_GUIDANCE.startsWith(PLAN_ESTIMATE_GUIDANCE_PREFIX)).toBe(true)
  })

  it('parses the marker in its common shapes', () => {
    expect(parsePlanTurnEstimate('ESTIMATED TURNS: 12 — six steps plus checks')).toEqual({
      turns: 12,
      reason: 'six steps plus checks'
    })
    expect(parsePlanTurnEstimate('intro\n**Estimated turns:** ~8\nmore')?.turns).toBe(8)
    expect(parsePlanTurnEstimate('- Estimated Turns = about 5 turns, small change')).toEqual({
      turns: 5,
      reason: 'small change'
    })
    expect(parsePlanTurnEstimate('> ESTIMATED TURNS: 8-12 - depends on test fixes')).toEqual({
      turns: 12,
      reason: 'depends on test fixes'
    })
  })

  it('returns null when absent or not a usable number', () => {
    expect(parsePlanTurnEstimate('## Steps\n1. Do the thing')).toBeNull()
    expect(parsePlanTurnEstimate('ESTIMATED TURNS: several')).toBeNull()
    expect(parsePlanTurnEstimate('ESTIMATED TURNS: 0')).toBeNull()
    expect(parsePlanTurnEstimate('We estimated turns out fine: 9')).toBeNull()
  })

  it('caps absurd estimates', () => {
    expect(parsePlanTurnEstimate('ESTIMATED TURNS: 9999')?.turns).toBe(MAX_PLAN_GOAL_TURNS)
  })

  it('strips only the marker line', () => {
    const plan = '# Plan\n\nESTIMATED TURNS: 6 — small\n\n1. Step one\n2. Step two'
    expect(stripPlanEstimateLine(plan)).toBe('# Plan\n\n1. Step one\n2. Step two')
    expect(stripPlanEstimateLine('no marker here')).toBe('no marker here')
  })

  it('suggests a limit that never drops below the default', () => {
    expect(suggestPlanGoalTurns(null, 50)).toBe(50)
    expect(suggestPlanGoalTurns(8, 50)).toBe(50)
    expect(suggestPlanGoalTurns(40, 50)).toBe(62)
    expect(suggestPlanGoalTurns(10, 10)).toBe(17)
    expect(suggestPlanGoalTurns(5000, 50)).toBe(MAX_PLAN_GOAL_TURNS)
    expect(suggestPlanGoalTurns(Number.NaN, 30)).toBe(30)
  })
})

describe('goalDisplayParts', () => {
  it('splits a plan objective into a clean title and a markdown body without markers', () => {
    const objective = [
      '# Add dark mode',
      '',
      'CONFIDENCE: green — well understood',
      'ESTIMATED TURNS: 6 — small',
      '',
      '## Steps',
      '1. Add the toggle'
    ].join('\n')
    expect(goalDisplayParts(objective)).toEqual({
      title: 'Add dark mode',
      body: '## Steps\n1. Add the toggle'
    })
  })

  it('keeps a one-line goal as the title with no body', () => {
    expect(goalDisplayParts('all tests pass')).toEqual({ title: 'all tests pass', body: '' })
    expect(goalDisplayParts('  **Ship** `v2`  ')).toEqual({ title: 'Ship v2', body: '' })
  })

  it('never returns an empty title', () => {
    expect(goalDisplayParts('').title).toBe('')
    expect(goalDisplayParts('#\n\nbody text').title.length).toBeGreaterThan(0)
  })
})

describe('after approval', () => {
  it('keeps the guidance prefix stable', () => {
    expect(PLAN_APPROVED_GUIDANCE.startsWith(PLAN_APPROVED_GUIDANCE_PREFIX)).toBe(true)
  })

  it('recognizes the same plan file across path forms', () => {
    expect(isSamePlanFile('.mastracode/plans/a.md', '.mastracode/plans/a.md')).toBe(true)
    expect(isSamePlanFile('/repo/.mastracode/plans/a.md', '.mastracode/plans/a.md')).toBe(true)
    expect(isSamePlanFile('a.md', '/repo/.mastracode/plans/a.md')).toBe(true)
    expect(isSamePlanFile('.mastracode/plans/a.md', '.mastracode/plans/b.md')).toBe(false)
    expect(isSamePlanFile('/x/plans/a.md', '/y/other/a.md')).toBe(false)
    expect(isSamePlanFile(undefined, 'a.md')).toBe(false)
    expect(isSamePlanFile('', '')).toBe(false)
  })
})

describe('planFingerprint', () => {
  it('ignores whitespace differences but not content changes', () => {
    const a = '# Plan\n\n1. Add b\n2. Add c\n'
    expect(planFingerprint(a)).toBe(planFingerprint('# Plan\n1. Add b\n\n\n2.   Add c'))
    expect(planFingerprint(a)).not.toBe(planFingerprint('# Plan\n\n1. Add b\n2. Add c\n3. Add d'))
    expect(planFingerprint('- [ ] step')).not.toBe(planFingerprint('- [x] step'))
  })

  it('tells the agent that plan mode always submits a plan', () => {
    expect(PLAN_APPROVED_GUIDANCE).toContain('never applies in plan mode')
  })
})
