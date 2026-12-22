import { describe, expect, it } from 'vitest'
import {
  BUILD_MODE_OVERRIDE,
  PLAN_MODE_HEADING,
  PLAN_MODE_TERMINATOR,
  countPlanModeHeadings,
  fixStaleModePrompt,
  fixStaleModeText
} from './mode-prompt-fix'

const BUILD = '\n# Build Mode\n\nYou are in BUILD mode. You have full access to all tools.\n'
const planSection = `${PLAN_MODE_HEADING} (except plan files)\n\nYou are in PLAN mode.\n\n## Your Plan Output\n\n### Overview\n...\n\n${PLAN_MODE_TERMINATOR}\n`
const system = `You are Mastra Code.\n\n# Environment\ncwd: /repo\n\n${planSection}\n# Agent Instructions\n\nUse pnpm.`

describe('fixStaleModeText', () => {
  it('replaces the plan-mode section with the build prompt and keeps everything around it', () => {
    const out = fixStaleModeText(system, BUILD)
    expect(out).not.toContain(PLAN_MODE_HEADING)
    expect(out).not.toContain(PLAN_MODE_TERMINATOR)
    expect(out).toContain('# Build Mode')
    expect(out.startsWith('You are Mastra Code.\n\n# Environment\ncwd: /repo\n\n')).toBe(true)
    expect(out.endsWith('# Agent Instructions\n\nUse pnpm.')).toBe(true)
  })

  it('falls back to an override notice when the section end or build prompt is missing', () => {
    const truncated = `Intro\n\n${PLAN_MODE_HEADING} (except plan files)\n\nYou are in PLAN mode.`
    for (const out of [fixStaleModeText(truncated, BUILD), fixStaleModeText(system, null)]) {
      expect(out).toContain(BUILD_MODE_OVERRIDE)
      expect(out.indexOf(BUILD_MODE_OVERRIDE)).toBeLessThan(out.indexOf(PLAN_MODE_HEADING))
    }
    // Applying it twice does not stack notices.
    const once = fixStaleModeText(truncated, null)
    expect(fixStaleModeText(once, null)).toBe(once)
  })

  it('leaves text without a plan-mode section alone', () => {
    expect(fixStaleModeText('You are Mastra Code.\n\n# Build Mode\n', BUILD)).toBe(
      'You are Mastra Code.\n\n# Build Mode\n'
    )
  })
})

describe('fixStaleModePrompt', () => {
  const prompt = [
    { role: 'system', content: system },
    { role: 'user', content: [{ type: 'text', text: `quote: ${PLAN_MODE_HEADING}` }] }
  ]

  it('does nothing while the session is in plan mode or the mode is unknown', () => {
    expect(fixStaleModePrompt(prompt, 'plan', BUILD)).toEqual({ prompt, changed: false })
    expect(fixStaleModePrompt(prompt, undefined, BUILD).prompt).toBe(prompt)
  })

  it('fixes system messages only, without mutating the input', () => {
    const out = fixStaleModePrompt(prompt, 'build', BUILD)
    expect(out.changed).toBe(true)
    expect(out.prompt[0].content).toContain('# Build Mode')
    expect(out.prompt[0].content).not.toContain(PLAN_MODE_HEADING)
    // The user message mentioning the heading is untouched (same reference).
    expect(out.prompt[1]).toBe(prompt[1])
    expect(prompt[0].content).toBe(system)
  })

  it('handles system content given as text parts', () => {
    const parts = [{ role: 'system', content: [{ type: 'text', text: system }] }]
    const out = fixStaleModePrompt(parts, 'fast', BUILD)
    expect(out.changed).toBe(true)
    expect((out.prompt[0].content as Array<{ text: string }>)[0].text).toContain('# Build Mode')
  })

  it('returns the same array when nothing needs fixing', () => {
    const clean = [{ role: 'system', content: 'You are Mastra Code.\n\n# Build Mode\n' }]
    expect(fixStaleModePrompt(clean, 'build', BUILD).prompt).toBe(clean)
  })
})

describe('other plan-mode leftovers', () => {
  const full = [
    'You are Mastra Code.',
    '',
    'Working directory: /repo',
    'Current mode: plan',
    'Model: x',
    '',
    '# Tool Usage Rules',
    '',
    '**view** — Read file contents',
    '- Use this to read files.',
    '',
    '**submit_plan** — Submit a completed implementation plan for user review',
    '- Call this tool when your plan is complete. You MUST call this tool.',
    '- On approval, the system automatically switches to the default mode.',
    '',
    '**Plan file access** — Your plan lives in a markdown file',
    '- Use write_file to create the plan file.',
    '',
    '**subagent** — Delegate a focused task',
    '- Only in parallel.',
    planSection
  ].join('\n')

  it('corrects the mode line and removes plan-only tool guidance, keeping other tools', () => {
    const out = fixStaleModeText(full, BUILD, 'build')
    expect(out).toContain('Current mode: build')
    expect(out).not.toContain('Current mode: plan')
    expect(out).not.toContain('Submit a completed implementation plan')
    expect(out).not.toContain('You MUST call this tool')
    expect(out).not.toContain('Plan file access')
    expect(out).toContain('The current plan is already approved')
    expect(out).toContain('**view** — Read file contents')
    expect(out).toContain('**subagent** — Delegate a focused task')
    expect(out).toContain('# Build Mode')
    // Idempotent.
    expect(fixStaleModeText(out, BUILD, 'build')).toBe(out)
  })

  it('names the actual mode and does not touch an unrelated "plan" mention', () => {
    expect(fixStaleModeText('Current mode: plan\nA plan is good.', BUILD, 'fast')).toBe(
      'Current mode: fast\nA plan is good.'
    )
  })
})

describe('repeated copies', () => {
  it('fixes every copy of the plan-mode section', () => {
    const twice = `A\n\n${planSection}\nmiddle\n\n${planSection}\nend`
    const out = fixStaleModeText(twice, BUILD, 'build')
    expect(out).not.toContain(PLAN_MODE_HEADING)
    expect(out.split('# Build Mode').length - 1).toBe(1)
    expect(out).toContain('middle')
    expect(out.endsWith('end')).toBe(true)
    expect(fixStaleModeText(out, BUILD, 'build')).toBe(out)
  })

  it('counts headings left in system and other messages', () => {
    expect(
      countPlanModeHeadings([
        { role: 'system', content: planSection },
        {
          role: 'user',
          content: [{ type: 'text', text: `${PLAN_MODE_HEADING} x ${PLAN_MODE_HEADING}` }]
        }
      ])
    ).toEqual({ system: 1, other: 2 })
  })
})
