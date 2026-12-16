/**
 * One chat pane: header controls and ⋯ menu, slash-command handling, the
 * transcript, pending approvals/questions, queued prompts, and the composer.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import {
  BookOpenCheck,
  Brain,
  CalendarClock,
  Download,
  FastForward,
  FolderOpen,
  GitPullRequest,
  KeyRound,
  ListChecks,
  MoreHorizontal,
  NotebookText,
  PanelRight,
  PieChart,
  ScanSearch,
  Server,
  ShieldCheck
} from 'lucide-react'
import { trpc } from '../../lib/trpc'
import {
  chatSearchAtom,
  compareAtom,
  composerAttachAtom,
  composerInsertAtom,
  debugEventsAtom,
  detailsOpenAtom,
  helpOpenAtom,
  inboxOpenAtom,
  mainTabAtom,
  messageJumpAtom,
  onboardingForceOpenAtom,
  projectSettingsOpenAtom,
  projectSettingsTabAtom,
  selectedChatIdAtom,
  selectedSubchatIdAtom,
  settingsOpenAtom,
  settingsTabAtom,
  shortcutOverridesAtom,
  threadsOpenAtom,
  type ProjectSettingsTab,
  type SettingsTab
} from '../../lib/atoms'
import { eventToCombo, resolveCombo } from '../../lib/shortcut-registry'
import { Badge } from '../../components/ui/badge'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '../../components/ui/select'
import { Switch } from '../../components/ui/switch'
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover'
import { Tip } from '../../components/ui/tooltip'
import { useConfirm } from '../../components/ConfirmDialog'
import { useAgentStream } from './use-agent-stream'
import { MessageList, INTERACTIVE_TOOLS } from './MessageList'
import { ChatSearchBar } from './ChatSearchBar'
import { ApprovalCard } from './ApprovalCard'
import { AskUserCard } from './AskUserCard'
import { PlanApprovalCard } from './PlanApprovalCard'
import { SandboxAccessCard } from './SandboxAccessCard'
import { PromptInput } from './PromptInput'
import { QueuedPrompts } from './QueuedPrompts'
import { HelpDialog } from './HelpDialog'
import { CostPopover } from './CostPopover'
import { ContextPopover } from './ContextPopover'
import { McpQuickPopover } from './McpQuickPopover'
import { GithubPrPopover } from './GithubPrPopover'
import { CheckpointsPopover } from './CheckpointsPopover'
import { OpenLocallyMenu } from './OpenLocallyMenu'
import { ThreadsPopover } from './ThreadsPopover'
import { PermissionsDialog } from './PermissionsDialog'
import { SandboxDialog } from './SandboxDialog'
import { PruneStorageDialog } from '../settings/PruneStorageDialog'
import { KnowledgeDialog } from './KnowledgeDialog'
import { InsightsDialog } from './InsightsDialog'
import { SchedulesDialog } from '../schedules/SchedulesDialog'
import { WorkflowsDialog } from '../workflows/WorkflowsDialog'
import { buildDraftWorkflowPrompt } from '../workflows/input-schema'
import { DetailsPanel } from './details/DetailsPanel'
import { GoalBanner } from './GoalBanner'
import { CompareKeepBar } from './CompareKeepBar'
import { SideQuestionPanel } from './SideQuestionPanel'
import { TaskChecklist } from './TaskChecklist'
import { GoalPanel } from './GoalPanel'
import { OmStatusPopover } from './OmStatusPopover'
import { ModeSelector } from './ModeSelector'
import { ModelSelect } from '../../components/ModelSelect'
import { ReviewPopover } from './ReviewPopover'
import { ReviewFollowupBar } from './ReviewFollowupBar'
import { paletteDispatchAtom, useSlashCommands, type SlashCommandEntry } from './slash-commands'
import { buildReportIssuePrompt } from './report-issue-prompt'
import { buildAttachmentPrompt, classifyAttachment, type ComposerAttachment } from './attachments'
import { downloadChatMarkdown } from './export-chat'
import {
  buildLocalReviewPrompt,
  buildPlanFromReviewPrompt,
  buildPrCommentsPrompt,
  buildPrListPrompt,
  buildPrReviewPrompt,
  buildReviewMarker,
  buildShareReviewPrompt,
  findCompletedReview,
  parseReviewArgs
} from './review-prompts'
import { buildAskMarker, buildAskPrompt } from '@shared/ask-prompts'
import { MODES, type Mode } from '../../../../shared/ui-message'

const THINKING = ['off', 'low', 'medium', 'high', 'xhigh', 'max'] as const

export function ChatView({
  subchatId,
  projectRoot,
  projectId = null,
  baseBranch,
  primary = true,
  onForkSubchat
}: {
  subchatId: string
  projectRoot: string | null
  /** Project id (feeds the composer's knowledge-note ! macros). */
  projectId?: string | null
  /** The chat worktree's base branch, if known (feeds the review picker). */
  baseBranch: string | null
  /**
   * False for the right-hand split panes: global-overlay UI (threads popover,
   * help dialog — driven by app-wide atoms and Cmd+P) stays with the primary
   * pane so split panes never hijack those shortcuts.
   */
  primary?: boolean
  /** Non-primary panes: switch this pane's selection to a forked subchat. */
  onForkSubchat?: (subchatId: string) => void
}): React.JSX.Element {
  const state = useAgentStream(subchatId)
  const debug = useAtomValue(debugEventsAtom)
  const utils = trpc.useUtils()

  const send = trpc.agent.send.useMutation()
  // "Send now": deliver a prompt onto the active run. When the main process
  // could not (run just ended, a gate appeared), say what happened instead.
  const sendNow = trpc.agent.sendNow.useMutation({
    onSuccess: (res) => {
      if (res.delivered) return
      const why =
        res.reason === 'approval'
          ? 'a tool approval is pending'
          : res.reason === 'suspension'
            ? 'the agent is waiting for your answer'
            : res.reason === 'aborting'
              ? 'the run is being stopped'
              : 'no run is active anymore'
      setRollbackNotice({
        text: res.queued
          ? `Not delivered mid-run (${why}) — the message was sent the normal way instead.`
          : `Not delivered mid-run (${why}) — the message is still queued.`,
        warn: true
      })
    }
  })
  const dismissQueued = trpc.agent.dismissQueued.useMutation()
  const reorderQueued = trpc.agent.reorderQueued.useMutation()
  const updateQueued = trpc.agent.updateQueued.useMutation()
  const approve = trpc.agent.approve.useMutation()
  const respondSuspension = trpc.agent.respondSuspension.useMutation()
  const abort = trpc.agent.abort.useMutation()
  const setMode = trpc.agent.setMode.useMutation()
  const setModel = trpc.agent.setModel.useMutation()
  const setThinking = trpc.agent.setThinking.useMutation()
  const setYolo = trpc.agent.setYolo.useMutation()
  // Per-subchat self-verification override (⋯ More menu three-state control).
  const verifyWork = trpc.agent.verifyWork.useQuery({ subchatId })
  const setVerifyWork = trpc.agent.setVerifyWork.useMutation({
    onSuccess: () => utils.agent.verifyWork.invalidate({ subchatId })
  })
  // Per-subchat tasks auto-continue override (⋯ More menu three-state control).
  const autoContinue = trpc.agent.autoContinue.useQuery({ subchatId })
  const setAutoContinue = trpc.agent.setAutoContinue.useMutation({
    onSuccess: () => utils.agent.autoContinue.invalidate({ subchatId })
  })
  const selectedChatId = useAtomValue(selectedChatIdAtom)
  // Repo wiki: /wiki generate kicks off a run in the project's dedicated
  // behind-the-scenes wiki chat (no chat selection required).
  const wikiGenerate = trpc.wiki.generate.useMutation({
    onSuccess: () => void utils.wiki.status.invalidate()
  })
  // Repo host (GitHub/GitLab) for provider-aware review prompts and follow-up copy.
  const forge = trpc.git.forgeInfo.useQuery(
    { cwd: projectRoot ?? '' },
    { enabled: !!projectRoot, staleTime: 60_000 }
  )
  const provider = forge.data?.provider ?? null
  // Optimistic mode switching: show the requested mode immediately (pulsing)
  // until the session-meta round-trip confirms it or the mutation fails.
  const [pendingMode, setPendingMode] = useState<Mode | null>(null)
  // Post-rollback feedback: success confirmation or a partial-restore warning.
  const [rollbackNotice, setRollbackNotice] = useState<{ text: string; warn: boolean } | null>(null)
  // Rolled-back message text, handed to the prompt input for edit + resend.
  const [prefill, setPrefill] = useState<string | null>(null)
  // One-shot composer insert (e.g. "@path " from the Files tree) — primary pane only.
  const [composerInsert, setComposerInsert] = useAtom(composerInsertAtom)
  // One-shot composer attachment (quoted transcript selection) — primary pane only.
  const [composerAttach, setComposerAttach] = useAtom(composerAttachAtom)
  // × on the red agent-error banner: hide errors up to this timestamp; a
  // newer error (larger ts) brings the banner back.
  const [dismissedErrorTs, setDismissedErrorTs] = useState(0)
  // Follow-up bar dismissal, keyed by the review marker's message id.
  const [dismissedReviewId, setDismissedReviewId] = useState<string | null>(null)
  const pendingRollbackText = useRef<string | null>(null)
  const rollback = trpc.chats.rollbackToMessage.useMutation({
    onSuccess: (res) => {
      utils.invalidate()
      setPrefill(pendingRollbackText.current)
      pendingRollbackText.current = null
      setRollbackNotice(
        res.warning
          ? { text: res.warning, warn: true }
          : {
              text: 'Rolled back — files and chat restored to just before that message. Your message is back in the input; edit it and resend.',
              warn: false
            }
      )
    }
  })
  // Filled in below once the action mutations exist; used by the reset effect.
  const actionMutationsRef = useRef<Array<[string, { reset: () => void }]>>([])
  useEffect(() => {
    setRollbackNotice(null)
    setPrefill(null)
    setPendingMode(null)
    setDismissedErrorTs(0)
    setDismissedReviewId(null)
    // Stale action errors must not follow the pane to another subchat.
    for (const [, m] of actionMutationsRef.current) m.reset()
  }, [subchatId])
  const confirmDialog = useConfirm()

  // Fork-from-message: the mutation clones the Mastra thread into a new
  // subchat of the same chat; switch this pane's selection to the fork.
  const setSelectedSubchatId = useSetAtom(selectedSubchatIdAtom)
  const fork = trpc.chats.fork.useMutation({
    onSuccess: async (res) => {
      // Refetch before switching panes: the split pane resets selections it
      // can't find in chat.data, so the fork must be in the lists first.
      await utils.invalidate()
      if (primary) setSelectedSubchatId(res.subchatId)
      else onForkSubchat?.(res.subchatId)
    }
  })

  // Stable callbacks for the memoized MessageList items: mutation objects
  // change identity every render but `.mutate` is referentially stable, and
  // the messages ref avoids depending on the streaming array.
  const messagesRef = useRef(state.messages)
  messagesRef.current = state.messages
  const { mutate: rollbackMutate } = rollback
  const { mutate: respondSuspensionMutate } = respondSuspension
  const handleRollback = useCallback(
    (messageId: string) => {
      void confirmDialog({
        title: 'Roll back to before this message?',
        description:
          'Files and chat are restored to the snapshot taken just before this message was sent. This message and everything after it are removed, and its text is placed back in the input so you can edit and resend it.',
        confirmLabel: 'Roll back'
      }).then((ok) => {
        if (!ok) return
        const msg = messagesRef.current.find((m) => m.id === messageId)
        // Marker sends (reviews) carry a label, not the user's words — don't
        // prefill the composer with it.
        pendingRollbackText.current =
          msg && !msg.parts.some((p) => p.type === 'text' && p.marker)
            ? msg.parts.map((p) => (p.type === 'text' ? p.text : '')).join('')
            : null
        rollbackMutate({ subchatId, messageId })
      })
    },
    [subchatId, confirmDialog, rollbackMutate]
  )
  const { mutate: forkMutate } = fork
  // Non-destructive (the source chat is untouched), so no confirm dialog.
  const handleFork = useCallback(
    (messageId: string) => forkMutate({ subchatId, messageId }),
    [subchatId, forkMutate]
  )
  const handleRespondSuspension = useCallback(
    (toolCallId: string, resumeData: unknown, toolName: string) =>
      respondSuspensionMutate({ subchatId, toolCallId, resumeData, toolName }),
    [subchatId, respondSuspensionMutate]
  )
  const models = trpc.agent.listModels.useQuery({ subchatId }, { staleTime: 60_000 })
  const runCommand = trpc.agent.runCommand.useMutation()
  const runSkill = trpc.agent.runSkill.useMutation()
  const skills = trpc.agent.listSkills.useQuery({ subchatId }, { staleTime: 30_000 })
  const invalidateThreads = (): void => {
    utils.agent.listThreads.invalidate({ subchatId })
  }
  const newThread = trpc.agent.newThread.useMutation({ onSuccess: invalidateThreads })
  const renameThread = trpc.agent.renameThread.useMutation({ onSuccess: invalidateThreads })
  const cloneThread = trpc.agent.cloneThread.useMutation({ onSuccess: invalidateThreads })
  const invalidateGoal = (): void => {
    utils.agent.goalGet.invalidate({ subchatId })
  }
  // Ungated: drives the composer's Goal button chip (shares the cache key
  // with GoalBanner and the inline GoalPanel).
  const goalQuery = trpc.agent.goalGet.useQuery({ subchatId })
  // A run starting or ending can change the goal out from under the cached
  // query: the judge marks it done, and the next prompt clears a finished
  // goal. Refetch so the goal strip and the composer chip follow.
  const goalRefetch = goalQuery.refetch
  const runActive = state.running
  useEffect(() => {
    void goalRefetch()
  }, [runActive, goalRefetch])
  const goalSet = trpc.agent.goalSet.useMutation({ onSuccess: invalidateGoal })
  const goalClear = trpc.agent.goalClear.useMutation({ onSuccess: invalidateGoal })
  const goalUpdate = trpc.agent.goalUpdate.useMutation({ onSuccess: invalidateGoal })

  const commands = useSlashCommands(subchatId)
  const setMainTab = useSetAtom(mainTabAtom)
  const setSettingsOpen = useSetAtom(settingsOpenAtom)
  const setSettingsTab = useSetAtom(settingsTabAtom)
  const setHelpOpen = useSetAtom(helpOpenAtom)
  const setProjectSettingsOpen = useSetAtom(projectSettingsOpenAtom)
  const setProjectSettingsTab = useSetAtom(projectSettingsTabAtom)
  const setForceOnboarding = useSetAtom(onboardingForceOpenAtom)
  const updatesCheck = trpc.updates.check.useMutation()
  const [costOpen, setCostOpen] = useState(false)
  const [contextOpen, setContextOpen] = useState(false)
  const [mcpQuickOpen, setMcpQuickOpen] = useState(false)
  const [githubPrOpen, setGithubPrOpen] = useState(false)
  const [checkpointsOpen, setCheckpointsOpen] = useState(false)
  const [threadsOpen, setThreadsOpen] = useAtom(threadsOpenAtom)
  const [permissionsOpen, setPermissionsOpen] = useState(false)
  const [knowledgeOpen, setKnowledgeOpen] = useState(false)
  const [schedulesOpen, setSchedulesOpen] = useState(false)
  const [insightsOpen, setInsightsOpen] = useState(false)
  const [workflowsOpen, setWorkflowsOpen] = useState(false)
  const [sandboxOpen, setSandboxOpen] = useState(false)
  // On failure the switch reverts (fail-visible meta) — open the dialog so the error is seen.
  const setSandbox = trpc.agent.setSandbox.useMutation({ onError: () => setSandboxOpen(true) })
  const [omOpen, setOmOpen] = useState(false)
  const [goalOpen, setGoalOpen] = useState(false)
  const [reviewOpen, setReviewOpen] = useState(false)
  const [pruneOpen, setPruneOpen] = useState(false)
  // "⋯" overflow menu for occasional header tools; the moved popovers anchor
  // to its button so slash commands (/om, /context, /github…) still open them.
  const [moreOpen, setMoreOpen] = useState(false)
  const [openLocallyOpen, setOpenLocallyOpen] = useState(false)
  const moreBtnRef = useRef<HTMLButtonElement>(null)
  const moreSuppressCloseFocus = useRef(false)
  // Open a tool popover from the ⋯ menu. The closing menu must NOT restore
  // focus to the ⋯ button: Radix does that on a 0-timeout — after the tool
  // popover's dismissable layer mounts — and the resulting focusin counts as
  // focus-outside for the (triggerless, anchored) popover, instantly closing
  // it again. Suppressing the restore keeps Esc/outside-click focus behavior.
  const openFromMore = (openTool: () => void): void => {
    moreSuppressCloseFocus.current = true
    setMoreOpen(false)
    openTool()
  }
  // Same query key as OpenLocallyMenu — shared cache, no extra fetch.
  const externalApps = trpc.external.detectApps.useQuery(undefined, { staleTime: Infinity })
  const canOpenLocally = !!projectRoot && (externalApps.data?.length ?? 0) > 0
  // Details side panel (primary pane only — the split pane stays compact).
  const [detailsOpen, setDetailsOpen] = useAtom(detailsOpenAtom)

  // In-chat search (Cmd+F, rebindable). Window-level listener, gated on the
  // primary pane and on the transcript actually being visible (tabs stay
  // mounted hidden), so terminal search and the split pane stay independent.
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchSeq, setSearchSeq] = useState(0)
  const transcriptRef = useRef<HTMLDivElement | null>(null)
  const shortcutOverrides = useAtomValue(shortcutOverridesAtom)
  useEffect(() => {
    if (!primary) return
    const findCombo = resolveCombo('find', shortcutOverrides)
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || eventToCombo(e) !== findCombo) return
      if (!transcriptRef.current || transcriptRef.current.offsetParent === null) return
      e.preventDefault()
      setSearchOpen(true)
      setSearchSeq((s) => s + 1)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [primary, shortcutOverrides])
  useEffect(() => setSearchOpen(false), [subchatId])

  // Cross-chat search jump: a chosen result selects this chat, then asks the
  // primary pane to open the find bar on the matched message. Declared after
  // the reset effect above so a jump that arrives with the subchat switch
  // still wins.
  const [messageJump, setMessageJump] = useAtom(messageJumpAtom)
  const [searchJump, setSearchJump] = useState<{
    term: string
    messageId: string
    seq: number
  } | null>(null)
  useEffect(() => {
    if (!primary || !messageJump || messageJump.subchatId !== subchatId) return
    setSearchJump((prev) => ({
      term: messageJump.term,
      messageId: messageJump.messageId,
      seq: (prev?.seq ?? 0) + 1
    }))
    setSearchOpen(true)
    setMessageJump(null)
  }, [primary, messageJump, subchatId, setMessageJump])
  const setChatSearch = useSetAtom(chatSearchAtom)
  const setInboxOpen = useSetAtom(inboxOpenAtom)
  const setCompare = useSetAtom(compareAtom)
  // Side-question panel (/btw): per pane, closed again when the pane switches
  // conversations. `sideAsk` hands a question typed after /btw to the panel.
  const [sideOpen, setSideOpen] = useState(false)
  const [sideAsk, setSideAsk] = useState<{ text: string; seq: number } | null>(null)
  const sideSeq = useRef(0)
  useEffect(() => {
    setSideOpen(false)
    setSideAsk(null)
  }, [subchatId])

  const meta = state.meta
  const busy = send.isPending

  // "Send now" is never offered while a tool approval or question is pending:
  // a user message arriving mid-run would decline the parked tool call.
  const sendNowBlocked = !state.running
    ? 'Send now is available while the agent is running'
    : state.approvals.length > 0
      ? 'Answer the pending tool approval first — sending now would decline it'
      : state.suspensions.length > 0
        ? 'Answer the agent’s pending question first'
        : null

  /**
   * Composer text + attachments → send payload. Text-like attachments are
   * inlined into the prompt (providers only accept images/PDFs as native file
   * parts); displayText keeps the transcript bubble clean.
   */
  const buildSendPayload = (
    content: string,
    files?: ComposerAttachment[]
  ): {
    content: string
    displayText?: string
    files?: ComposerAttachment[]
    /** Inlined text attachments, passed along so main can also save them to disk. */
    textFiles?: ComposerAttachment[]
  } => {
    const texts = files?.filter((f) => classifyAttachment(f.mediaType, f.filename) === 'text') ?? []
    if (texts.length === 0) return { content, files }
    const native = files?.filter((f) => classifyAttachment(f.mediaType, f.filename) !== 'text')
    const built = buildAttachmentPrompt(content, texts)
    return {
      content: built.content,
      displayText: built.displayText,
      files: native?.length ? native : undefined,
      textFiles: texts
    }
  }

  /** Send an expanded prompt with a compact transcript marker instead of a user bubble. */
  const sendMarked = (content: string, marker: string): void => {
    send.mutate({ subchatId, content, displayText: marker, displayKind: 'marker' })
  }

  // The just-finished review (if the last exchange was one) drives the
  // follow-up bar; hidden while running so it never overlaps a live run.
  const completedReview = useMemo(
    () => (state.running ? null : findCompletedReview(state.messages)),
    [state.running, state.messages]
  )

  const currentMode: Mode = (MODES as readonly string[]).includes(meta.mode ?? '')
    ? (meta.mode as Mode)
    : 'build'
  function changeMode(modeId: Mode): void {
    if (modeId === currentMode) return
    setPendingMode(modeId)
    setMode.mutate({ subchatId, modeId })
  }
  useEffect(() => {
    if (pendingMode && meta.mode === pendingMode) setPendingMode(null)
  }, [meta.mode, pendingMode])
  useEffect(() => {
    if (setMode.isError) setPendingMode(null)
  }, [setMode.isError])

  // tRPC-level failures (host not booting, IPC errors, …) never reach the
  // event stream, so surface them inline; × resets the mutation to dismiss.
  const actionMutations: Array<[string, { error: { message: string } | null; reset: () => void }]> =
    [
      ['send', send],
      ['send now', sendNow],
      ['dismiss', dismissQueued],
      ['reorder', reorderQueued],
      ['edit queued', updateQueued],
      ['approval', approve],
      ['response', respondSuspension],
      ['abort', abort],
      ['mode', setMode],
      ['model', setModel],
      ['thinking', setThinking],
      ['auto-approve', setYolo],
      ['verify work', setVerifyWork],
      ['wiki', wikiGenerate],
      ['rollback', rollback],
      ['fork', fork],
      ['command', runCommand],
      ['skill', runSkill],
      ['new thread', newThread],
      ['rename', renameThread],
      ['clone', cloneThread],
      ['set goal', goalSet],
      ['clear goal', goalClear],
      ['update goal', goalUpdate],
      ['update check', updatesCheck]
    ]
  actionMutationsRef.current = actionMutations
  const failedActions = actionMutations.filter(([, m]) => m.error)

  // Newest agent error from the event stream, unless the user dismissed it.
  const visibleErrors = state.infos
    .filter((i) => i.level === 'error' && i.ts > dismissedErrorTs)
    .slice(-1)

  // Safety net: an interactive suspension normally renders inline on its
  // tool-call part, but if that part is missing from the transcript the
  // pending request would be invisible and unanswerable (it still blocks the
  // prompt queue) — render such orphans in the gates strip instead.
  const orphanedSuspensionIds = useMemo(() => {
    const interactive = state.suspensions.filter((s) => INTERACTIVE_TOOLS.has(s.toolName))
    if (interactive.length === 0) return new Set<string>()
    const present = new Set<string>()
    for (const m of state.messages) {
      for (const p of m.parts) if (p.type === 'tool-call') present.add(p.toolCallId)
    }
    return new Set(interactive.filter((s) => !present.has(s.toolCallId)).map((s) => s.toolCallId))
  }, [state.suspensions, state.messages])

  // Cmd+K palette bridge: expose this pane's slash dispatcher + composer
  // prefill to the global command palette. Only the primary pane registers,
  // and a ref keeps the latest closures without re-registering every render.
  const setPaletteDispatch = useSetAtom(paletteDispatchAtom)
  const slashRef = useRef<(entry: SlashCommandEntry, args: string) => string | void>(
    () => undefined
  )
  useEffect(() => {
    slashRef.current = handleSlashCommand
  })
  useEffect(() => {
    if (!primary) return
    setPaletteDispatch({
      run: (entry, args) => {
        slashRef.current(entry, args)
      },
      prefill: setPrefill
    })
    return () => setPaletteDispatch(null)
  }, [primary, setPaletteDispatch])

  function openSettings(tab: SettingsTab): void {
    setSettingsTab(tab)
    setSettingsOpen(true)
  }

  function openProjectSettings(tab: ProjectSettingsTab): void {
    setProjectSettingsTab(tab)
    setProjectSettingsOpen(true)
  }

  function handleSlashCommand(entry: SlashCommandEntry, args: string): string | void {
    if (entry.kind === 'custom') {
      runCommand.mutate({ subchatId, name: entry.name, args })
      return
    }
    switch (entry.name) {
      case 'plan':
      case 'build':
      case 'fast':
        changeMode(entry.name as Mode)
        return
      case 'mode':
        if (!(MODES as readonly string[]).includes(args)) {
          return `Usage: /mode <${MODES.join('|')}>`
        }
        changeMode(args as Mode)
        return
      case 'model':
      case 'models':
      case 'packs': {
        if (!args) return 'Pick a model from the header dropdown, or use /model <model-id>.'
        const match = (models.data ?? []).find((m) => m.id === args)
        if (!match) return `Unknown model: ${args}. See the header dropdown for available ids.`
        if (!match.hasApiKey) return `No API key for ${args} — add one under /api-keys.`
        setModel.mutate({ subchatId, modelId: args })
        return
      }
      case 'think':
        if (!(THINKING as readonly string[]).includes(args)) {
          return `Usage: /think <${THINKING.join('|')}>`
        }
        setThinking.mutate({ subchatId, level: args })
        return
      case 'yolo':
        setYolo.mutate({ subchatId, yolo: !(meta.yolo ?? false) })
        return
      case 'new':
        newThread.mutate({ subchatId })
        return
      case 'threads':
      case 'thread':
      case 'resume':
        if (!primary) return 'Thread switching is available in the primary chat pane.'
        setThreadsOpen(true)
        return
      case 'name':
      case 'rename':
        if (!args.trim()) return `Usage: /${entry.name} <new thread title>`
        renameThread.mutate({ subchatId, title: args.trim() })
        return
      case 'clone':
        cloneThread.mutate({ subchatId })
        return
      case 'cost':
        setCostOpen(true)
        return
      case 'context':
      case 'ctx':
        setContextOpen(true)
        return
      case 'diff':
        setMainTab('changes')
        return
      case 'review': {
        const parsed = parseReviewArgs(args)
        if (parsed.kind === 'invalid') return 'Usage: /review [<pr-number>|changes] [focus]'
        if (parsed.kind === 'pr') {
          sendMarked(
            buildPrReviewPrompt(parsed.prNumber, provider ?? 'github', parsed.focus),
            buildReviewMarker({ kind: 'pr', prNumber: parsed.prNumber }, provider ?? 'github')
          )
        } else if (parsed.kind === 'changes') {
          sendMarked(
            buildLocalReviewPrompt({ baseBranch: baseBranch ?? undefined, focus: parsed.focus }),
            buildReviewMarker({ kind: 'local' })
          )
        } else {
          // Deliberately not a parseable review marker — listing PRs is not a
          // review, so it must not trigger the follow-up bar.
          sendMarked(buildPrListPrompt(provider ?? 'github'), 'Review: list open PRs')
        }
        return
      }
      case 'ask': {
        const question = args.trim()
        if (!question) return 'Usage: /ask <question>'
        sendMarked(buildAskPrompt(question), buildAskMarker(question))
        return
      }
      case 'wiki': {
        const sub = args.trim()
        if (sub === 'generate') {
          if (!projectId) return 'Open a project first — the wiki is generated per project.'
          wikiGenerate.mutate({ projectId })
          setMainTab('wiki')
          return
        }
        if (sub) return 'Usage: /wiki [generate]'
        setMainTab('wiki')
        return
      }
      case 'inbox':
        setInboxOpen(true)
        return
      case 'btw': {
        const question = args.trim()
        if (question) setSideAsk({ text: question, seq: ++sideSeq.current })
        setSideOpen(true)
        return
      }
      case 'compare':
        if (!projectId) return 'Open a project first — compared chats are created in it.'
        setCompare({ open: true, prompt: args.trim() })
        return
      case 'search':
        setChatSearch({ open: true, query: args.trim() })
        return
      case 'theme':
      case 'settings':
        openSettings('appearance')
        return
      case 'mcp':
        openSettings('mcp')
        return
      case 'api-keys':
        openSettings('keys')
        return
      case 'login':
      case 'logout':
      case 'connect':
        // OAuth logins and API keys live on the Providers tab.
        openSettings('providers')
        return
      case 'custom-providers':
        openSettings('providers')
        return
      case 'permissions':
        setPermissionsOpen(true)
        return
      case 'hooks':
        openProjectSettings('hooks')
        return
      case 'commands':
        openProjectSettings('commands')
        return
      case 'resource':
        openProjectSettings('resource')
        return
      case 'skills':
      case 'plugins':
        openProjectSettings('plugins')
        return
      case 'workflows':
        setWorkflowsOpen(true)
        return
      case 'skill': {
        const trimmed = args.trim()
        const name = trimmed.split(/\s+/)[0] ?? ''
        const rest = trimmed.slice(name.length).trim()
        const available = skills.data ?? []
        if (!name) {
          if (available.length === 0) return 'No user-invocable skills found in this worktree.'
          return `Usage: /skill <name> [args]. Available: ${available.map((s) => s.name).join(', ')}`
        }
        if (available.length > 0 && !available.some((s) => s.name === name)) {
          return `Unknown skill: ${name}. Available: ${available.map((s) => s.name).join(', ')}`
        }
        runSkill.mutate({ subchatId, name, args: rest })
        return
      }
      case 'subagents':
        openSettings('agents')
        return
      case 'sandbox':
        setSandboxOpen(true)
        return
      case 'goal': {
        const objective = args.trim()
        if (!objective || objective === 'status') {
          setGoalOpen(true)
          return
        }
        if (objective === 'clear') {
          goalClear.mutate({ subchatId })
          return
        }
        if (objective === 'pause' || objective === 'resume') {
          goalUpdate.mutate({
            subchatId,
            status: objective === 'pause' ? 'paused' : 'active'
          })
          return
        }
        goalSet.mutate({ subchatId, objective })
        return
      }
      case 'om':
      case 'memory':
        setOmOpen(true)
        return
      case 'setup':
        setForceOnboarding(true)
        return
      case 'update':
        openSettings('about')
        updatesCheck.mutate()
        return
      case 'browser':
        openSettings('browser')
        return
      case 'report-issue':
        sendMarked(
          buildReportIssuePrompt(args.trim()),
          args.trim() ? `/report-issue ${args.trim()}` : '/report-issue'
        )
        return
      case 'github':
        setGithubPrOpen(true)
        return
      case 'knowledge':
        setKnowledgeOpen(true)
        return
      case 'schedules':
        setSchedulesOpen(true)
        return
      case 'observability':
        openSettings('connectors')
        return
      case 'prune':
        setPruneOpen(true)
        return
      case 'help':
        setHelpOpen(true)
        return
      default:
        return `Not wired yet: /${entry.name}`
    }
  }

  return (
    <div className="flex h-full">
      <div className="flex h-full min-w-0 flex-1 flex-col">
        {/* Header controls — wraps so narrow panes (split view) flow onto
          extra rows instead of overflowing the pane. */}
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-border px-3 py-2">
          <ModeSelector value={currentMode} pending={pendingMode} onChange={changeMode} />

          {(() => {
            const usable = (models.data ?? []).filter((m) => m.hasApiKey)
            const currentUnusable =
              meta.modelId && !usable.some((m) => m.id === meta.modelId) ? meta.modelId : null
            if (usable.length === 0 && !currentUnusable) return null
            return (
              <ModelSelect
                value={meta.modelId ?? ''}
                onChange={(modelId) => {
                  if (modelId) setModel.mutate({ subchatId, modelId })
                }}
                models={models.data ?? []}
                placeholder="Model"
                tip="Model used for this chat — type to filter (configure more in Settings → Models)"
                className="w-auto max-w-56"
              />
            )
          })()}

          {models.data && models.data.length > 0 && !models.data.some((m) => m.hasApiKey) && (
            <>
              <Tip
                content="No provider is authenticated — add an API key (OAuth logins are under Providers)"
                side="bottom"
              >
                <button
                  className="flex items-center gap-1 rounded-md border border-amber-600/40 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-600 dark:text-amber-500 hover:bg-amber-500/20 cursor-pointer"
                  onClick={() => openSettings('keys')}
                >
                  <KeyRound size={11} />
                  Add API key
                </button>
              </Tip>
              <Tip
                content="Run a model on your own machine with Ollama, LM Studio, and more"
                side="bottom"
              >
                <button
                  className="flex items-center gap-1 rounded-md border border-amber-600/40 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-600 dark:text-amber-500 hover:bg-amber-500/20 cursor-pointer"
                  onClick={() => openSettings('providers')}
                >
                  <Server size={11} />
                  Use a local model
                </button>
              </Tip>
            </>
          )}

          <Select
            value={meta.thinkingLevel ?? 'off'}
            onValueChange={(level) => setThinking.mutate({ subchatId, level })}
          >
            <Tip
              content="Extended thinking — higher levels let the model reason longer before answering (slower, better on hard problems)"
              side="bottom"
            >
              {/* Wide enough that the longest value ("think: medium") never wraps */}
              <SelectTrigger className="w-30 whitespace-nowrap">
                <SelectValue placeholder="Thinking" />
              </SelectTrigger>
            </Tip>
            <SelectContent>
              {THINKING.map((t) => (
                <SelectItem key={t} value={t}>
                  think: {t}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Tip
            content="Let the agent run tools and edit files without asking for approval each time"
            side="bottom"
          >
            <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground ml-1">
              <Switch
                checked={meta.yolo ?? false}
                onCheckedChange={(yolo) => setYolo.mutate({ subchatId, yolo })}
              />
              auto-approve
            </label>
          </Tip>

          <Tip
            content={
              meta.isolationAvailable === false
                ? 'OS-level sandboxing is only supported on macOS (built-in seatbelt) and Linux (needs the bwrap package)'
                : meta.fullSandbox
                  ? 'Full sandbox active — configure network and allowed paths via the shield or /sandbox'
                  : "Run this chat's shell commands in an OS-level sandbox — writes contained to the worktree and allowed paths"
            }
            side="bottom"
          >
            <span className="inline-flex">
              <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground ml-1">
                <Switch
                  checked={meta.fullSandbox ?? false}
                  disabled={setSandbox.isPending || meta.isolationAvailable === false}
                  onCheckedChange={(enabled) =>
                    setSandbox.mutate({
                      subchatId,
                      enabled,
                      allowNetwork: meta.sandboxNetwork ?? true
                    })
                  }
                />
                sandbox
              </label>
            </span>
          </Tip>

          {meta.fullSandbox && (
            <Tip
              content={
                meta.sandboxNetwork === false
                  ? 'Sandbox is active and network access is blocked — click to configure network access and allowed paths'
                  : 'Sandbox is active — click to configure network access and allowed paths'
              }
              side="bottom"
            >
              <button
                aria-label="Configure sandbox"
                className="flex items-center gap-1 rounded-md border border-emerald-600/40 bg-emerald-500/10 px-2 py-1 text-[11px] text-emerald-500 hover:bg-emerald-500/20 cursor-pointer"
                onClick={() => setSandboxOpen(true)}
              >
                <ShieldCheck size={11} />
                {meta.sandboxNetwork === false && 'no net'}
              </button>
            </Tip>
          )}

          <div className="flex-1" />

          {state.approvals.length + state.suspensions.length > 0 && (
            <Tip content="Requests waiting for your approval below" side="bottom">
              <Badge className="border-amber-500/50 text-amber-600 dark:text-amber-500">
                {state.approvals.length + state.suspensions.length} pending
              </Badge>
            </Tip>
          )}
          {state.queuedPrompts.length > 0 && (
            <Tip
              content="Messages queued behind the active run — sent in order when it finishes; dismiss them above the composer"
              side="bottom"
            >
              <Badge className="border-sky-500/50 text-sky-500">
                {state.queuedPrompts.length} queued
              </Badge>
            </Tip>
          )}
          {primary && (
            <ThreadsPopover
              subchatId={subchatId}
              open={threadsOpen}
              onOpenChange={setThreadsOpen}
            />
          )}
          {primary && (
            <CheckpointsPopover open={checkpointsOpen} onOpenChange={setCheckpointsOpen} />
          )}
          {primary && (
            <Tip
              content={
                detailsOpen
                  ? 'Hide the details panel'
                  : 'Show changed files, tasks and the latest plan'
              }
              side="bottom"
            >
              <button
                className="flex items-center gap-1 text-[10px] text-muted-foreground hover:text-foreground cursor-pointer"
                onClick={() => setDetailsOpen((v) => !v)}
              >
                <PanelRight size={11} />
                details
              </button>
            </Tip>
          )}
          <CostPopover
            subchatId={subchatId}
            usage={state.usage}
            compressionSaved={meta.compressionSaved}
            compressionEnabled={meta.compressionEnabled}
            open={costOpen}
            onOpenChange={setCostOpen}
          />
          {/* Occasional tools live under "⋯"; their popovers anchor to this
              button so they also open here via slash commands. */}
          <Popover open={moreOpen} onOpenChange={setMoreOpen}>
            <Tip
              content="More tools — code review, memory, PR subscriptions, MCP servers, open folder, export, context audit, scheduled runs, verify work, auto-continue"
              side="bottom"
            >
              <PopoverTrigger asChild>
                <button
                  aria-label="More tools"
                  ref={moreBtnRef}
                  className="flex items-center text-muted-foreground hover:text-foreground cursor-pointer"
                >
                  <MoreHorizontal size={14} />
                </button>
              </PopoverTrigger>
            </Tip>
            <PopoverContent
              align="end"
              className="w-56 p-1.5"
              onCloseAutoFocus={(e) => {
                if (moreSuppressCloseFocus.current) {
                  moreSuppressCloseFocus.current = false
                  e.preventDefault()
                }
              }}
            >
              <Tip
                content="Have the agent code-review this chat's changes or an open PR/MR (/review)"
                side="left"
              >
                <button
                  className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[11px] hover:bg-secondary cursor-pointer"
                  onClick={() => openFromMore(() => setReviewOpen(true))}
                >
                  <ScanSearch size={12} className="shrink-0 text-muted-foreground" />
                  Code review
                </button>
              </Tip>
              <Tip
                content="Observational Memory — the agent's long-term memory of this project; view status and tune models/thresholds (/om)"
                side="left"
              >
                <button
                  className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[11px] hover:bg-secondary cursor-pointer"
                  onClick={() => openFromMore(() => setOmOpen(true))}
                >
                  <Brain size={12} className="shrink-0 text-muted-foreground" />
                  Observational memory
                </button>
              </Tip>
              <Tip content="GitHub PR subscriptions for this thread (/github)" side="left">
                <button
                  className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[11px] hover:bg-secondary cursor-pointer"
                  onClick={() => openFromMore(() => setGithubPrOpen(true))}
                >
                  <GitPullRequest size={12} className="shrink-0 text-muted-foreground" />
                  PR subscriptions
                </button>
              </Tip>
              <Tip
                content="This chat's MCP servers — live status and quick enable/disable per server"
                side="left"
              >
                <button
                  className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[11px] hover:bg-secondary cursor-pointer"
                  onClick={() => openFromMore(() => setMcpQuickOpen(true))}
                >
                  <Server size={12} className="shrink-0 text-muted-foreground" />
                  MCP servers
                </button>
              </Tip>
              {canOpenLocally && (
                <Tip
                  content="Open this chat's folder in Finder, an editor or a terminal"
                  side="left"
                >
                  <button
                    className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[11px] hover:bg-secondary cursor-pointer"
                    onClick={() => openFromMore(() => setOpenLocallyOpen(true))}
                  >
                    <FolderOpen size={12} className="shrink-0 text-muted-foreground" />
                    Open folder in…
                  </button>
                </Tip>
              )}
              <Tip content="Export this thread's transcript as a Markdown file" side="left">
                <span className="flex">
                  <button
                    className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[11px] hover:bg-secondary cursor-pointer disabled:opacity-50"
                    disabled={state.messages.length === 0}
                    onClick={() => {
                      setMoreOpen(false)
                      downloadChatMarkdown(
                        state.messages,
                        `Yardarm chat ${new Date().toISOString().slice(0, 10)}`
                      )
                    }}
                  >
                    <Download size={12} className="shrink-0 text-muted-foreground" />
                    Export transcript
                  </button>
                </span>
              </Tip>
              <Tip content="Audit what is using the context window (/context)" side="left">
                <button
                  className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[11px] hover:bg-secondary cursor-pointer"
                  onClick={() => openFromMore(() => setContextOpen(true))}
                >
                  <PieChart size={12} className="shrink-0 text-muted-foreground" />
                  Context audit
                </button>
              </Tip>
              <Tip
                content="Recurring agent runs for this project — create and manage schedules (/schedules)"
                side="left"
              >
                <button
                  className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[11px] hover:bg-secondary cursor-pointer"
                  onClick={() => openFromMore(() => setSchedulesOpen(true))}
                >
                  <CalendarClock size={12} className="shrink-0 text-muted-foreground" />
                  Scheduled runs
                </button>
              </Tip>
              <Tip
                content="Workflows — run and manage run-books over stored workflow definitions (/workflows)"
                side="left"
              >
                <button
                  className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[11px] hover:bg-secondary cursor-pointer"
                  onClick={() => openFromMore(() => setWorkflowsOpen(true))}
                >
                  <BookOpenCheck size={12} className="shrink-0 text-muted-foreground" />
                  Workflows
                </button>
              </Tip>
              <Tip
                content="AI summary of this chat — outcome, what changed, risks & follow-ups"
                side="left"
              >
                <button
                  className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[11px] hover:bg-secondary cursor-pointer"
                  onClick={() => openFromMore(() => setInsightsOpen(true))}
                >
                  <NotebookText size={12} className="shrink-0 text-muted-foreground" />
                  Session insights
                </button>
              </Tip>
              <div className="my-1 border-t" />
              <div className="flex items-center justify-between gap-2 px-2 py-1.5">
                <span className="flex items-center gap-2 text-[11px]">
                  <ListChecks size={12} className="shrink-0 text-muted-foreground" />
                  Verify work
                </span>
                <div className="flex overflow-hidden rounded border text-[10px]">
                  {(
                    [
                      { label: 'Default', value: null },
                      { label: 'On', value: true },
                      { label: 'Off', value: false }
                    ] as Array<{ label: string; value: boolean | null }>
                  ).map((opt) => {
                    const selected = (verifyWork.data?.override ?? null) === opt.value
                    const tip =
                      opt.value === null
                        ? `Follow the global Preferences setting (currently ${verifyWork.data?.global ? 'on' : 'off'})`
                        : opt.value
                          ? 'Have the agent run the project checks and fix failures before finishing (this chat only)'
                          : 'Skip the verification pass in this chat'
                    return (
                      <Tip key={opt.label} content={tip} side="bottom">
                        <button
                          className={`px-1.5 py-0.5 cursor-pointer ${
                            selected
                              ? 'bg-secondary text-foreground'
                              : 'text-muted-foreground hover:text-foreground'
                          }`}
                          onClick={() => setVerifyWork.mutate({ subchatId, value: opt.value })}
                        >
                          {opt.label}
                        </button>
                      </Tip>
                    )
                  })}
                </div>
              </div>
              <div className="flex items-center justify-between gap-2 px-2 py-1.5">
                <span className="flex items-center gap-2 text-[11px]">
                  <FastForward size={12} className="shrink-0 text-muted-foreground" />
                  Auto-continue
                </span>
                <div className="flex overflow-hidden rounded border text-[10px]">
                  {(
                    [
                      { label: 'Default', value: null },
                      { label: 'On', value: true },
                      { label: 'Off', value: false }
                    ] as Array<{ label: string; value: boolean | null }>
                  ).map((opt) => {
                    const selected = (autoContinue.data?.override ?? null) === opt.value
                    const tip =
                      opt.value === null
                        ? `Follow the global Preferences setting (currently ${autoContinue.data?.global ? 'on' : 'off'})`
                        : opt.value
                          ? 'Keep runs going automatically while the task list has unfinished items (this chat only)'
                          : 'Never auto-continue in this chat'
                    return (
                      <Tip key={opt.label} content={tip} side="bottom">
                        <button
                          className={`px-1.5 py-0.5 cursor-pointer ${
                            selected
                              ? 'bg-secondary text-foreground'
                              : 'text-muted-foreground hover:text-foreground'
                          }`}
                          onClick={() => setAutoContinue.mutate({ subchatId, value: opt.value })}
                        >
                          {opt.label}
                        </button>
                      </Tip>
                    )
                  })}
                </div>
              </div>
            </PopoverContent>
          </Popover>
          <ReviewPopover
            cwd={projectRoot}
            baseBranch={baseBranch}
            projectId={projectId}
            running={state.running}
            open={reviewOpen}
            onOpenChange={setReviewOpen}
            onReview={sendMarked}
            anchorRef={moreBtnRef}
          />
          <OmStatusPopover
            subchatId={subchatId}
            omEvents={state.omEvents}
            open={omOpen}
            onOpenChange={setOmOpen}
            anchorRef={moreBtnRef}
          />
          <GithubPrPopover
            subchatId={subchatId}
            open={githubPrOpen}
            onOpenChange={setGithubPrOpen}
            anchorRef={moreBtnRef}
          />
          <OpenLocallyMenu
            path={projectRoot}
            open={openLocallyOpen}
            onOpenChange={setOpenLocallyOpen}
            anchorRef={moreBtnRef}
          />
          <ContextPopover
            subchatId={subchatId}
            open={contextOpen}
            onOpenChange={setContextOpen}
            anchorRef={moreBtnRef}
          />
          <McpQuickPopover
            subchatId={subchatId}
            open={mcpQuickOpen}
            onOpenChange={setMcpQuickOpen}
            anchorRef={moreBtnRef}
          />
          <Badge>{state.status}</Badge>
        </div>

        <CompareKeepBar subchatId={subchatId} />

        <GoalBanner subchatId={subchatId} live={state.goal} running={state.running} />

        <TaskChecklist key={subchatId} tasks={state.tasks} running={state.running} />

        <div className="relative flex min-h-0 flex-1 flex-col">
          {searchOpen && (
            <ChatSearchBar
              containerRef={transcriptRef}
              refreshKey={state.messages}
              focusSeq={searchSeq}
              jump={searchJump}
              onClose={() => {
                setSearchOpen(false)
                setSearchJump(null)
              }}
            />
          )}
          <MessageList
            messages={state.messages}
            running={state.running}
            onRollback={handleRollback}
            onFork={handleFork}
            resetKey={subchatId}
            suspensions={state.suspensions}
            onRespondSuspension={handleRespondSuspension}
            searchActive={searchOpen}
            scrollRef={transcriptRef}
          />
        </div>

        {/* Pending gates + errors. Interactive suspensions (ask_user /
          submit_plan / request_access) render inline in the transcript, so
          only unknown suspension tools — plus interactive ones whose tool
          part is missing from the transcript — fall back to this strip. */}
        {(state.approvals.length > 0 ||
          state.suspensions.some(
            (s) => !INTERACTIVE_TOOLS.has(s.toolName) || orphanedSuspensionIds.has(s.toolCallId)
          ) ||
          visibleErrors.length > 0) && (
          <div className="px-4 pb-2 space-y-2">
            {visibleErrors.map((i) => (
              <div
                key={i.ts}
                className="flex items-start gap-2 rounded bg-destructive/10 px-2 py-1.5 text-xs text-destructive"
              >
                <span className="min-w-0 flex-1 selectable">{i.text}</span>
                <Tip content="Dismiss this error">
                  <button
                    aria-label="Dismiss error"
                    className="shrink-0 cursor-pointer text-destructive/70 hover:text-destructive"
                    onClick={() => setDismissedErrorTs(i.ts)}
                  >
                    ×
                  </button>
                </Tip>
              </div>
            ))}
            {state.approvals.map((a) => (
              <ApprovalCard
                key={a.toolCallId}
                approval={a}
                onDecide={(decision, opts) =>
                  approve.mutate({
                    subchatId,
                    toolCallId: a.toolCallId,
                    decision,
                    feedback: opts?.feedback,
                    alwaysAllowToolName: opts?.alwaysAllowToolName
                  })
                }
              />
            ))}
            {state.suspensions
              .filter(
                (s) => !INTERACTIVE_TOOLS.has(s.toolName) || orphanedSuspensionIds.has(s.toolCallId)
              )
              .map((s) => {
                const respond = (resumeData: unknown): void =>
                  respondSuspension.mutate({
                    subchatId,
                    toolCallId: s.toolCallId,
                    resumeData,
                    toolName: s.toolName
                  })
                return s.toolName === 'ask_user' ? (
                  <AskUserCard key={s.toolCallId} suspension={s} onResume={respond} />
                ) : s.toolName === 'request_access' ? (
                  <SandboxAccessCard key={s.toolCallId} suspension={s} onResume={respond} />
                ) : (
                  <PlanApprovalCard key={s.toolCallId} suspension={s} onResume={respond} />
                )
              })}
          </div>
        )}

        {debug && state.rawEvents.length > 0 && (
          <div className="max-h-32 overflow-y-auto border-t border-border bg-card px-3 py-1 font-mono text-[10px] text-muted-foreground selectable">
            {state.rawEvents.slice(-20).map((e, i) => (
              <div key={i} className="truncate">
                {JSON.stringify(e)}
              </div>
            ))}
          </div>
        )}

        {rollbackNotice && (
          <div className="px-4 pb-2">
            <div
              className={
                rollbackNotice.warn
                  ? 'flex items-start gap-2 rounded bg-amber-500/10 px-2 py-1.5 text-xs text-amber-600 dark:text-amber-500'
                  : 'flex items-start gap-2 rounded bg-accent px-2 py-1.5 text-xs text-muted-foreground'
              }
            >
              <span className="min-w-0 flex-1 selectable">{rollbackNotice.text}</span>
              <Tip content="Dismiss this notice">
                <button
                  aria-label="Dismiss notice"
                  className="shrink-0 cursor-pointer opacity-70 hover:opacity-100"
                  onClick={() => setRollbackNotice(null)}
                >
                  ×
                </button>
              </Tip>
            </div>
          </div>
        )}

        {failedActions.length > 0 && (
          <div className="px-4 pb-2 space-y-1">
            {failedActions.map(([label, m], i) => (
              <div
                key={`${label}-${i}`}
                className="flex items-start gap-2 rounded bg-destructive/10 px-2 py-1.5 text-xs text-destructive"
              >
                <span className="min-w-0 flex-1 selectable">
                  {label} failed: {m.error?.message}
                </span>
                <Tip content="Dismiss this error">
                  <button
                    aria-label="Dismiss error"
                    className="shrink-0 cursor-pointer text-destructive/70 hover:text-destructive"
                    onClick={() => m.reset()}
                  >
                    ×
                  </button>
                </Tip>
              </div>
            ))}
          </div>
        )}

        {completedReview && completedReview.markerId !== dismissedReviewId && (
          <div className="px-4">
            <ReviewFollowupBar
              target={completedReview.target}
              cwd={projectRoot}
              provider={provider}
              busy={busy}
              shared={completedReview.shared}
              onAskForReview={() =>
                sendMarked(
                  buildShareReviewPrompt(),
                  buildReviewMarker(completedReview.target, provider ?? 'github')
                )
              }
              onPostComments={(prNumber) =>
                sendMarked(
                  buildPrCommentsPrompt(provider ?? 'github', prNumber),
                  'Review follow-up: post PR comments'
                )
              }
              onBuildPlan={() => {
                const go = (): void =>
                  sendMarked(buildPlanFromReviewPrompt(), 'Review follow-up: build a plan')
                if (currentMode === 'plan') {
                  go()
                  return
                }
                setPendingMode('plan')
                setMode.mutate({ subchatId, modeId: 'plan' }, { onSuccess: go })
              }}
              onDismiss={() => setDismissedReviewId(completedReview.markerId)}
            />
          </div>
        )}

        <QueuedPrompts
          items={state.queuedPrompts}
          onDismiss={(id) => dismissQueued.mutate({ subchatId, id })}
          onReorder={(id, beforeId) => reorderQueued.mutate({ subchatId, id, beforeId })}
          onEdit={(id, text) => updateQueued.mutate({ subchatId, id, text })}
          onSendNow={(id) => sendNow.mutate({ subchatId, queuedId: id })}
          sendNowBlocked={sendNowBlocked}
          sendNowPending={sendNow.isPending}
        />

        {goalOpen && (
          <div className="px-4 pb-2">
            <GoalPanel
              subchatId={subchatId}
              live={state.goal}
              running={state.running}
              onClose={() => setGoalOpen(false)}
            />
          </div>
        )}

        <PromptInput
          disabled={busy}
          running={state.running}
          projectRoot={projectRoot}
          projectId={projectId}
          commands={commands}
          onSend={(content, files) => {
            setRollbackNotice(null)
            // The main process queues this behind an active run (dismissable,
            // flushed in order on run end) or sends immediately when idle.
            send.mutate({ subchatId, ...buildSendPayload(content, files) })
          }}
          onSendNow={(content, files) => {
            setRollbackNotice(null)
            sendNow.mutate({ subchatId, ...buildSendPayload(content, files) })
          }}
          sendNowBlocked={sendNowBlocked}
          onAbort={() => abort.mutate({ subchatId })}
          onSlashCommand={handleSlashCommand}
          draftKey={subchatId}
          prefill={prefill}
          onPrefillConsumed={() => setPrefill(null)}
          insert={primary ? composerInsert : null}
          onInsertConsumed={() => setComposerInsert(null)}
          attach={primary ? composerAttach : null}
          onAttachConsumed={() => setComposerAttach(null)}
          goalStatus={goalQuery.data?.status ?? null}
          goalOpen={goalOpen}
          onToggleGoal={() => setGoalOpen((v) => !v)}
          sideOpen={sideOpen}
          onToggleSide={() => setSideOpen((v) => !v)}
        />
        {primary && <HelpDialog commands={commands} />}
        <PermissionsDialog
          subchatId={subchatId}
          open={permissionsOpen}
          onOpenChange={setPermissionsOpen}
        />
        <SandboxDialog
          subchatId={subchatId}
          meta={meta}
          open={sandboxOpen}
          onOpenChange={setSandboxOpen}
        />
        <PruneStorageDialog open={pruneOpen} onOpenChange={setPruneOpen} />
        <KnowledgeDialog
          subchatId={subchatId}
          open={knowledgeOpen}
          onOpenChange={setKnowledgeOpen}
        />
        <SchedulesDialog open={schedulesOpen} onOpenChange={setSchedulesOpen} />
        <WorkflowsDialog
          open={workflowsOpen}
          onOpenChange={setWorkflowsOpen}
          subchatId={subchatId}
          onDraftWithAgent={(d) =>
            sendMarked(
              buildDraftWorkflowPrompt(d),
              `Draft workflow: ${d.length > 60 ? `${d.slice(0, 60)}…` : d}`
            )
          }
        />
        {selectedChatId && (
          <InsightsDialog
            chatId={selectedChatId}
            subchatId={subchatId}
            open={insightsOpen}
            onOpenChange={setInsightsOpen}
          />
        )}
      </div>
      {sideOpen && (
        <SideQuestionPanel
          subchatId={subchatId}
          ask={sideAsk}
          onAskConsumed={() => setSideAsk(null)}
          onClose={() => setSideOpen(false)}
        />
      )}
      {primary && detailsOpen && (
        <DetailsPanel
          cwd={projectRoot}
          tasks={state.tasks}
          messages={state.messages}
          onClose={() => setDetailsOpen(false)}
        />
      )}
    </div>
  )
}
