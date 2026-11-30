import { describe, expect, it } from 'vitest'
import {
  DEFAULT_PLAN_GOAL_TURNS,
  MAX_PLAN_GOAL_TURNS,
  clampPlanGoalTurns,
  formatPlanGoalObjective,
  splitPlanGoal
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
