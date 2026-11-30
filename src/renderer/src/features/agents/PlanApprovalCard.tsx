/**
 * Card for a suspended run awaiting plan approval (or other tool input):
 * renders the plan and lets the user approve it or request changes. Approving
 * a plan makes it the chat's goal by default, with an editable turn limit, so
 * large plans keep running instead of stopping after one turn. The agent's own
 * turn estimate (ESTIMATED TURNS line in the plan) is shown and sizes the limit.
 */
import React, { useState } from 'react'
import { Check, ClipboardList, Undo2 } from 'lucide-react'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { Switch } from '../../components/ui/switch'
import { Textarea } from '../../components/ui/textarea'
import { Tip } from '../../components/ui/tooltip'
import { trpc } from '../../lib/trpc'
import { Markdown } from './Markdown'
import { ConfidenceChip } from './ConfidenceChip'
import { parseConfidenceMarker, stripConfidenceLine } from '../../../../shared/confidence'
import {
  DEFAULT_PLAN_GOAL_TURNS,
  MAX_PLAN_GOAL_TURNS,
  clampPlanGoalTurns,
  parsePlanTurnEstimate,
  stripPlanEstimateLine,
  suggestPlanGoalTurns
} from '../../../../shared/plan-goal'
import type { PendingSuspension, ToolCallPart } from '../../../../shared/ui-message'

function extractPlanText(suspension: PendingSuspension): string | null {
  const sources = [suspension.suspendPayload, suspension.args]
  for (const src of sources) {
    if (typeof src === 'string' && src.trim()) return src
    if (src && typeof src === 'object') {
      const obj = src as Record<string, unknown>
      for (const key of ['plan', 'content', 'text', 'message', 'markdown']) {
        if (typeof obj[key] === 'string' && (obj[key] as string).trim()) return obj[key] as string
      }
    }
  }
  return null
}

/**
 * Plan identity fields echoed back in submit_plan resumes (what the CLI
 * sends) so the tool result carries the plan title/path for history views.
 */
function planResumeRefs(suspension: PendingSuspension): {
  path?: string
  title?: string
  plan?: string
} {
  const refs: { path?: string; title?: string; plan?: string } = {}
  const payload = suspension.suspendPayload
  if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>
    for (const key of ['path', 'title', 'plan'] as const) {
      const value = obj[key]
      if (typeof value === 'string' && value) refs[key] = value
    }
  }
  return refs
}

export function PlanApprovalCard({
  suspension,
  onResume
}: {
  suspension: PendingSuspension
  onResume: (resumeData: unknown) => void
}): React.JSX.Element {
  const isPlan = suspension.toolName === 'submit_plan'
  const planText = extractPlanText(suspension)
  // The agent is asked to include its CONFIDENCE marker in submitted plans —
  // surface it as a chip in the card header and strip the raw line.
  const confidence = planText ? parseConfidenceMarker(planText) : null
  // Same for the agent's ESTIMATED TURNS line: shown beside the turn limit.
  const estimate = isPlan && planText ? parsePlanTurnEstimate(planText) : null
  const renderedPlan = planText ? stripPlanEstimateLine(stripConfidenceLine(planText)) : planText
  // Live setting: turning confidence ratings off hides the chip right away
  // (the marker line is still stripped above).
  const showConfidence = trpc.settings.get.useQuery({ key: 'confidenceRatings' }).data !== false
  const [feedback, setFeedback] = useState('')
  const [showReject, setShowReject] = useState(false)
  // Plan-as-goal: on by default. The turn limit starts from Settings → Models
  // (goal max turns), else the SDK default, and is editable per approval.
  const goalDefaults = trpc.mastraSettings.get.useQuery(undefined, { staleTime: 30_000 }).data
    ?.models
  const defaultTurns = clampPlanGoalTurns(goalDefaults?.goalMaxTurns, DEFAULT_PLAN_GOAL_TURNS)
  const [asGoal, setAsGoal] = useState(true)
  // null = untouched, so a late-loading settings default still shows.
  const [turnsText, setTurnsText] = useState<string | null>(null)
  // Prefilled from the default, raised when the agent's estimate (plus
  // headroom) would not fit — an estimate never lowers the limit.
  const suggestedTurns = suggestPlanGoalTurns(estimate?.turns ?? null, defaultTurns)
  const turnsValue = turnsText ?? String(suggestedTurns)
  const parsedTurns = Number(turnsValue)
  const turnsValid =
    /^\d+$/.test(turnsValue.trim()) && parsedTurns >= 1 && parsedTurns <= MAX_PLAN_GOAL_TURNS
  const judgeLabel = goalDefaults?.goalJudgeModel ?? "the chat's model"

  return (
    <div className="rounded-lg border border-blue-500/40 bg-blue-500/5 p-3 space-y-2">
      <div className="flex items-center gap-2 text-[13px] font-medium">
        <ClipboardList size={14} className="text-blue-600 dark:text-blue-400" />
        {isPlan ? 'Plan ready for review' : `${suspension.toolName} needs input`}
        {estimate && (
          <span className="text-[11px] font-normal text-muted-foreground">
            · est. ~{estimate.turns} {estimate.turns === 1 ? 'turn' : 'turns'}
          </span>
        )}
        {confidence && showConfidence && (
          <ConfidenceChip confidence={confidence} className="ml-auto" />
        )}
      </div>
      {renderedPlan ? (
        <div className="max-h-96 overflow-y-auto rounded bg-muted p-3 selectable">
          <Markdown text={renderedPlan} />
        </div>
      ) : (
        <pre className="text-[11px] font-mono bg-muted rounded p-2 overflow-auto max-h-60 whitespace-pre-wrap selectable">
          {JSON.stringify(suspension.suspendPayload, null, 2)}
        </pre>
      )}
      {showReject ? (
        <div className="space-y-2">
          <Textarea
            autoFocus
            rows={2}
            aria-label="Feedback for the agent"
            placeholder="What should change?"
            value={feedback}
            onChange={(e) => setFeedback(e.target.value)}
          />
          <div className="flex gap-2">
            <Tip content="Send this feedback — the agent revises the plan and resubmits it">
              <Button
                size="sm"
                variant="destructive"
                onClick={() => {
                  const trimmed = feedback.trim()
                  onResume({
                    action: 'rejected',
                    ...(isPlan ? planResumeRefs(suspension) : {}),
                    ...(trimmed ? { feedback: trimmed } : {})
                  })
                }}
              >
                Request changes
              </Button>
            </Tip>
            <Tip content="Go back to the approve / request changes choice">
              <Button size="sm" variant="ghost" onClick={() => setShowReject(false)}>
                Cancel
              </Button>
            </Tip>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          {isPlan && (
            <div className="flex w-full flex-wrap items-center gap-x-3 gap-y-1.5 rounded border border-border bg-background/60 px-2 py-1.5">
              <Tip content="Make this plan the chat's goal: after each turn a judge model checks progress and the agent keeps going until the plan is done or the turn limit is reached. Off: the plan runs once and stops at the normal per-run limit, so large plans need you to say continue">
                <label className="flex items-center gap-2 text-xs">
                  <Switch
                    checked={asGoal}
                    onCheckedChange={setAsGoal}
                    aria-label="Run this plan as a goal"
                  />
                  Keep working until the plan is done
                </label>
              </Tip>
              {asGoal && (
                <>
                  <Tip
                    content={`How many turns the agent may take toward this plan before it pauses and asks you (1–${MAX_PLAN_GOAL_TURNS}). The default comes from Settings → Models → goal max turns`}
                  >
                    <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      Max turns
                      <Input
                        type="number"
                        min={1}
                        max={MAX_PLAN_GOAL_TURNS}
                        step={1}
                        inputMode="numeric"
                        aria-label="Maximum turns for this plan"
                        aria-invalid={!turnsValid}
                        className="h-6 w-20 px-1.5 text-xs"
                        value={turnsValue}
                        onChange={(e) => setTurnsText(e.target.value)}
                      />
                    </label>
                  </Tip>
                  <span className="text-[11px] text-muted-foreground">Judge: {judgeLabel}</span>
                  {estimate ? (
                    <Tip
                      content={`The agent's own guess at how many turns this plan needs${estimate.reason ? ` — ${estimate.reason}` : ''}. It is an estimate, not a measurement: the limit is prefilled with headroom above it and never lowered below your default (${defaultTurns})`}
                    >
                      <span className="w-full text-[11px] text-muted-foreground">
                        Agent&apos;s estimate: about {estimate.turns}{' '}
                        {estimate.turns === 1 ? 'turn' : 'turns'}
                        {estimate.reason ? ` — ${estimate.reason}` : ''}
                        {turnsValid && parsedTurns < estimate.turns ? (
                          <span className="text-amber-600 dark:text-amber-500">
                            {' '}
                            · the limit is below the estimate, so the agent will likely pause before
                            finishing
                          </span>
                        ) : null}
                      </span>
                    </Tip>
                  ) : (
                    <span className="w-full text-[11px] text-muted-foreground">
                      The agent gave no turn estimate for this plan.
                    </span>
                  )}
                  {!turnsValid && (
                    <span className="text-[11px] text-destructive">
                      Enter a whole number from 1 to {MAX_PLAN_GOAL_TURNS}.
                    </span>
                  )}
                </>
              )}
            </div>
          )}
          <Tip
            content={
              isPlan
                ? asGoal
                  ? 'Accept this plan — the agent switches to build mode and keeps implementing it as a goal, up to the turn limit'
                  : 'Accept this plan — the agent switches to build mode and implements it in a single run'
                : 'Approve and let the agent continue'
            }
          >
            <span className="inline-flex">
              <Button
                size="sm"
                disabled={isPlan && asGoal && !turnsValid}
                onClick={() =>
                  onResume({
                    action: 'approved',
                    ...(isPlan ? planResumeRefs(suspension) : {}),
                    // Stripped by the session manager, which sets the goal first.
                    ...(isPlan && asGoal
                      ? { startGoal: { maxRuns: clampPlanGoalTurns(parsedTurns, suggestedTurns) } }
                      : {})
                  })
                }
              >
                {isPlan ? 'Approve plan & build' : 'Approve'}
              </Button>
            </span>
          </Tip>
          <Tip content="Reject the plan and tell the agent what to revise">
            <Button size="sm" variant="outline" onClick={() => setShowReject(true)}>
              Request changes…
            </Button>
          </Tip>
        </div>
      )}
    </div>
  )
}

/**
 * Read-only history view of a resolved submit_plan tool call. Kept compact —
 * the full plan lives in the plan file, not re-rendered here.
 */
export function PlanApprovalAnswered({ part }: { part: ToolCallPart }): React.JSX.Element {
  const result = (part.result ?? {}) as {
    content?: unknown
    submittedPlan?: { title?: string; path?: string }
  }
  const content = typeof result.content === 'string' ? result.content : null
  // The SDK returns `submittedPlan` for rejections too, so the verdict has to
  // come from the result text, not from that field's presence.
  const rejected = content?.startsWith('Plan was not approved') === true
  const approved =
    !rejected && (content?.startsWith('Plan approved') === true || result.submittedPlan != null)
  const title = result.submittedPlan?.title
  // Older transcripts embedded the user's feedback inside the rejection text.
  const legacyFeedback = rejected
    ? content?.match(/User feedback: ([\s\S]*?)\n\nPlease revise/)?.[1]
    : undefined

  return (
    <div className="rounded-lg border border-blue-500/40 bg-blue-500/5 p-3 space-y-1.5">
      <div className="flex items-center gap-2 text-[13px] font-medium">
        <ClipboardList size={14} className="text-blue-600 dark:text-blue-400" />
        Plan review
      </div>
      {approved ? (
        <div className="flex items-center gap-1.5 text-xs text-blue-600 dark:text-blue-400 selectable">
          <Check size={13} />
          Plan approved{title ? ` — ${title}` : ''}
        </div>
      ) : rejected ? (
        <>
          <div className="flex items-center gap-1.5 text-xs text-amber-600 dark:text-amber-500 selectable">
            <Undo2 size={13} />
            Changes requested{title ? ` — ${title}` : ''}
          </div>
          {legacyFeedback && (
            <div className="text-xs text-muted-foreground selectable whitespace-pre-wrap">
              {legacyFeedback}
            </div>
          )}
        </>
      ) : content ? (
        <div className="text-xs text-muted-foreground selectable whitespace-pre-wrap">
          {content}
        </div>
      ) : (
        <div className="text-xs text-muted-foreground italic">No answer recorded</div>
      )}
    </div>
  )
}
