/**
 * Active-goal strip (/goal), rendered between the chat header and the
 * transcript like the task checklist: a "Goal" header row with status and
 * run progress that collapses the objective, judge and latest evaluation
 * behind a chevron. Pause/resume and clear stay reachable when collapsed.
 */
import React, { useEffect, useState } from 'react'
import { ChevronDown, ChevronRight, Pause, Play, Target, X } from 'lucide-react'
import { trpc } from '../../lib/trpc'
import { cn } from '../../lib/utils'
import { Tip } from '../../components/ui/tooltip'
import { goalDisplayParts } from '../../../../shared/plan-goal'
import type { GoalEvaluationInfo } from '../../../../shared/ui-message'
import { Markdown } from './Markdown'

const STATUS_STYLES: Record<string, string> = {
  active: 'text-blue-600 dark:text-blue-400',
  paused: 'text-amber-600 dark:text-amber-500',
  done: 'text-green-600 dark:text-green-500'
}

export function GoalBanner({
  subchatId,
  live,
  running
}: {
  subchatId: string
  /** Latest goal_evaluation from the event stream, if any. */
  live: GoalEvaluationInfo | null
  /** Whether a run is currently in progress (drives the idle hint). */
  running: boolean
}): React.JSX.Element | null {
  const utils = trpc.useUtils()
  const goal = trpc.agent.goalGet.useQuery({ subchatId })
  const goalClear = trpc.agent.goalClear.useMutation({
    onSuccess: () => utils.agent.goalGet.invalidate({ subchatId })
  })
  const goalUpdate = trpc.agent.goalUpdate.useMutation({
    onSuccess: () => utils.agent.goalGet.invalidate({ subchatId })
  })

  // Each judge evaluation updates runsUsed/status server-side; refresh.
  useEffect(() => {
    if (live) void utils.agent.goalGet.invalidate({ subchatId })
  }, [live, subchatId, utils])

  // The full goal text (often a whole plan) stays behind a toggle so the strip
  // never crowds the transcript.
  const [expanded, setExpanded] = useState(false)
  // Whole strip collapsed to its header row (same control as the task checklist).
  const [collapsed, setCollapsed] = useState(false)
  useEffect(() => {
    setExpanded(false)
  }, [subchatId])

  const g = goal.data
  if (!g) return null

  // A plan-as-goal objective is a whole markdown document: show its title on
  // one line and render the rest as markdown on demand, never as raw text.
  const { title, body } = goalDisplayParts(g.objective)
  const details = [
    g.judgeModelId ? `judge ${g.judgeModelId}` : '',
    g.pausedReason ? `paused: ${g.pausedReason}` : '',
    live?.reason ? `last eval: ${live.passed ? 'passed' : 'not yet'} — ${live.reason}` : '',
    g.status === 'active' && !running ? 'waiting for your next message' : ''
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <div className="border-b border-border bg-accent/30">
      <div className="flex items-center gap-2 px-4 py-1.5">
        <Tip content={collapsed ? 'Show the goal details' : 'Hide the goal details'}>
          <button
            onClick={() => setCollapsed((c) => !c)}
            aria-expanded={!collapsed}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[11px] text-muted-foreground hover:text-foreground cursor-pointer"
          >
            {collapsed ? (
              <ChevronRight size={11} className="shrink-0" />
            ) : (
              <ChevronDown size={11} className="shrink-0" />
            )}
            <Target size={11} className="shrink-0" />
            <span className="font-medium">Goal</span>
            <span className={cn('font-medium', STATUS_STYLES[g.status])}>{g.status}</span>
            <span className="shrink-0">
              run {g.runsUsed}
              {g.maxRuns ? `/${g.maxRuns}` : ''}
            </span>
            {collapsed && <span className="truncate">· {title}</span>}
          </button>
        </Tip>
        {g.status !== 'done' && (
          <Tip
            content={
              g.status === 'paused'
                ? 'Resume this goal — the agent picks the work back up right away'
                : 'Pause this goal — the judge stops evaluating until you resume'
            }
          >
            <span className="inline-flex">
              <button
                disabled={goalUpdate.isPending}
                aria-label={g.status === 'paused' ? 'Resume goal' : 'Pause goal'}
                onClick={() =>
                  goalUpdate.mutate({
                    subchatId,
                    status: g.status === 'paused' ? 'active' : 'paused'
                  })
                }
                className="shrink-0 text-muted-foreground hover:text-foreground cursor-pointer"
              >
                {g.status === 'paused' ? <Play size={12} /> : <Pause size={12} />}
              </button>
            </span>
          </Tip>
        )}
        <Tip content="Clear this goal — the judge stops evaluating runs against it">
          <span className="inline-flex">
            <button
              disabled={goalClear.isPending}
              aria-label="Clear goal"
              onClick={() => goalClear.mutate({ subchatId })}
              className="shrink-0 text-muted-foreground hover:text-foreground cursor-pointer"
            >
              <X size={12} />
            </button>
          </span>
        </Tip>
      </div>
      {!collapsed && (
        <div className="min-w-0 space-y-0.5 px-4 pb-1.5 pl-9">
          <div className="text-[11px] font-medium selectable break-words">{title}</div>
          {details && (
            <div
              className={cn(
                'text-[10px] text-muted-foreground selectable break-words',
                !expanded && 'line-clamp-2'
              )}
            >
              {details}
            </div>
          )}
          {expanded && body && (
            <div className="max-h-48 overflow-y-auto rounded border border-border bg-background/60 px-2 py-1 selectable">
              <Markdown text={body} />
            </div>
          )}
          {(body || details.length > 160) && (
            <Tip
              content={
                expanded
                  ? 'Hide the full goal text'
                  : body
                    ? 'Show the full goal — the approved plan the agent is working toward'
                    : 'Show the full details'
              }
            >
              <button
                onClick={() => setExpanded((v) => !v)}
                aria-expanded={expanded}
                className="text-[10px] text-muted-foreground hover:text-foreground cursor-pointer"
              >
                {expanded ? 'Show less' : body ? 'Show full goal' : 'Show more'}
              </button>
            </Tip>
          )}
        </div>
      )}
      {(goalUpdate.error ?? goalClear.error) && (
        <div className="px-4 pb-1.5 text-xs text-destructive selectable">
          {(goalUpdate.error ?? goalClear.error)?.message}
        </div>
      )}
    </div>
  )
}
