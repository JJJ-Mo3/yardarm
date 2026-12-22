/**
 * Manages one agent host (Electron utilityProcess running mastracode) per
 * subchat. Translates host events into AgentUIEvents, persists messages,
 * and exposes request/response commands to the tRPC layer.
 */
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { app, shell, utilityProcess, type UtilityProcess } from 'electron'
import { and, asc, eq, desc, isNotNull, isNull, or, sql } from 'drizzle-orm'
import { getDb, schema } from '../db'
import { projectEnvRecord } from '../db/project-settings'
import { notifyAgentEvent } from '../notifications'
import { captureCheckpoint } from '../git/ops'
import { EventTranslator } from './event-translator'
import { addIdeEditPath, parseIdeEditPaths, formatIdeEditNote } from './ide-edit-notes'
import { indexMessage } from '../db/message-search'
import {
  summarizeSuspension,
  summarizeToolArgs,
  type InboxLiveEntry,
  type InboxSnapshot,
  type InboxUnseenEntry
} from '../../../shared/inbox'
import { clampMessageForStorage } from './message-clamp'
import { isPrefillError } from './prefill-error'
import { isStallError } from '../../../shared/stall-error'
import { withChatPortEnv } from '../../../shared/chat-port'
import { isSamePlanFile, planFingerprint, splitPlanGoal } from '../../../shared/plan-goal'
import { splitPlanRejectionFeedback } from './plan-rejection'
import { attachmentNote, saveAttachments } from './attachment-store'
import { resizeImageForModel } from './image-resize'
import { resolveVerifyWork } from '../../../shared/verification'
import {
  AUTO_CONTINUE_MAX_ROUNDS,
  AUTO_CONTINUE_STALL_ROUNDS,
  buildTasksContinuePrompt,
  countUnfinishedTasks,
  decideAutoContinue,
  resolveAutoContinue,
  tasksFingerprint
} from '../../../shared/auto-continue'
import {
  formatTriggeredNotes,
  matchTriggeredNotes,
  planKnowledgeBoot,
  type KnowledgeNoteBoot
} from '../../../shared/knowledge-notes'
import { PromptQueue } from './prompt-queue'
import {
  normalizeCustomProviderModelId,
  normalizeCustomProviderModels
} from './custom-provider-models'
import { readSettings } from '../mastra-config/settings-json'
import { readMcpJson, updateMcpServers, type McpServerConfig } from '../mastra-config/mcp-json'
import { mirrorMcpOAuthTokens } from '../mastra-config/mcp-oauth-mirror'
import { withRegisteredOAuthClient } from '../mastra-config/mcp-oauth-register'
import { getLoginEnvVar, getLoginPath } from '../system/login-path'
import {
  resolveProviderKeyEnv,
  standardVarFallback,
  SEED_PROVIDER_ENV_VARS,
  type ProviderKeyEnvMappings
} from '../../../shared/provider-key-env'
import { loadSubagentDefinitions } from '../mastra-config/agents-fs'
import {
  isSettledMcpStatus,
  syntheticMcpFailureStatus,
  withNeedsAuthHeuristic
} from './mcp-connect-helpers'
import { MessageWriteBuffer } from './message-write-buffer'
import { createUpsertThrottle } from './upsert-throttle'
import type {
  AgentControllerEventLike,
  AuthEntry,
  ContextUsageInfo,
  FileAttachment,
  GithubPrStatusInfo,
  GoalInfo,
  HostBootConfig,
  HostCommand,
  HostMessage,
  IdeNoteResult,
  KnowledgeEntryDetail,
  KnowledgeListInfo,
  KnowledgeScopeLevel,
  McpAuthUrlEvent,
  LspDiagnosticsResult,
  McpServerStatusInfo,
  ModelInfo,
  OAuthAccountInfo,
  OAuthProviderInfo,
  OAuthStatusEvent,
  OmRuntimeInfo,
  OmRuntimePatch,
  PacksInfo,
  PermissionPolicy,
  PermissionsSnapshot,
  PluginInfo,
  PluginScope,
  ProviderKeyEnvStatus,
  PruneResult,
  ResourceInfo,
  SandboxRuntimeInfo,
  ScaffoldPluginResult,
  SessionStateInfo,
  SessionStatePatch,
  SkillInfo,
  SlashCommandInfo,
  SteerHoldReason,
  SteerResult,
  SttModelInfo,
  ThreadInfo,
  ToolCategoryTools,
  WorkflowDefinitionResult,
  WorkflowInfo,
  WorkflowRunResult
} from '../../../shared/ipc-types'
import type {
  AgentStatus,
  AgentUIEvent,
  QueuedPromptInfo,
  SessionMeta,
  StoredMessage,
  SubchatStatusInfo,
  TaskItem
} from '../../../shared/ui-message'

const HOST_ENTRY = path.join(__dirname, 'agent-host.js')

interface PendingRequest {
  resolve: (data: unknown) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

interface HostHandle {
  proc: UtilityProcess
  subchatId: string
  status: AgentStatus
  translator: EventTranslator
  pending: Map<string, PendingRequest>
  meta: {
    threadId?: string
    mode?: string
    modelId?: string
    yolo?: boolean
    thinkingLevel?: string
    fullSandbox?: boolean
    sandboxNetwork?: boolean
    isolationAvailable?: boolean
    sandboxError?: string
    compressionEnabled?: boolean
    compressionSaved?: number
  }
  readyPromise: Promise<void>
  readyResolve: () => void
  readyReject: (err: Error) => void
  killed: boolean
}

const REQUEST_TIMEOUT_MS = 30_000
/** Upper bound on the total JSON bytes a loadMessages seed may carry. */
const SEED_BYTE_BUDGET = 24 * 1024 * 1024
/** Debounce for mid-run IDE-edit note delivery, batching rapid Cmd+S saves. */
const IDE_NOTE_DEBOUNCE_MS = 1200
/** Max recent own-send prompt texts kept per subchat for echo dedupe. */
const SENT_PROMPT_ECHO_LIMIT = 20

export class AgentSessionManager {
  private hosts = new Map<string, HostHandle>()
  /** In-flight boots per subchat so concurrent ensureHost calls share one. */
  private bootingHosts = new Map<string, Promise<HostHandle>>()
  private emitters = new Map<string, EventEmitter>()
  /** A host with cwd=$HOME used for auth/model queries when no chat host exists. */
  private utilityHost: HostHandle | null = null
  /** Most recent boot-error from any host; cleared when a host boots cleanly. */
  private lastBootError: string | null = null
  /** Debounces the per-tool-call full-row rewrites of streaming messages. */
  private writeBuffer = new MessageWriteBuffer((sid, m) => this.writeMessageRow(sid, m))
  /** Prompts submitted while a run was active, flushed FIFO on run end. */
  private promptQueue = new PromptQueue()
  /**
   * Subchats with a queued prompt dispatched but no agent_start seen yet.
   * Doubles as the flush lock so duplicate agent_end events can't double-send.
   */
  private awaitingRunStart = new Set<string>()
  /**
   * Subchats with a direct send in flight (checkpoint capture + host boot can
   * take seconds). Concurrent sendOrQueue calls must queue behind it instead
   * of also sending directly — released when the dispatch settles.
   */
  private dispatchingDirect = new Set<string>()
  /**
   * Subchats whose current run errored recoverably (provider prefill
   * rejection, or a stall-watchdog abort) and the reason, so run end can
   * dispatch the matching auto-continue.
   */
  private autoRetryPending = new Map<string, 'prefill' | 'stall'>()
  /**
   * One-shot auto-continue budgets per reason: set when a recovery is
   * dispatched, cleared on the next real user send so each prompt re-arms
   * exactly one retry of each kind.
   */
  private prefillRetried = new Set<string>()
  private stallRetried = new Set<string>()
  /**
   * Tasks auto-continue bookkeeping: rounds dispatched since the last real
   * user send (budget), and the task-list fingerprint at the last dispatch
   * (a round that changes nothing stops the loop). Both reset on each real
   * send so every user prompt re-arms the full budget.
   */
  private tasksContinueRounds = new Map<string, number>()
  private tasksContinueFingerprint = new Map<string, string>()
  /** Consecutive auto-continue rounds that left the task list unchanged. */
  private tasksContinueStalled = new Map<string, number>()
  /** Tool-call ids seen during the current run — "did this round do any work?". */
  private roundToolCalls = new Map<string, Set<string>>()
  /**
   * Subchats whose goal is active as far as this session has seen. While a
   * goal is active its judge decides whether the agent continues, so tasks
   * auto-continue stands down instead of sending competing prompts.
   */
  private activeGoals = new Set<string>()
  /**
   * Subchats whose goal the judge has marked done. A finished goal is cleared
   * when the user sends their next prompt, so the chat visibly returns to
   * ordinary single prompts instead of looking like it is still in goal mode.
   */
  private doneGoals = new Set<string>()
  /**
   * Plan file each subchat's active goal was started from. If the agent
   * re-submits that same plan while the goal is still active, it is approved
   * automatically: prompting again would stall the goal on every turn, and
   * approving it by hand restarts the goal from zero.
   */
  private goalPlanPaths = new Map<string, { path: string; fingerprint: string }>()
  /** Record a goal status seen from the host (event, query, or mutation result). */
  private noteGoalStatus(subchatId: string, status: string | null | undefined): void {
    if (status === 'active') this.activeGoals.add(subchatId)
    else this.activeGoals.delete(subchatId)
    if (status === 'done') this.doneGoals.add(subchatId)
    else this.doneGoals.delete(subchatId)
    if (status !== 'active') this.goalPlanPaths.delete(subchatId)
  }

  /**
   * A submit_plan suspension for the plan the active goal is already carrying
   * out: approve it without prompting and without touching the goal.
   */
  private maybeAutoApproveResubmittedPlan(
    subchatId: string,
    suspension: { toolCallId: string; toolName: string; suspendPayload?: unknown }
  ): void {
    if (suspension.toolName !== 'submit_plan' || !this.activeGoals.has(subchatId)) return
    const approved = this.goalPlanPaths.get(subchatId)
    if (!approved) return
    // Only while the agent is carrying the plan out. In plan mode the user
    // asked for a plan (new or revised) and must always get to review it.
    if (this.hosts.get(subchatId)?.meta.mode === 'plan') return
    const payload =
      suspension.suspendPayload && typeof suspension.suspendPayload === 'object'
        ? (suspension.suspendPayload as Record<string, unknown>)
        : {}
    const path = typeof payload.path === 'string' ? payload.path : undefined
    if (!isSamePlanFile(path, approved.path)) return
    // And only the plan exactly as it was approved: a changed plan is a new
    // decision for the user, even mid-goal.
    const plan = typeof payload.plan === 'string' ? payload.plan : undefined
    if (plan === undefined || planFingerprint(plan) !== approved.fingerprint) return
    // Deferred so we never send from inside translator.handle.
    queueMicrotask(() => {
      const resume: Record<string, unknown> = { action: 'approved', path }
      if (typeof payload.title === 'string') resume.title = payload.title
      resume.plan = plan
      this.respondSuspension(subchatId, suspension.toolCallId, resume, 'submit_plan')
        .then(() =>
          this.insertMarker(
            subchatId,
            'The agent re-submitted the unchanged plan it is already carrying out — approved automatically so the goal keeps running.'
          )
        )
        .catch(() => {})
    })
  }
  /** Pending per-subchat debounce timers for mid-run IDE-note delivery. */
  private ideNoteTimers = new Map<string, NodeJS.Timeout>()
  /**
   * Recent prompt texts this app sent to each host. The SDK echoes every
   * user prompt back through the run stream (including our own sends), so
   * echoes matching an entry here are consumed silently; the rest are
   * external prompts (typed in the CLI) and get recorded as user messages.
   */
  private sentPromptEchoes = new Map<string, string[]>()

  private emitterFor(subchatId: string): EventEmitter {
    let em = this.emitters.get(subchatId)
    if (!em) {
      em = new EventEmitter()
      em.setMaxListeners(50)
      this.emitters.set(subchatId, em)
    }
    return em
  }

  private emitUI(subchatId: string, event: AgentUIEvent): void {
    this.emitterFor(subchatId).emit('event', event)
    // Desktop notification for background activity (module suppresses these
    // while the window is focused; '__utility__' has no chat and is skipped).
    const notifyBody =
      event.type === 'run-finished'
        ? 'Agent run finished'
        : event.type === 'approval-request'
          ? 'The agent is asking to run a tool'
          : event.type === 'suspension-request'
            ? 'The agent needs your input'
            : null
    if (notifyBody) {
      const info = this.chatInfoFor(subchatId)
      if (info) notifyAgentEvent(notifyBody, info.chatId, subchatId)
    }
    // Inbox ages: when each run started/finished and each gate first appeared.
    const now = Date.now()
    if (event.type === 'run-started') {
      this.runStartedAt.set(subchatId, now)
    } else if (event.type === 'run-finished') {
      this.runFinishedAt.set(subchatId, now)
    } else if (event.type === 'approval-request') {
      const key = `${subchatId}:${event.approval.toolCallId}`
      if (!this.gateSince.has(key)) this.gateSince.set(key, now)
    } else if (event.type === 'suspension-request') {
      const key = `${subchatId}:${event.suspension.toolCallId}`
      if (!this.gateSince.has(key)) this.gateSince.set(key, now)
    } else if (event.type === 'approval-resolved' || event.type === 'suspension-resolved') {
      this.gateSince.delete(`${subchatId}:${event.toolCallId}`)
    }
    switch (event.type) {
      case 'run-started':
      case 'run-finished':
      case 'approval-request':
      case 'approval-resolved':
      case 'suspension-request':
      case 'suspension-resolved':
      case 'status':
        this.broadcastStatus(subchatId)
    }
  }

  onEvents(subchatId: string, listener: (ev: AgentUIEvent) => void): () => void {
    const em = this.emitterFor(subchatId)
    em.on('event', listener)
    return () => em.off('event', listener)
  }

  // ---- Cross-chat status (sidebar activity indicators) ---------------------

  /** Broadcasts per-subchat status snapshots to the statusAll subscription. */
  private statusEmitter = new EventEmitter()
  /** Immutable subchat → chat info (id + hidden flag), cached to avoid a DB hit per event. */
  private chatInfoCache = new Map<string, { chatId: string; hidden: boolean }>()
  /** Last broadcast per subchat ('running|pendingCount'), to drop no-op emits. */
  private lastStatusKey = new Map<string, string>()

  onStatus(listener: (info: SubchatStatusInfo) => void): () => void {
    this.statusEmitter.on('status', listener)
    return () => this.statusEmitter.off('status', listener)
  }

  private chatInfoFor(subchatId: string): { chatId: string; hidden: boolean } | null {
    const cached = this.chatInfoCache.get(subchatId)
    if (cached) return cached
    const row = getDb()
      .select({ chatId: schema.subchats.chatId, hidden: schema.chats.hidden })
      .from(schema.subchats)
      .innerJoin(schema.chats, eq(schema.chats.id, schema.subchats.chatId))
      .where(eq(schema.subchats.id, subchatId))
      .get()
    if (!row) return null // deleted subchat or the utility host
    this.chatInfoCache.set(subchatId, row)
    return row
  }

  private computeStatus(subchatId: string): { running: boolean; pendingCount: number } {
    const host = this.hosts.get(subchatId)
    if (!host || host.killed) return { running: false, pendingCount: 0 }
    const t = host.translator
    return {
      running: t.running,
      pendingCount: t.pendingApprovals.size + t.pendingSuspensions.size
    }
  }

  private broadcastStatus(subchatId: string): void {
    if (subchatId === '__utility__') return
    const chat = this.chatInfoFor(subchatId)
    if (!chat) return
    const { running, pendingCount } = this.computeStatus(subchatId)
    const key = `${running}|${pendingCount}`
    if (this.lastStatusKey.get(subchatId) === key) return
    this.lastStatusKey.set(subchatId, key)
    const info: SubchatStatusInfo = {
      subchatId,
      chatId: chat.chatId,
      running,
      pendingCount,
      hidden: chat.hidden
    }
    this.statusEmitter.emit('status', info)
  }

  /** Live status for every chat host (idle ones included), for stream seeding. */
  statusSnapshot(): SubchatStatusInfo[] {
    const out: SubchatStatusInfo[] = []
    for (const subchatId of this.hosts.keys()) {
      if (subchatId === '__utility__') continue
      const chat = this.chatInfoFor(subchatId)
      if (!chat) continue
      out.push({
        subchatId,
        chatId: chat.chatId,
        hidden: chat.hidden,
        ...this.computeStatus(subchatId)
      })
    }
    return out
  }

  /** First-seen time per pending gate (`subchatId:toolCallId`), for inbox ages. */
  private gateSince = new Map<string, number>()
  /** Start of the current/last run and end of the last run, per subchat. */
  private runStartedAt = new Map<string, number>()
  private runFinishedAt = new Map<string, number>()

  /**
   * Inbox data: what the live agent hosts actually know right now — running
   * state plus pending approvals and questions — joined with chat and project
   * titles. Chats without a live host are never reported as anything (no
   * state is invented for them); the renderer's own "finished — not viewed"
   * flags are passed in only to resolve their titles and finish times.
   * Hidden app-managed chats are skipped.
   */
  inboxSnapshot(unseenChatIds: string[]): InboxSnapshot {
    const db = getDb()
    const titles = (
      chatId: string
    ): { chatTitle: string; projectId: string; projectName: string; updatedAt: number } | null => {
      const row = db
        .select({
          chatTitle: schema.chats.title,
          hidden: schema.chats.hidden,
          updatedAt: schema.chats.updatedAt,
          projectId: schema.projects.id,
          projectName: schema.projects.name
        })
        .from(schema.chats)
        .innerJoin(schema.projects, eq(schema.projects.id, schema.chats.projectId))
        .where(eq(schema.chats.id, chatId))
        .get()
      if (!row || row.hidden) return null
      return row
    }
    const now = Date.now()
    const live: InboxLiveEntry[] = []
    for (const [subchatId, host] of this.hosts) {
      if (subchatId === '__utility__' || host.killed) continue
      const t = host.translator
      if (!t.running && t.pendingApprovals.size === 0 && t.pendingSuspensions.size === 0) continue
      const chat = this.chatInfoFor(subchatId)
      if (!chat || chat.hidden) continue
      const info = titles(chat.chatId)
      if (!info) continue
      live.push({
        subchatId,
        chatId: chat.chatId,
        chatTitle: info.chatTitle,
        projectId: info.projectId,
        projectName: info.projectName,
        running: t.running,
        runningSince: t.running ? (this.runStartedAt.get(subchatId) ?? now) : null,
        approvals: [...t.pendingApprovals.values()].map((a) => ({
          toolCallId: a.toolCallId,
          toolName: a.toolName,
          // Compact summary only — full arguments can be large.
          args: summarizeToolArgs(a.args, 300),
          since: this.gateSince.get(`${subchatId}:${a.toolCallId}`) ?? now
        })),
        questions: [...t.pendingSuspensions.values()].map((s) => ({
          toolCallId: s.toolCallId,
          toolName: s.toolName,
          summary: summarizeSuspension(s.toolName, s.suspendPayload ?? s.args),
          since: this.gateSince.get(`${subchatId}:${s.toolCallId}`) ?? now
        }))
      })
    }
    const unseen: InboxUnseenEntry[] = []
    for (const chatId of new Set(unseenChatIds)) {
      const info = titles(chatId)
      if (!info) continue
      let finishedAt = 0
      for (const [subchatId, at] of this.runFinishedAt) {
        if (this.chatInfoCache.get(subchatId)?.chatId === chatId) {
          finishedAt = Math.max(finishedAt, at)
        }
      }
      unseen.push({
        chatId,
        chatTitle: info.chatTitle,
        projectId: info.projectId,
        projectName: info.projectName,
        finishedAt: finishedAt || info.updatedAt
      })
    }
    return { live, unseen }
  }

  /**
   * Push a fresh full message list to any open stream subscriptions, e.g.
   * after a rollback truncates history behind the subscription's back.
   */
  notifyMessagesReset(subchatId: string): void {
    this.emitUI(subchatId, { type: 'messages-reset', messages: this.loadMessages(subchatId) })
  }

  status(subchatId: string): AgentStatus {
    return this.hosts.get(subchatId)?.status ?? 'stopped'
  }

  isRunning(subchatId: string): boolean {
    return this.hosts.get(subchatId)?.translator.running ?? false
  }

  /** Whether the subchat is parked on a pending approval or suspension
   * (ask_user question, plan review) — i.e. waiting on the user. */
  awaitingUserInput(subchatId: string): boolean {
    const t = this.hosts.get(subchatId)?.translator
    if (!t) return false
    return t.pendingApprovals.size > 0 || t.pendingSuspensions.size > 0
  }

  /** Whether any subchat has an active agent run (app-quit confirmation). */
  anyRunning(): boolean {
    for (const host of this.hosts.values()) {
      if (host.translator.running) return true
    }
    return false
  }

  meta(subchatId: string): HostHandle['meta'] | null {
    return this.hosts.get(subchatId)?.meta ?? null
  }

  /** Session meta from the DB row, for seeding streams when no host is live. */
  persistedMeta(subchatId: string): SessionMeta {
    const row = getDb()
      .select({
        mode: schema.subchats.mode,
        modelId: schema.subchats.modelId,
        thinkingLevel: schema.subchats.thinkingLevel,
        mastraThreadId: schema.subchats.mastraThreadId,
        fullSandbox: schema.subchats.fullSandbox,
        sandboxNetwork: schema.subchats.sandboxNetwork,
        yolo: schema.subchats.yolo
      })
      .from(schema.subchats)
      .where(eq(schema.subchats.id, subchatId))
      .get()
    if (!row) return {}
    return {
      mode: row.mode ?? undefined,
      modelId: row.modelId ?? undefined,
      thinkingLevel: row.thinkingLevel ?? undefined,
      threadId: row.mastraThreadId ?? undefined,
      // Yolo persists per subchat (seeded from preferences.yolo at creation)
      // and hosts boot with it, so the stored flag is accurate.
      yolo: row.yolo,
      // Sandbox flags persist across boots too; availability is a
      // platform approximation until a live host reports the real backend.
      fullSandbox: row.fullSandbox,
      sandboxNetwork: row.sandboxNetwork,
      isolationAvailable: process.platform === 'darwin' || process.platform === 'linux'
    }
  }

  /** Latest agent task list, for seeding new stream subscribers. */
  tasks(subchatId: string): TaskItem[] {
    return this.hosts.get(subchatId)?.translator.tasks ?? []
  }

  pendingApprovals(subchatId: string): AgentUIEvent[] {
    const host = this.hosts.get(subchatId)
    if (!host) return []
    const events: AgentUIEvent[] = []
    for (const approval of host.translator.pendingApprovals.values()) {
      events.push({ type: 'approval-request', approval })
    }
    for (const suspension of host.translator.pendingSuspensions.values()) {
      events.push({ type: 'suspension-request', suspension })
    }
    return events
  }

  loadMessages(subchatId: string): StoredMessage[] {
    // Reads must see everything that streamed so far, not stale rows.
    this.writeBuffer.flush(subchatId)
    const db = getDb()
    // Bounded: only the most recent messages, so translator seeding and the
    // messages-reset renderer payload stay small as history grows.
    const rows = db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.subchatId, subchatId))
      .orderBy(desc(schema.messages.seq))
      .limit(500)
      .all()
    // Byte guard on top of the row cap: stop including older rows once the
    // seed payload would get too large to ship over IPC comfortably.
    const included: typeof rows = []
    let bytes = 0
    for (const r of rows) {
      bytes += Buffer.byteLength(r.parts)
      if (included.length > 0 && bytes > SEED_BYTE_BUDGET) break
      included.push(r)
    }
    included.reverse()
    return included.map((r) => ({
      id: r.id,
      role: r.role as StoredMessage['role'],
      parts: JSON.parse(r.parts) as StoredMessage['parts'],
      usage: r.usage ? (JSON.parse(r.usage) as StoredMessage['usage']) : undefined,
      modelId: r.modelId ?? undefined,
      checkpointRef: r.checkpointRef,
      createdAt: r.createdAt
    }))
  }

  /**
   * Queue a message write. Streaming re-persists (once per tool call on a
   * growing message) coalesce through the write buffer's short debounce;
   * `flush` forces an immediate durable write for finalized messages.
   */
  private persistMessage(subchatId: string, rawMessage: StoredMessage, flush = false): void {
    // Clamp oversized tool payloads before they hit disk.
    let message = clampMessageForStorage(rawMessage)
    // Attribute assistant messages to the session's current model (Analytics).
    if (message.role === 'assistant' && !message.modelId) {
      const modelId = this.hosts.get(subchatId)?.meta.modelId
      if (modelId) message = { ...message, modelId }
    }
    this.writeBuffer.enqueue(subchatId, message, { flush })
  }

  /** Single-statement upsert: insert with the next seq, or refresh the row. */
  private writeMessageRow(subchatId: string, message: StoredMessage): void {
    const db = getDb()
    const parts = JSON.stringify(message.parts)
    const usage = message.usage ? JSON.stringify(message.usage) : null
    db.insert(schema.messages)
      .values({
        id: message.id,
        subchatId,
        role: message.role,
        parts,
        usage,
        modelId: message.modelId ?? null,
        checkpointRef: message.checkpointRef ?? null,
        seq: sql`(select coalesce(max(${schema.messages.seq}), 0) + 1 from ${schema.messages} where ${schema.messages.subchatId} = ${subchatId})`,
        createdAt: message.createdAt
      })
      .onConflictDoUpdate({
        target: schema.messages.id,
        set: { parts, usage, ...(message.modelId ? { modelId: message.modelId } : {}) }
      })
      .run()
    // Keep the cross-chat search index in step (best-effort, never throws).
    indexMessage(subchatId, message)
  }

  /** Ensure a host process exists for the subchat; boots one if needed. */
  async ensureHost(subchatId: string): Promise<HostHandle> {
    // Storage maintenance needs exclusive access to mastracode's DBs — hold
    // new host boots until an in-flight prune finishes.
    if (this.pruneGate) await this.pruneGate.catch(() => {})
    const existing = this.hosts.get(subchatId)
    if (existing && !existing.killed) {
      await existing.readyPromise
      return existing
    }
    // Concurrent callers share one boot: the awaits in bootHost (settings,
    // subagents, token mirror) would otherwise let a second caller fork a
    // duplicate utilityProcess that leaks when both reach hosts.set.
    const inFlight = this.bootingHosts.get(subchatId)
    if (inFlight) return inFlight
    const boot = this.bootHost(subchatId).finally(() => {
      this.bootingHosts.delete(subchatId)
    })
    this.bootingHosts.set(subchatId, boot)
    return boot
  }

  /**
   * The thread a subchat should boot on, or null for "start a fresh one".
   * Repairs side-question helpers created before hosts forced a fresh thread:
   * those were bound to their main chat's own thread (same working directory),
   * so the panel mirrored the main run and questions queued behind it. Such a
   * binding is dropped along with the mirrored transcript rows.
   */
  private ownThreadId(
    subchat: { id: string; mastraThreadId: string | null },
    chat: { sideOfChatId: string | null }
  ): string | null {
    if (!subchat.mastraThreadId || !chat.sideOfChatId) return subchat.mastraThreadId
    const db = getDb()
    const shared = db
      .select({ id: schema.subchats.id })
      .from(schema.subchats)
      .where(
        and(
          eq(schema.subchats.chatId, chat.sideOfChatId),
          eq(schema.subchats.mastraThreadId, subchat.mastraThreadId)
        )
      )
      .get()
    if (!shared) return subchat.mastraThreadId
    db.update(schema.subchats)
      .set({ mastraThreadId: null })
      .where(eq(schema.subchats.id, subchat.id))
      .run()
    db.delete(schema.messages).where(eq(schema.messages.subchatId, subchat.id)).run()
    // A panel that already loaded the mirrored rows must drop them too.
    this.emitUI(subchat.id, { type: 'messages-reset', messages: [] })
    return null
  }

  private async bootHost(subchatId: string): Promise<HostHandle> {
    const db = getDb()
    const subchat = db.select().from(schema.subchats).where(eq(schema.subchats.id, subchatId)).get()
    if (!subchat) throw new Error(`Subchat not found: ${subchatId}`)
    const chat = db.select().from(schema.chats).where(eq(schema.chats.id, subchat.chatId)).get()
    if (!chat) throw new Error(`Chat not found: ${subchat.chatId}`)
    const project = db
      .select()
      .from(schema.projects)
      .where(eq(schema.projects.id, chat.projectId))
      .get()
    if (!project) throw new Error(`Project not found: ${chat.projectId}`)

    const cwd = this.chatWorkingDir(chat, project.path)
    const settings = await readSettings()
    // Stored ids may predate catalog-id normalization (gateway-prefixed custom
    // provider ids the SDK can't resolve) — normalize before handing to the host.
    // The resulting model_changed event persists the normalized id back.
    const modelId = subchat.modelId
      ? normalizeCustomProviderModelId(subchat.modelId, settings.customProviders ?? [])
      : undefined
    // Custom subagents are read from the project root (where the Agents
    // editor writes .mastracode/agents), not the worktree cwd — unlike
    // custom commands, worktrees shouldn't fork the subagent roster.
    const subagents = await loadSubagentDefinitions(project.path).catch(() => undefined)
    const threadId = this.ownThreadId(subchat, chat)
    const boot: HostBootConfig = {
      cwd,
      threadId: threadId ?? undefined,
      freshThread: !threadId,
      mode: subchat.mode ?? undefined,
      modelId,
      thinkingLevel: subchat.thinkingLevel ?? undefined,
      // Yolo and sandbox settings persist per subchat across boots.
      yolo: subchat.yolo,
      sandbox: { enabled: subchat.fullSandbox, allowNetwork: subchat.sandboxNetwork },
      compression: this.compressionSettings(),
      subagents,
      // Since SDK 1.16 the built-in explore/plan/execute subagents are off
      // unless passed explicitly (the host spreads the SDK's builtinSubagents
      // array); mirror the CLI's opt-in gate (preferences.subagentsEnabled).
      nativeSubagents: settings.preferences?.subagentsEnabled === true,
      coAuthor: this.commitCoAuthor(),
      disabledTools: this.getDisabledTools(),
      // Confidence-marker guidance is default-on; app_settings opt-out.
      confidenceGuidance: this.readAppSetting('confidenceRatings') !== false,
      // Self-verification steering: per-subchat override, global opt-in
      // fallback; the browser flag adds the smoke-test sentence.
      verification: {
        enabled: resolveVerifyWork(subchat.verifyWork, this.readAppSetting('verifyWork')),
        browser: settings.browser?.enabled === true
      },
      knowledgeNotes: this.knowledgeNotesBoot(chat.projectId),
      // Follow-up-marker guidance is default-on; app_settings opt-out.
      followUpSuggestions: this.readAppSetting('followUpSuggestions') !== false
    }

    // MCP OAuth tokens are fingerprinted by projectDir (git toplevel of the
    // host cwd), so a worktree cwd would never see sign-ins made from the
    // project root or Connectors (utility host, cwd=$HOME). Mirror the
    // newest tokens across all of this project's cwds before boot.
    const siblingWorktrees = db
      .select({ worktreePath: schema.chats.worktreePath })
      .from(schema.chats)
      .where(eq(schema.chats.projectId, chat.projectId))
      .all()
      .map((r) => r.worktreePath)
      .filter((p): p is string => !!p)
    await mirrorMcpOAuthTokens([cwd, project.path, os.homedir(), ...siblingWorktrees])

    // Project env plus the chat's own port (YARDARM_PORT / _RANGE_END) so
    // servers the agent starts don't collide with other chats'. User-set
    // values win, and neither source can carry PATH or YARDARM_BOOT.
    const handle = this.spawnHost(
      subchatId,
      boot,
      withChatPortEnv(projectEnvRecord(chat.projectId), chat.id)
    )
    this.hosts.set(subchatId, handle)
    this.emitUI(subchatId, { type: 'status', status: 'starting' })
    await handle.readyPromise
    return handle
  }

  private spawnHost(
    subchatId: string,
    boot: HostBootConfig,
    projectEnv?: Record<string, string>
  ): HostHandle {
    // Downloaded optional language-server packs (src/shared/lsp-packs.ts).
    boot = { ...boot, lspServersDir: path.join(app.getPath('userData'), 'lsp-servers') }
    if (app.isPackaged) {
      // Use the vendored runtime (Resources/agent-runtime) instead of the
      // walker-bundled node_modules; see scripts/build-agent-runtime.mjs.
      boot = { ...boot, agentRuntimePath: path.join(process.resourcesPath, 'agent-runtime') }
    }
    const proc = utilityProcess.fork(HOST_ENTRY, [], {
      serviceName: `yardarm-agent-${subchatId}`,
      stdio: 'pipe',
      // Long agent sessions accumulate large in-memory histories; raise the
      // default V8 old-space ceiling so hosts don't OOM mid-run.
      execArgv: ['--max-old-space-size=8192'],
      env: {
        ...process.env,
        // Login-shell PATH so hosts can spawn user-installed tools (language
        // servers, gh, ...) — packaged apps inherit the bare launchd PATH.
        PATH: getLoginPath() ?? process.env.PATH,
        // Provider keys referenced by env var (Settings → API Keys) plus
        // auto-detected standard vars from the login shell — named vars only.
        ...this.buildProviderKeyEnv(),
        // Per-project env vars (Project Settings → Environment). After the
        // provider keys so explicit project values win; projectEnvRecord
        // drops PATH and YARDARM_BOOT so the app-controlled values hold.
        ...projectEnv,
        YARDARM_BOOT: JSON.stringify(boot)
      }
    })

    let readyResolve!: () => void
    let readyReject!: (err: Error) => void
    const readyPromise = new Promise<void>((resolve, reject) => {
      readyResolve = resolve
      readyReject = reject
    })
    // Avoid unhandled rejection if nobody awaits before failure.
    readyPromise.catch(() => {})

    // Streaming deltas arrive far faster than the renderer needs; coalesce
    // full-message upserts per message id before they cross IPC.
    const throttle = createUpsertThrottle((ev) => this.emitUI(subchatId, ev))
    const translator = new EventTranslator({
      emit: (ev) => {
        throttle.emit(ev)
        // Auto-continue bookkeeping: what the current run did, and whether a
        // goal (whose judge owns continuation) is active.
        if (ev.type === 'run-started') {
          this.roundToolCalls.set(subchatId, new Set())
        } else if (ev.type === 'message-upsert' && ev.message.role === 'assistant') {
          const seen = this.roundToolCalls.get(subchatId)
          if (seen) {
            for (const part of ev.message.parts) {
              if (part.type === 'tool-call') seen.add(part.toolCallId)
            }
          }
        } else if (ev.type === 'goal-update') {
          this.noteGoalStatus(subchatId, ev.goal.status)
        } else if (ev.type === 'suspension-request') {
          this.maybeAutoApproveResubmittedPlan(subchatId, ev.suspension)
        }
        // A resolved approval/suspension unblocks held IDE-edit notes — the
        // host declined to signal past that gate, so retry now.
        if (
          (ev.type === 'approval-resolved' || ev.type === 'suspension-resolved') &&
          this.hasPendingIdeEdits(subchatId)
        ) {
          this.scheduleIdeNoteDelivery(subchatId)
        }
        // Runs after onRunStateChanged(false) — if a stall recovery or a
        // queued prompt already dispatched, awaitingRunStart makes this skip.
        if (ev.type === 'run-finished') {
          this.maybeTasksContinue(subchatId, ev.reason)
        }
      },
      persistMessage: (m, final) => this.persistMessage(subchatId, m, final),
      onThreadChanged: (threadId) => {
        handle.meta.threadId = threadId
        getDb()
          .update(schema.subchats)
          .set({ mastraThreadId: threadId })
          .where(eq(schema.subchats.id, subchatId))
          .run()
      },
      onMetaChanged: (meta) => {
        Object.assign(handle.meta, meta)
        const updates: Record<string, unknown> = {}
        if (meta.mode !== undefined) updates.mode = meta.mode
        if (meta.modelId !== undefined) updates.modelId = meta.modelId
        if (meta.thinkingLevel !== undefined) updates.thinkingLevel = meta.thinkingLevel
        if (meta.yolo !== undefined) updates.yolo = meta.yolo
        if (Object.keys(updates).length > 0) {
          getDb()
            .update(schema.subchats)
            .set(updates)
            .where(eq(schema.subchats.id, subchatId))
            .run()
        }
      },
      onRunStateChanged: (running) => {
        // agent_start confirms the dispatched queue item took; agent_end on
        // an error path (no agent_start) must also release the lock.
        this.awaitingRunStart.delete(subchatId)
        if (!running) {
          // Auto-continue first: if it dispatches, it holds awaitingRunStart
          // and the flush guard below skips (same lock discipline as flushes).
          this.maybeAutoContinue(subchatId)
          this.maybeFlushQueue(subchatId)
        } else {
          // IDE edits saved during the awaitingRunStart gap (or while an
          // approval was parked) couldn't be delivered — push them onto the
          // now-live run. No-op when the tracker is empty.
          this.scheduleIdeNoteDelivery(subchatId)
        }
      },
      onAgentError: (text) => {
        const reason = isPrefillError(text) ? 'prefill' : isStallError(text) ? 'stall' : null
        if (!reason) return false
        const retried = reason === 'prefill' ? this.prefillRetried : this.stallRetried
        if (retried.has(subchatId)) return false
        this.autoRetryPending.set(subchatId, reason)
        // Errors emitted outside a run get no agent_end; recover directly,
        // deferred so we never send from inside translator.handle. (Stall
        // errors arrive mid-run — the host aborts right after — so their
        // recovery dispatches from the run-end callback instead.)
        if (!this.isRunning(subchatId)) {
          queueMicrotask(() => this.maybeAutoContinue(subchatId))
        }
        return true
      },
      onGoalEvaluation: (goal) => {
        // Persist each judge verdict as history (best-effort).
        try {
          const row = getDb()
            .select({ chatId: schema.subchats.chatId })
            .from(schema.subchats)
            .where(eq(schema.subchats.id, subchatId))
            .get()
          if (!row) return
          getDb()
            .insert(schema.goalEvaluations)
            .values({
              id: randomUUID(),
              subchatId,
              chatId: row.chatId,
              objective: goal.objective,
              iteration: goal.iteration,
              maxRuns: goal.maxRuns,
              passed: goal.passed,
              status: goal.status,
              reason: goal.reason ?? null,
              pausedReason: goal.pausedReason ?? null,
              createdAt: Date.now()
            })
            .run()
        } catch {}
      },
      onUserMessage: (m) => {
        // Echo of our own send → already recorded at send time; skip.
        if (this.consumeSentPrompt(subchatId, m.text)) return
        this.recordExternalUserMessage(subchatId, m)
      }
    })
    translator.seed(this.loadMessages(subchatId))

    const handle: HostHandle = {
      proc,
      subchatId,
      status: 'starting',
      translator,
      pending: new Map(),
      meta: {},
      readyPromise,
      readyResolve,
      readyReject,
      killed: false
    }

    proc.stdout?.on('data', (d: Buffer) => {
      console.log(`[agent-host ${subchatId}]`, d.toString().trimEnd())
    })
    proc.stderr?.on('data', (d: Buffer) => {
      console.error(`[agent-host ${subchatId}]`, d.toString().trimEnd())
    })

    // Compression savings are cumulative per host lifetime — one DB row per
    // lifetime, upserted with the latest figure (Analytics sums the rows).
    const compressionRowId = randomUUID()

    proc.on('message', (raw: unknown) => {
      const msg = raw as HostMessage
      switch (msg.t) {
        case 'ready': {
          this.lastBootError = null
          handle.status = 'ready'
          const bootState = (msg.state as Record<string, unknown> | undefined) ?? {}
          handle.meta = {
            threadId: msg.threadId ?? undefined,
            mode: msg.mode,
            modelId: msg.modelId,
            yolo: bootState.yolo as boolean | undefined,
            thinkingLevel: bootState.thinkingLevel as string | undefined,
            // Host-synthesized isolation status (see agent-host.ts ready).
            fullSandbox: bootState.fullSandbox as boolean | undefined,
            sandboxNetwork: bootState.sandboxNetwork as boolean | undefined,
            isolationAvailable: bootState.isolationAvailable as boolean | undefined,
            sandboxError: bootState.sandboxError as string | undefined,
            // Host-synthesized compression status (see agent-host.ts ready).
            compressionEnabled: bootState.compressionEnabled as boolean | undefined,
            compressionSaved: bootState.compressionSaved as number | undefined
          }
          // Fail visible: boot-time isolation failed — flip the persisted
          // toggle off so the UI never claims a sandbox that isn't active.
          if (boot.sandbox?.enabled && bootState.fullSandbox === false) {
            getDb()
              .update(schema.subchats)
              .set({ fullSandbox: false })
              .where(eq(schema.subchats.id, subchatId))
              .run()
          }
          {
            // Seed the task list from boot state so the panel reflects
            // existing tasks before the next task_updated event.
            const bootTasks = (msg.state as Record<string, unknown> | undefined)?.tasks
            if (Array.isArray(bootTasks)) handle.translator.tasks = bootTasks as TaskItem[]
          }
          if (msg.threadId) {
            getDb()
              .update(schema.subchats)
              .set({ mastraThreadId: msg.threadId })
              .where(eq(schema.subchats.id, subchatId))
              .run()
          }
          this.emitUI(subchatId, { type: 'status', status: 'ready' })
          this.emitUI(subchatId, { type: 'session-meta', meta: { ...handle.meta } })
          handle.readyResolve()
          // Edits saved while no host was live (including pending_ide_edits
          // persisted across an app restart) can be delivered now — the
          // host's idle path writes them into the thread's memory.
          if (this.hasPendingIdeEdits(subchatId)) this.scheduleIdeNoteDelivery(subchatId)
          break
        }
        case 'boot-error':
          this.lastBootError = msg.error
          handle.status = 'error'
          this.emitUI(subchatId, { type: 'status', status: 'error', error: msg.error })
          handle.readyReject(new Error(msg.error))
          break
        case 'event':
          try {
            handle.translator.handle(msg.ev as AgentControllerEventLike)
          } catch (err) {
            console.error(`[agent ${subchatId}] translator error`, err)
          }
          break
        case 'response': {
          const req = handle.pending.get(msg.reqId)
          if (req) {
            handle.pending.delete(msg.reqId)
            clearTimeout(req.timer)
            if (msg.ok) req.resolve(msg.data)
            else req.reject(new Error(msg.error ?? 'Agent host request failed'))
          }
          break
        }
        case 'resize-image': {
          const resized = resizeImageForModel(Buffer.from(msg.data, 'base64'), msg.maxEdge)
          this.sendCommand(handle, {
            t: 'resizeImageResult',
            reqId: msg.reqId,
            data: resized?.data.toString('base64'),
            mediaType: resized?.mediaType
          })
          break
        }
        case 'image-guard': {
          const parts: string[] = []
          if (msg.resized > 0) {
            parts.push(
              `${msg.resized} oversized image${msg.resized === 1 ? ' was' : 's were'} downscaled to fit the model's size limit`
            )
          }
          if (msg.dropped > 0) {
            parts.push(
              `${msg.dropped} image${msg.dropped === 1 ? '' : 's'} could not be downscaled and ${msg.dropped === 1 ? 'was' : 'were'} left out (the agent was told why)`
            )
          }
          if (parts.length > 0) this.insertMarker(subchatId, `${parts.join('; ')}.`)
          break
        }
        case 'compression-stats':
          handle.meta.compressionSaved = msg.tokensSaved
          if (msg.tokensSaved > 0) {
            try {
              getDb()
                .insert(schema.compressionEvents)
                .values({
                  id: compressionRowId,
                  subchatId,
                  tokensSaved: msg.tokensSaved,
                  createdAt: Date.now()
                })
                .onConflictDoUpdate({
                  target: schema.compressionEvents.id,
                  set: { tokensSaved: msg.tokensSaved }
                })
                .run()
            } catch {}
          }
          this.emitUI(subchatId, {
            type: 'session-meta',
            meta: { compressionSaved: msg.tokensSaved }
          })
          break
        case 'oauth-status':
          this.relayOauthStatus({
            flowId: msg.reqId,
            kind: msg.kind,
            url: msg.url,
            instructions: msg.instructions,
            message: msg.message,
            placeholder: msg.placeholder
          })
          break
        case 'mcp-auth-url':
          this.relayMcpAuthUrl({ subchatId, serverName: msg.serverName, url: msg.url })
          break
        case 'github-plugins-updated':
          this.notifyGithubPluginsUpdated(subchatId, msg.names)
          break
        case 'log':
          console.log(`[agent-host ${subchatId}]`, msg.msg)
          break
      }
    })

    proc.on('exit', (code) => {
      handle.killed = true
      handle.status = 'stopped'
      // No auto-flush on host death (avoids crash-respawn loops); the queue
      // stays intact and resumes via the sendOrQueue idle kick.
      this.awaitingRunStart.delete(subchatId)
      this.autoRetryPending.delete(subchatId)
      this.sentPromptEchoes.delete(subchatId)
      throttle.dispose()
      this.writeBuffer.flush(subchatId)
      for (const [, req] of handle.pending) {
        clearTimeout(req.timer)
        req.reject(new Error('Agent host exited'))
      }
      handle.pending.clear()
      if (this.hosts.get(subchatId) === handle) this.hosts.delete(subchatId)
      handle.readyReject(new Error(`Agent host exited with code ${code}`))
      this.emitUI(subchatId, { type: 'status', status: 'stopped' })
      if (handle.translator.running) {
        this.emitUI(subchatId, { type: 'run-finished', reason: 'error' })
        this.emitUI(subchatId, {
          type: 'info',
          level: 'error',
          text: `Agent process exited unexpectedly (code ${code}).`
        })
      }
    })

    return handle
  }

  /**
   * Fire-and-forget write to a host. Silently drops commands to a dead
   * process: the killed flag is set in the async exit handler, and the
   * try/catch covers the window where the OS process is gone but the exit
   * event hasn't been delivered yet (postMessage throws then).
   */
  private sendCommand(handle: HostHandle, cmd: HostCommand): void {
    if (handle.killed) return
    if (cmd.t === 'send') this.noteSentPrompt(handle.subchatId, cmd.text)
    try {
      handle.proc.postMessage(cmd)
    } catch {
      // Host died between the killed check and the write.
    }
  }

  /** Remember a prompt we sent so its run-stream echo can be deduped. */
  private noteSentPrompt(subchatId: string, text: string): void {
    let list = this.sentPromptEchoes.get(subchatId)
    if (!list) {
      list = []
      this.sentPromptEchoes.set(subchatId, list)
    }
    list.push(text.trim())
    if (list.length > SENT_PROMPT_ECHO_LIMIT) list.splice(0, list.length - SENT_PROMPT_ECHO_LIMIT)
  }

  /** True (and consumes the entry) when the echoed text matches an own send. */
  private consumeSentPrompt(subchatId: string, text: string): boolean {
    const list = this.sentPromptEchoes.get(subchatId)
    if (!list) return false
    const idx = list.indexOf(text.trim())
    if (idx === -1) return false
    list.splice(idx, 1)
    return true
  }

  private request<T>(
    handle: HostHandle,
    cmd: HostCommand & { reqId: string },
    timeoutMs: number = REQUEST_TIMEOUT_MS
  ): Promise<T> {
    if (handle.killed) return Promise.reject(new Error('Agent host is not running'))
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        handle.pending.delete(cmd.reqId)
        reject(new Error(`Agent host request timed out: ${cmd.t}`))
      }, timeoutMs)
      handle.pending.set(cmd.reqId, {
        resolve: resolve as (data: unknown) => void,
        reject,
        timer
      })
      try {
        handle.proc.postMessage(cmd)
      } catch (err) {
        // Reject now instead of leaking the timer until the 30s timeout.
        clearTimeout(timer)
        handle.pending.delete(cmd.reqId)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  // ---- Public command surface -------------------------------------------

  /** Persist + broadcast a user message and touch the chat's updatedAt. */
  private recordUserMessage(
    subchatId: string,
    text: string,
    checkpointRef?: string,
    marker?: boolean
  ): void {
    const userMessage: StoredMessage = {
      id: randomUUID(),
      role: 'user',
      parts: [{ type: 'text', text, ...(marker ? { marker: true } : {}) }],
      checkpointRef: checkpointRef ?? null,
      createdAt: Date.now()
    }
    this.persistMessage(subchatId, userMessage, true)
    this.emitUI(subchatId, { type: 'message-upsert', message: userMessage })
    this.touchChat(subchatId)
  }

  /** Bump the owning chat's updatedAt so sidebar ordering reflects activity. */
  private touchChat(subchatId: string): void {
    const db = getDb()
    const subchat = db
      .select({ chatId: schema.subchats.chatId })
      .from(schema.subchats)
      .where(eq(schema.subchats.id, subchatId))
      .get()
    if (subchat) {
      db.update(schema.chats)
        .set({ updatedAt: Date.now() })
        .where(eq(schema.chats.id, subchat.chatId))
        .run()
    }
  }

  /**
   * Persist + broadcast a user prompt that originated outside this app (e.g.
   * typed in the CLI) and arrived as a run-stream echo. Keyed by the echo's
   * signal id so replays upsert instead of duplicating.
   */
  private recordExternalUserMessage(
    subchatId: string,
    m: { id: string; text: string; createdAt: number }
  ): void {
    const userMessage: StoredMessage = {
      id: m.id,
      role: 'user',
      parts: [{ type: 'text', text: m.text }],
      checkpointRef: null,
      createdAt: m.createdAt
    }
    this.persistMessage(subchatId, userMessage, true)
    this.emitUI(subchatId, { type: 'message-upsert', message: userMessage })
    this.touchChat(subchatId)
  }

  /**
   * One-time note (e.g. rollback) appended to the next model-bound prompt as
   * a `<system-reminder>` suffix. Appended — never prepended — because the
   * SDK treats a user message whose first text starts with `<system-reminder`
   * as a reminder and filters it from later recalls, which would erase the
   * user's actual prompt from agent memory.
   */
  private consumePendingNote(subchatId: string): string {
    const db = getDb()
    const row = db
      .select({ pendingNote: schema.subchats.pendingNote })
      .from(schema.subchats)
      .where(eq(schema.subchats.id, subchatId))
      .get()
    if (!row?.pendingNote) return ''
    db.update(schema.subchats)
      .set({ pendingNote: null })
      .where(eq(schema.subchats.id, subchatId))
      .run()
    return `\n\n<system-reminder>\n${row.pendingNote}\n</system-reminder>`
  }

  /**
   * Record a user IDE edit for every subchat whose working directory is the
   * saved file's root — a chat's worktree, or the project path shared by all
   * non-worktree chats. Recipients are derived here (not from the renderer's
   * selected chat) so no chat on that root misses the edit, and the pending
   * paths live in the DB so they survive app restarts. Delivered onto the
   * active run as a system-reminder signal (debounced) when the agent is
   * running, otherwise held and appended as a `<system-reminder>` suffix on
   * the subchat's next prompt — never by starting a run of its own.
   */
  noteIdeEditForRoot(root: string, filePath: string): void {
    const db = getDb()
    const rows = db
      .select({ id: schema.subchats.id })
      .from(schema.subchats)
      .innerJoin(schema.chats, eq(schema.subchats.chatId, schema.chats.id))
      .innerJoin(schema.projects, eq(schema.chats.projectId, schema.projects.id))
      .where(
        or(
          eq(schema.chats.worktreePath, root),
          // Side-question helpers have no worktree but don't run at the
          // project root either — they never receive IDE-edit notes.
          and(
            isNull(schema.chats.worktreePath),
            isNull(schema.chats.sideOfChatId),
            eq(schema.projects.path, root)
          )
        )
      )
      .all()
    if (rows.length) {
      this.addIdeEdits(
        rows.map((r) => r.id),
        filePath
      )
      for (const r of rows) this.scheduleIdeNoteDelivery(r.id)
    }
  }

  /** Add one edited path to each subchat's persisted pending set (deduped). */
  private addIdeEdits(subchatIds: string[], filePath: string): void {
    const db = getDb()
    for (const id of subchatIds) {
      const row = db
        .select({ pendingIdeEdits: schema.subchats.pendingIdeEdits })
        .from(schema.subchats)
        .where(eq(schema.subchats.id, id))
        .get()
      if (!row) continue
      db.update(schema.subchats)
        .set({ pendingIdeEdits: addIdeEditPath(row.pendingIdeEdits, filePath) })
        .where(eq(schema.subchats.id, id))
        .run()
    }
  }

  /** Take (and clear) a subchat's persisted pending IDE-edit paths, sorted. */
  private drainIdeEdits(subchatId: string): string[] {
    const db = getDb()
    const row = db
      .select({ pendingIdeEdits: schema.subchats.pendingIdeEdits })
      .from(schema.subchats)
      .where(eq(schema.subchats.id, subchatId))
      .get()
    const paths = parseIdeEditPaths(row?.pendingIdeEdits ?? null)
    if (paths.length) {
      db.update(schema.subchats)
        .set({ pendingIdeEdits: null })
        .where(eq(schema.subchats.id, subchatId))
        .run()
    }
    return paths
  }

  /** Whether any undelivered IDE edits are pending for a subchat. */
  private hasPendingIdeEdits(subchatId: string): boolean {
    const db = getDb()
    const row = db
      .select({ pendingIdeEdits: schema.subchats.pendingIdeEdits })
      .from(schema.subchats)
      .where(eq(schema.subchats.id, subchatId))
      .get()
    return parseIdeEditPaths(row?.pendingIdeEdits ?? null).length > 0
  }

  /** Stop pending IDE-note delivery for a subchat (chat/project deletion — the DB row cascades). */
  clearIdeEdits(subchatId: string): void {
    this.clearIdeNoteTimer(subchatId)
  }

  /** (Re)start the delivery debounce so rapid saves coalesce into one note. */
  private scheduleIdeNoteDelivery(subchatId: string): void {
    const existing = this.ideNoteTimers.get(subchatId)
    if (existing) clearTimeout(existing)
    this.ideNoteTimers.set(
      subchatId,
      setTimeout(() => {
        this.ideNoteTimers.delete(subchatId)
        void this.deliverIdeEditsNow(subchatId)
      }, IDE_NOTE_DEBOUNCE_MS)
    )
  }

  private clearIdeNoteTimer(subchatId: string): void {
    const timer = this.ideNoteTimers.get(subchatId)
    if (timer) {
      clearTimeout(timer)
      this.ideNoteTimers.delete(subchatId)
    }
  }

  /**
   * Deliver pending IDE-edit notes to a live host. The host is the sole
   * authority on the delivery mode: mid-run it signals onto the active run,
   * idle with a bound thread it persists the note into the thread's memory
   * (never starting a run), and it holds the note back around parked
   * approvals/suspensions/aborts (its live displayState knows — the
   * translator's mirror must NOT be consulted here, because suspension
   * entries deliberately outlive run end and would permanently gate
   * delivery). Held/failed notes are re-added and retried when the gate
   * resolves, or ride the next prompt's suffix (fresh chats with no thread).
   */
  private async deliverIdeEditsNow(subchatId: string): Promise<void> {
    const host = this.hosts.get(subchatId)
    if (!host || host.killed || host.status !== 'ready') return
    const paths = this.drainIdeEdits(subchatId)
    if (paths.length === 0) return
    try {
      const res = await this.request<IdeNoteResult>(host, {
        t: 'ideNote',
        reqId: randomUUID(),
        text: formatIdeEditNote(paths)
      })
      if (res.delivered) {
        console.log(`[agent ${subchatId}] ide-note ${res.mode ?? 'delivered'}: ${paths.join(', ')}`)
        this.insertMarker(subchatId, `Told the agent about IDE edits: ${paths.join(', ')}`)
      } else {
        console.log(`[agent ${subchatId}] ide-note held (${res.reason ?? 'unknown'}), will retry`)
        for (const p of paths) this.addIdeEdits([subchatId], p)
      }
    } catch (err) {
      console.error(`[agent ${subchatId}] ide-note delivery failed, re-queued`, err)
      for (const p of paths) this.addIdeEdits([subchatId], p)
    }
  }

  /**
   * Send a prompt to the agent. `displayText` (when set) is what the
   * transcript stores/shows — e.g. `/cmd args` — while `content` is the
   * expanded prompt actually sent to the model.
   */
  async sendMessage(
    subchatId: string,
    content: string,
    checkpointRef?: string,
    displayText?: string,
    files?: FileAttachment[],
    displayKind?: 'marker'
  ): Promise<void> {
    const handle = await this.ensureHost(subchatId)
    await this.clearFinishedGoal(subchatId, handle)
    if (displayKind !== 'marker') await this.pausePlanGoalWhilePlanning(subchatId, handle)
    const attachmentNote = files?.length
      ? `\n\n[${files.length} file${files.length === 1 ? '' : 's'} attached]`
      : ''
    const noteSuffix = this.consumePendingNote(subchatId)
    const idePaths = this.drainIdeEdits(subchatId)
    const ideNote = formatIdeEditNote(idePaths)
    const ideSuffix = ideNote ? `\n\n<system-reminder>\n${ideNote}\n</system-reminder>` : ''
    // Trigger-matched knowledge notes ride the send as a system reminder.
    // Marker sends (scheduled runs, reviews, drafts) are app-generated prompts
    // and must not drag notes in.
    const triggered =
      displayKind === 'marker' ? [] : this.matchKnowledgeTriggers(subchatId, displayText ?? content)
    const triggerNote = formatTriggeredNotes(triggered)
    const triggerSuffix = triggerNote
      ? `\n\n<system-reminder>\n${triggerNote}\n</system-reminder>`
      : ''
    // Each real send re-arms one auto-recovery of each kind and the full
    // tasks auto-continue budget.
    this.prefillRetried.delete(subchatId)
    this.stallRetried.delete(subchatId)
    this.tasksContinueRounds.delete(subchatId)
    this.tasksContinueFingerprint.delete(subchatId)
    this.tasksContinueStalled.delete(subchatId)
    this.recordUserMessage(
      subchatId,
      (displayText ?? content) + attachmentNote,
      checkpointRef,
      displayKind === 'marker'
    )
    if (idePaths.length) {
      this.insertMarker(subchatId, `Told the agent about IDE edits: ${idePaths.join(', ')}`)
    }
    if (triggered.length) {
      this.insertMarker(
        subchatId,
        `Injected knowledge notes: ${triggered.map((n) => n.title).join(', ')}`
      )
    }
    this.sendCommand(handle, {
      t: 'send',
      text: content + noteSuffix + ideSuffix + triggerSuffix,
      files
    })
  }

  // ---- Prompt queue (send-while-running) ----------------------------------

  /**
   * Where a chat's agent runs: its own worktree, else the project root. A
   * side-question helper chat (chats.side_of_chat_id) has no worktree of its
   * own and runs in the working directory of the chat it answers about.
   */
  private chatWorkingDir(
    chat: { worktreePath: string | null; sideOfChatId: string | null },
    projectPath: string
  ): string {
    if (chat.worktreePath) return chat.worktreePath
    if (chat.sideOfChatId) {
      const parent = getDb()
        .select({ worktreePath: schema.chats.worktreePath })
        .from(schema.chats)
        .where(eq(schema.chats.id, chat.sideOfChatId))
        .get()
      if (parent?.worktreePath && existsSync(parent.worktreePath)) return parent.worktreePath
    }
    return projectPath
  }

  /**
   * Save attachments into the subchat's working directory and return the note
   * that tells the agent where they are (null when nothing could be saved).
   */
  async saveAttachments(subchatId: string, files: FileAttachment[]): Promise<string | null> {
    try {
      const dirs = this.subchatDirs(subchatId)
      if (!dirs || !existsSync(dirs.cwd)) return null
      return attachmentNote(await saveAttachments(dirs.cwd, files))
    } catch {
      return null
    }
  }

  /** Working directory for a subchat and whether it is a side-question helper. */
  private subchatDirs(subchatId: string): { cwd: string; sideHelper: boolean } | null {
    const db = getDb()
    const subchat = db
      .select({ chatId: schema.subchats.chatId })
      .from(schema.subchats)
      .where(eq(schema.subchats.id, subchatId))
      .get()
    if (!subchat) return null
    const chat = db
      .select({
        worktreePath: schema.chats.worktreePath,
        projectId: schema.chats.projectId,
        sideOfChatId: schema.chats.sideOfChatId
      })
      .from(schema.chats)
      .where(eq(schema.chats.id, subchat.chatId))
      .get()
    if (!chat) return null
    const project = db
      .select({ path: schema.projects.path })
      .from(schema.projects)
      .where(eq(schema.projects.id, chat.projectId))
      .get()
    if (!project) return null
    return { cwd: this.chatWorkingDir(chat, project.path), sideHelper: !!chat.sideOfChatId }
  }

  /** Rollback checkpoint captured at actual send time (not enqueue time). */
  private async captureSendCheckpoint(subchatId: string): Promise<string | undefined> {
    const dirs = this.subchatDirs(subchatId)
    // Side-question helpers are read-only and share the main chat's working
    // directory — they never snapshot it.
    if (!dirs || dirs.sideHelper) return undefined
    return (await captureCheckpoint(dirs.cwd)) ?? undefined
  }

  private emitQueuedPrompts(subchatId: string): void {
    this.emitUI(subchatId, { type: 'queued-prompts', items: this.promptQueue.list(subchatId) })
  }

  /**
   * Send a prompt, or queue it when a run is active (or other prompts are
   * already waiting — FIFO order is preserved even after a host crash). The
   * main process is authoritative here so a stale `running` in the renderer
   * can't misroute a prompt.
   */
  async sendOrQueue(
    subchatId: string,
    content: string,
    files?: FileAttachment[],
    displayText?: string,
    displayKind?: 'marker'
  ): Promise<void> {
    const busy =
      this.isRunning(subchatId) ||
      this.awaitingRunStart.has(subchatId) ||
      this.dispatchingDirect.has(subchatId) ||
      this.promptQueue.size(subchatId) > 0
    if (!busy) {
      // Taken synchronously: a second caller (double submit, remote prompt,
      // schedule tick) arriving during the awaits below queues instead.
      this.dispatchingDirect.add(subchatId)
      try {
        const checkpointRef = await this.captureSendCheckpoint(subchatId)
        await this.sendMessage(subchatId, content, checkpointRef, displayText, files, displayKind)
      } finally {
        this.dispatchingDirect.delete(subchatId)
      }
      return
    }
    this.promptQueue.enqueue(subchatId, content, files, displayText, displayKind)
    this.emitQueuedPrompts(subchatId)
    // Idle kick: if the queue was stranded (host crash, failed flush), this
    // enqueue is the moment it resumes — head first, order preserved.
    this.maybeFlushQueue(subchatId)
  }

  /**
   * "Send now": deliver a prompt onto the ACTIVE run so the agent reads it at
   * its next step, instead of waiting for the run to finish. Either an
   * already-queued prompt (`queuedId`, removed from the queue on delivery) or
   * fresh composer text. Never used while a tool approval or question is
   * pending — the SDK declines a parked approval when a user message arrives
   * — and never starts a run: when nothing is running a queued item simply
   * stays queued and composer text takes the normal send-or-queue path
   * (`queued: true`). The host re-checks every gate against its live session
   * state in the same tick as the send.
   */
  async sendNow(
    subchatId: string,
    input:
      { queuedId: string } | { content: string; files?: FileAttachment[]; displayText?: string }
  ): Promise<SteerResult & { queued?: boolean }> {
    const fallback = async (
      reason: SteerHoldReason
    ): Promise<SteerResult & { queued?: boolean }> => {
      if ('queuedId' in input) return { delivered: false, reason }
      await this.sendOrQueue(subchatId, input.content, input.files, input.displayText)
      return { delivered: false, reason, queued: true }
    }
    const host = this.hosts.get(subchatId)
    if (!host || host.killed || host.status !== 'ready' || !host.translator.running) {
      return fallback('idle')
    }
    if (host.translator.pendingApprovals.size > 0) return fallback('approval')

    // Take a queued item out first so a run ending mid-request can't also
    // flush it; it goes back to its old position if delivery is refused.
    const taken = 'queuedId' in input ? this.promptQueue.take(subchatId, input.queuedId) : null
    if ('queuedId' in input && !taken) return { delivered: false, reason: 'idle' }
    const text = taken ? taken.item.text : (input as { content: string }).content
    const files = taken ? taken.item.files : (input as { files?: FileAttachment[] }).files
    const displayText = taken
      ? taken.item.displayText
      : (input as { displayText?: string }).displayText
    const marker = taken?.item.displayKind === 'marker'
    const putBack = (): void => {
      if (taken) {
        this.promptQueue.insertAt(subchatId, taken.index, taken.item)
        this.emitQueuedPrompts(subchatId)
      }
    }
    if (taken) this.emitQueuedPrompts(subchatId)

    // Registered before the request so the run-stream echo of this message is
    // recognized as our own send (and not recorded twice).
    this.noteSentPrompt(subchatId, text)
    let res: SteerResult
    try {
      res = await this.request<SteerResult>(host, {
        t: 'steer',
        reqId: randomUUID(),
        text,
        files
      })
    } catch (err) {
      this.consumeSentPrompt(subchatId, text)
      putBack()
      throw err
    }
    if (!res.delivered) {
      this.consumeSentPrompt(subchatId, text)
      putBack()
      return taken ? res : fallback(res.reason ?? 'idle')
    }
    // A real user send: re-arm the per-prompt recovery and auto-continue budgets.
    this.prefillRetried.delete(subchatId)
    this.stallRetried.delete(subchatId)
    this.tasksContinueRounds.delete(subchatId)
    this.tasksContinueFingerprint.delete(subchatId)
    this.tasksContinueStalled.delete(subchatId)
    const attachmentNote = files?.length
      ? `\n\n[${files.length} file${files.length === 1 ? '' : 's'} attached]`
      : ''
    // No rollback checkpoint: the worktree is mid-edit by the running turn.
    this.recordUserMessage(subchatId, (displayText ?? text) + attachmentNote, undefined, marker)
    this.insertMarker(
      subchatId,
      'Sent to the running agent mid-run — it reads this at its next step'
    )
    return { delivered: true }
  }

  dismissQueuedPrompt(subchatId: string, id: string): void {
    if (this.promptQueue.dismiss(subchatId, id)) this.emitQueuedPrompts(subchatId)
  }

  /** Edit a queued prompt's text before it sends (no-op if already flushed or expanded). */
  editQueuedPrompt(subchatId: string, id: string, text: string): void {
    if (this.promptQueue.edit(subchatId, id, text)) this.emitQueuedPrompts(subchatId)
  }

  /** Move a queued prompt before another (or to the end when beforeId is omitted). */
  reorderQueuedPrompt(subchatId: string, id: string, beforeId?: string): void {
    if (this.promptQueue.reorder(subchatId, id, beforeId)) this.emitQueuedPrompts(subchatId)
  }

  /** Renderer-safe queue snapshot, for stream seeding. */
  queuedPrompts(subchatId: string): QueuedPromptInfo[] {
    return this.promptQueue.list(subchatId)
  }

  /**
   * Flush the next queued prompt if the subchat is idle. Never flushes while
   * a suspension (ask_user / plan approval) is pending — sending steers into
   * the gate and force-declines it. The awaitingRunStart lock is taken
   * synchronously so duplicate agent_end events can't double-send.
   */
  private maybeFlushQueue(subchatId: string): void {
    if (this.promptQueue.size(subchatId) === 0) return
    if (this.isRunning(subchatId) || this.awaitingRunStart.has(subchatId)) return
    const pendingSuspensions = this.hosts.get(subchatId)?.translator.pendingSuspensions
    if (pendingSuspensions && pendingSuspensions.size > 0) return
    const item = this.promptQueue.shift(subchatId)
    if (!item) return
    this.awaitingRunStart.add(subchatId)
    this.emitQueuedPrompts(subchatId)
    // Deferred so a flush triggered from inside translator.handle never
    // interleaves with the event currently being processed.
    void (async () => {
      const checkpointRef = await this.captureSendCheckpoint(subchatId)
      await this.sendMessage(
        subchatId,
        item.text,
        checkpointRef,
        item.displayText,
        item.files,
        item.displayKind
      )
    })().catch((err: unknown) => {
      this.awaitingRunStart.delete(subchatId)
      this.promptQueue.unshift(subchatId, item)
      this.emitQueuedPrompts(subchatId)
      this.emitUI(subchatId, {
        type: 'info',
        level: 'error',
        text: `Failed to send queued message: ${err instanceof Error ? err.message : String(err)}`
      })
    })
  }

  /**
   * One-shot recovery from a recoverable run failure — a provider "assistant
   * message prefill" rejection, or a stall-watchdog abort (a tool call or the
   * model went completely silent and the host stopped the run): send a hidden
   * continue message so the run resumes without waiting on the user. The
   * `<system-reminder>` prefix makes the SDK filter it from later recalls, so
   * no fake user turn pollutes agent memory — and no user bubble is recorded;
   * the translator's info line is the transcript record. Skipped when queued
   * prompts exist (the queued user prompt resumes the run by itself) and
   * while suspensions are pending (same rule as the prompt queue).
   */
  private maybeAutoContinue(subchatId: string): void {
    const reason = this.autoRetryPending.get(subchatId)
    if (!reason) return
    if (this.isRunning(subchatId) || this.awaitingRunStart.has(subchatId)) return
    this.autoRetryPending.delete(subchatId)
    if (this.promptQueue.size(subchatId) > 0) return
    const handle = this.hosts.get(subchatId)
    if (!handle || handle.killed) return
    if (handle.translator.pendingSuspensions.size > 0) return
    ;(reason === 'prefill' ? this.prefillRetried : this.stallRetried).add(subchatId)
    this.awaitingRunStart.add(subchatId)
    this.sendCommand(handle, {
      t: 'send',
      text:
        reason === 'prefill'
          ? '<system-reminder>\nThe previous model call failed because this provider cannot ' +
            'resume an assistant reply (assistant message prefill). Continue from where you ' +
            'left off.\n</system-reminder>'
          : '<system-reminder>\nThe previous run was aborted because a tool call or model ' +
            'response produced no output for a long time and looked stalled. Continue the ' +
            'task from where it left off. If a command may run for a long time or could wait ' +
            'for input, re-run it with a timeout or in the background instead of repeating ' +
            'it as-is.\n</system-reminder>'
    })
  }

  /**
   * Tasks auto-continue (opt-in): when a run ends normally but the agent's
   * task list still has unfinished items — and nothing is waiting on the
   * user — send a hidden continue so long task lists keep moving without the
   * user queueing "continue" prompts by hand. Gated strictly on a 'complete'
   * run end, so manual stops ('aborted'), errors, stall aborts, and ask_user
   * gates ('suspended') never trigger it. Budgeted per user prompt and
   * stopped when a round makes no task progress, so it can never loop
   * forever. The info markers are the visible transcript record.
   */
  private maybeTasksContinue(subchatId: string, reason?: string): void {
    if (reason !== 'complete') return
    if (this.isRunning(subchatId) || this.awaitingRunStart.has(subchatId)) return
    if (this.promptQueue.size(subchatId) > 0) return
    const handle = this.hosts.get(subchatId)
    if (!handle || handle.killed) return
    if (handle.translator.pendingSuspensions.size > 0) return
    const tasks = handle.translator.tasks
    const remaining = countUnfinishedTasks(tasks)
    if (remaining === 0) {
      this.tasksContinueRounds.delete(subchatId)
      this.tasksContinueFingerprint.delete(subchatId)
      this.tasksContinueStalled.delete(subchatId)
      return
    }
    if (!this.getAutoContinue(subchatId).effective) return
    // An active goal's judge decides whether the agent keeps going.
    if (this.activeGoals.has(subchatId)) return
    const rounds = this.tasksContinueRounds.get(subchatId) ?? 0
    const fingerprint = tasksFingerprint(tasks)
    const decision = decideAutoContinue({
      rounds,
      tasksUnchanged: this.tasksContinueFingerprint.get(subchatId) === fingerprint,
      toolCalls: this.roundToolCalls.get(subchatId)?.size ?? 0,
      stalledRounds: this.tasksContinueStalled.get(subchatId) ?? 0
    })
    if (decision.action === 'stop') {
      this.insertMarker(
        subchatId,
        decision.reason === 'budget'
          ? `Auto-continue paused after ${AUTO_CONTINUE_MAX_ROUNDS} rounds — send a message to resume`
          : decision.reason === 'idle'
            ? 'Auto-continue stopped — the agent ended its last round without doing any work or updating the task list. Send a message to resume.'
            : `Auto-continue paused — ${AUTO_CONTINUE_STALL_ROUNDS} rounds in a row finished without completing a task. Send a message to resume, or tell the agent what is blocking it.`
      )
      return
    }
    this.tasksContinueStalled.set(subchatId, decision.stalledRounds)
    this.tasksContinueRounds.set(subchatId, rounds + 1)
    this.tasksContinueFingerprint.set(subchatId, fingerprint)
    this.awaitingRunStart.add(subchatId)
    this.insertMarker(
      subchatId,
      `Auto-continued: ${remaining} task${remaining === 1 ? '' : 's'} still unfinished`
    )
    this.sendCommand(handle, { t: 'send', text: buildTasksContinuePrompt(remaining) })
  }

  async approve(
    subchatId: string,
    toolCallId: string,
    decision: 'approve' | 'decline' | 'always_allow_category',
    feedback?: string
  ): Promise<void> {
    const handle = await this.ensureHost(subchatId)
    this.sendCommand(handle, { t: 'approve', toolCallId, decision, feedback })
  }

  async alwaysAllowTool(subchatId: string, toolName: string): Promise<void> {
    const handle = await this.ensureHost(subchatId)
    this.sendCommand(handle, { t: 'alwaysAllowTool', toolName })
  }

  /**
   * Resume a suspended tool call. For submit_plan rejections the user's
   * feedback is stripped out of the resume and queued as the next user
   * message instead (CLI parity): the rejection result tells the model to
   * stop, the SDK's PlanRejectionAbortProcessor ends the run, and the queued
   * feedback flushes on agent_end (maybeFlushQueue is blocked only while the
   * suspension is still pending) — giving the model a fresh turn to revise
   * and resubmit the plan. Feedback left inside the resume would let the run
   * continue straight into that abort processor and die before revising.
   *
   * The translator's pendingSuspensions map is per-host-lifetime, so after a
   * host restart (app relaunch, crash, rollback) it can't identify the tool
   * anymore — the renderer's `toolName` (from the persisted card) is the
   * fallback, otherwise the feedback rides inside the resume and dies in
   * that abort processor.
   */
  async respondSuspension(
    subchatId: string,
    toolCallId: string,
    resumeData: unknown,
    rendererToolName?: string
  ): Promise<void> {
    const handle = await this.ensureHost(subchatId)
    const toolName =
      handle.translator.pendingSuspensions.get(toolCallId)?.toolName ?? rendererToolName
    // "Approve plan & build" can make the plan the goal: set it BEFORE the
    // resume so the run that implements the plan is judged against it and
    // keeps going past a single turn. Never blocks the approval itself.
    const planGoal = splitPlanGoal(toolName, resumeData)
    if (planGoal.goal) {
      await this.setPlanGoal(subchatId, handle, planGoal.goal)
      const approved = planGoal.resumeData as Record<string, unknown> | null
      if (
        typeof approved?.path === 'string' &&
        typeof approved.plan === 'string' &&
        this.activeGoals.has(subchatId)
      ) {
        this.goalPlanPaths.set(subchatId, {
          path: approved.path,
          fingerprint: planFingerprint(approved.plan)
        })
      }
    }
    const split = splitPlanRejectionFeedback(toolName, planGoal.resumeData)
    if (split.feedback) {
      this.promptQueue.enqueue(subchatId, split.feedback)
      this.emitQueuedPrompts(subchatId)
    }
    this.sendCommand(handle, { t: 'suspension', toolCallId, resumeData: split.resumeData })
  }

  /**
   * Set an approved plan as the thread's goal (judge model from Settings →
   * Models, else the chat's model — without a judge the SDK treats a goal as
   * a no-op). A failure is reported in the transcript and the plan still runs
   * once, exactly as an approval without a goal would.
   */
  private async setPlanGoal(
    subchatId: string,
    handle: HostHandle,
    goal: { objective: string; maxRuns: number }
  ): Promise<void> {
    try {
      const settings = await readSettings()
      const judgeModelId = settings.models?.goalJudgeModel ?? handle.meta.modelId ?? undefined
      await this.request<GoalInfo | null>(handle, {
        t: 'goalSet',
        reqId: randomUUID(),
        objective: goal.objective,
        judgeModelId,
        maxRuns: goal.maxRuns
      })
      this.noteGoalStatus(subchatId, 'active')
      this.insertMarker(
        subchatId,
        `The approved plan is now the goal — the agent keeps working until it is done, up to ${goal.maxRuns} turns.`
      )
    } catch (err) {
      this.emitUI(subchatId, {
        type: 'info',
        level: 'error',
        text: `Could not set the plan as a goal (${err instanceof Error ? err.message : String(err)}). The plan was approved and will run once.`
      })
    }
  }

  abort(subchatId: string): void {
    const handle = this.hosts.get(subchatId)
    if (handle && !handle.killed) this.sendCommand(handle, { t: 'abort' })
  }

  async setMode(subchatId: string, modeId: string): Promise<void> {
    // Persist first so the mode survives with no host running — the next boot
    // applies it via HostBootConfig.mode and the SDK enforces it per message.
    getDb()
      .update(schema.subchats)
      .set({ mode: modeId })
      .where(eq(schema.subchats.id, subchatId))
      .run()
    // Optimistic UI update; a live host re-confirms via mode_changed.
    this.emitUI(subchatId, { type: 'session-meta', meta: { mode: modeId } })
    const handle = this.hosts.get(subchatId)
    if (!handle || handle.killed) return
    handle.meta.mode = modeId
    try {
      // Wait for boot so our switch lands after the (possibly stale) boot mode.
      await handle.readyPromise
      this.sendCommand(handle, { t: 'setMode', mode: modeId })
    } catch {
      // Host failed to boot — the DB write already covers the next boot.
    }
  }

  async setModel(subchatId: string, modelId: string): Promise<void> {
    const handle = await this.ensureHost(subchatId)
    // Defensive: strip gateway-prefixed custom-provider ids the SDK can't resolve.
    const settings = await readSettings()
    this.sendCommand(handle, {
      t: 'setModel',
      modelId: normalizeCustomProviderModelId(modelId, settings.customProviders ?? [])
    })
  }

  async setYolo(subchatId: string, yolo: boolean): Promise<void> {
    // DB-first so the choice survives host restarts; the host's echoed
    // state_changed event reconciles via onMetaChanged.
    getDb().update(schema.subchats).set({ yolo }).where(eq(schema.subchats.id, subchatId)).run()
    const handle = await this.ensureHost(subchatId)
    this.sendCommand(handle, { t: 'setYolo', yolo })
  }

  /**
   * Per-subchat self-verification override plus the resolved effective value
   * (override wins; otherwise the global app_settings `verifyWork` opt-in).
   */
  getVerifyWork(subchatId: string): {
    override: boolean | null
    global: boolean
    effective: boolean
  } {
    const row = getDb()
      .select({ verifyWork: schema.subchats.verifyWork })
      .from(schema.subchats)
      .where(eq(schema.subchats.id, subchatId))
      .get()
    const override = row?.verifyWork ?? null
    const global = this.readAppSetting('verifyWork') === true
    return { override, global, effective: resolveVerifyWork(override, global) }
  }

  /**
   * Persist the per-subchat self-verification override (null = follow the
   * global setting) and live-toggle the guidance on a running host — no
   * restart needed; the host reconciles its pluginInstructions state.
   */
  async setVerifyWork(subchatId: string, value: boolean | null): Promise<void> {
    getDb()
      .update(schema.subchats)
      .set({ verifyWork: value })
      .where(eq(schema.subchats.id, subchatId))
      .run()
    const handle = this.hosts.get(subchatId)
    if (!handle || handle.killed) return
    let browser = false
    try {
      browser = (await readSettings()).browser?.enabled === true
    } catch {}
    this.sendCommand(handle, {
      t: 'setVerification',
      enabled: resolveVerifyWork(value, this.readAppSetting('verifyWork')),
      browser
    })
  }

  /**
   * Per-subchat tasks auto-continue override plus the resolved effective
   * value (override wins; otherwise the global app_settings
   * `autoContinueTasks` opt-in).
   */
  getAutoContinue(subchatId: string): {
    override: boolean | null
    global: boolean
    effective: boolean
  } {
    const row = getDb()
      .select({ autoContinue: schema.subchats.autoContinue })
      .from(schema.subchats)
      .where(eq(schema.subchats.id, subchatId))
      .get()
    const override = row?.autoContinue ?? null
    const global = this.readAppSetting('autoContinueTasks') === true
    return { override, global, effective: resolveAutoContinue(override, global) }
  }

  /**
   * Persist the per-subchat tasks auto-continue override (null = follow the
   * global setting). Main-process only — the next run end re-reads it, so no
   * host command is needed.
   */
  setAutoContinue(subchatId: string, value: boolean | null): void {
    getDb()
      .update(schema.subchats)
      .set({ autoContinue: value })
      .where(eq(schema.subchats.id, subchatId))
      .run()
  }

  /** Global disabled-tool names (app_settings KV); new hosts boot with them. */
  getDisabledTools(): string[] {
    const raw = this.readAppSetting('disabledTools')
    if (!Array.isArray(raw)) return []
    return raw.filter((t): t is string => typeof t === 'string')
  }

  /**
   * Persist the global disabled-tool list and restart every host so it takes
   * effect (the SDK removes the tools from the set at boot only).
   */
  setDisabledTools(tools: string[]): void {
    this.writeAppSetting('disabledTools', tools)
    this.restartAll()
  }

  /** SDK tool names grouped by category (host-side enumeration for the settings UI). */
  async listToolNames(): Promise<ToolCategoryTools[]> {
    const handle = await this.ensureUtilityHost()
    return this.request<ToolCategoryTools[]>(handle, { t: 'listToolNames', reqId: randomUUID() })
  }

  /** Scaffold a new mastracode plugin via the utility host (no chat required). */
  async scaffoldPlugin(opts: {
    targetDir: string
    id?: string
    name?: string
    projectRoot?: string
  }): Promise<ScaffoldPluginResult> {
    const handle = await this.ensureUtilityHost()
    return this.request<ScaffoldPluginResult>(
      handle,
      {
        t: 'scaffoldPlugin',
        reqId: randomUUID(),
        targetDir: opts.targetDir,
        id: opts.id,
        name: opts.name,
        projectRoot: opts.projectRoot
      },
      30_000
    )
  }

  /** Blocks new host boots while storage maintenance holds the DBs. */
  private pruneGate: Promise<unknown> | null = null

  /**
   * Run mastracode storage maintenance (/prune). Mirrors the CLI: every
   * running agent host is stopped first (VACUUM needs exclusive access to
   * mastracode's DBs), a dedicated short-lived host performs the maintenance
   * and exits itself, and new host boots are gated until it's done. Returns
   * the maintenance log lines.
   */
  async pruneStorage(opts: { vacuum: boolean; keepMemory: boolean }): Promise<PruneResult> {
    const task = this.queueMcpOp(async () => {
      // Stop everything and wait — a live host holds open DB connections.
      for (const id of [...this.hosts.keys()]) await this.stopHostAndWait(id)
      if (this.utilityHost) {
        const h = this.utilityHost
        this.utilityHost = null
        if (!h.killed) {
          const exited = new Promise<void>((resolve) => h.proc.once('exit', () => resolve()))
          this.sendCommand(h, { t: 'shutdown' })
          setTimeout(() => {
            if (!h.killed) h.proc.kill()
          }, 2000)
          await Promise.race([exited, new Promise<void>((r) => setTimeout(r, 3000))])
        }
      }
      const handle = this.spawnHost('__prune__', { cwd: os.homedir(), yolo: false })
      try {
        await handle.readyPromise
        return await this.request<PruneResult>(
          handle,
          { t: 'prune', reqId: randomUUID(), vacuum: opts.vacuum, keepMemory: opts.keepMemory },
          5 * 60_000
        )
      } finally {
        // The host exits itself after responding; this is only a safety net.
        setTimeout(() => {
          if (!handle.killed) handle.proc.kill()
        }, 5000)
      }
    })
    this.pruneGate = task.catch(() => {})
    try {
      return await task
    } finally {
      this.pruneGate = null
    }
  }

  /** Commit co-author identity (app_settings KV); new hosts boot with it. */
  private commitCoAuthor(): { name?: string; email?: string } | undefined {
    const raw = this.readAppSetting('commitCoAuthor')
    if (!raw || typeof raw !== 'object') return undefined
    const { name, email } = raw as { name?: unknown; email?: unknown }
    const out: { name?: string; email?: string } = {}
    if (typeof name === 'string' && name.trim()) out.name = name.trim()
    if (typeof email === 'string' && email.trim()) out.email = email.trim()
    return out.name || out.email ? out : undefined
  }

  /**
   * Enabled knowledge notes for the project, split into prompt-pinned and
   * lookup sets with the caps applied here (not just in the UI) so any write
   * path stays bounded. Oldest-first ordering keeps the built block
   * byte-identical across boots when nothing changed.
   */
  private knowledgeNotesBoot(projectId: string): HostBootConfig['knowledgeNotes'] {
    let rows: { id: string; title: string; body: string; pinned: boolean }[] = []
    try {
      rows = getDb()
        .select({
          id: schema.knowledgeNotes.id,
          title: schema.knowledgeNotes.title,
          body: schema.knowledgeNotes.body,
          pinned: schema.knowledgeNotes.pinned
        })
        .from(schema.knowledgeNotes)
        .where(
          and(
            eq(schema.knowledgeNotes.projectId, projectId),
            eq(schema.knowledgeNotes.enabled, true)
          )
        )
        .orderBy(asc(schema.knowledgeNotes.createdAt))
        .all()
    } catch {}
    const { pinned, lookup } = planKnowledgeBoot(rows)
    return {
      pinned,
      lookup,
      suggestGuidance: this.readAppSetting('suggestKnowledge') !== false
    }
  }

  /** Project id for a subchat, or null when the rows are gone. */
  private subchatProjectId(subchatId: string): string | null {
    const db = getDb()
    const subchat = db
      .select({ chatId: schema.subchats.chatId })
      .from(schema.subchats)
      .where(eq(schema.subchats.id, subchatId))
      .get()
    if (!subchat) return null
    const chat = db
      .select({ projectId: schema.chats.projectId })
      .from(schema.chats)
      .where(eq(schema.chats.id, subchat.chatId))
      .get()
    return chat?.projectId ?? null
  }

  /**
   * Enabled knowledge notes whose trigger keywords match the prompt text
   * (whole-word, case-insensitive; caps in shared/knowledge-notes.ts).
   * Best-effort — matching failures never block a send.
   */
  private matchKnowledgeTriggers(subchatId: string, promptText: string): KnowledgeNoteBoot[] {
    try {
      const projectId = this.subchatProjectId(subchatId)
      if (!projectId) return []
      const rows = getDb()
        .select({
          id: schema.knowledgeNotes.id,
          title: schema.knowledgeNotes.title,
          body: schema.knowledgeNotes.body,
          pinned: schema.knowledgeNotes.pinned,
          triggers: schema.knowledgeNotes.triggers
        })
        .from(schema.knowledgeNotes)
        .where(
          and(
            eq(schema.knowledgeNotes.projectId, projectId),
            eq(schema.knowledgeNotes.enabled, true),
            isNotNull(schema.knowledgeNotes.triggers)
          )
        )
        .orderBy(asc(schema.knowledgeNotes.createdAt))
        .all()
      return matchTriggeredNotes(promptText, rows)
    } catch {
      return []
    }
  }

  /** Global token-compression settings (app_settings KV); new hosts boot with them. */
  private compressionSettings(): { enabled: boolean; verbosity: boolean } {
    try {
      const row = getDb()
        .select()
        .from(schema.appSettings)
        .where(eq(schema.appSettings.key, 'tokenCompression'))
        .get()
      if (row) {
        const parsed = JSON.parse(row.value) as { enabled?: boolean; verbosity?: boolean }
        return { enabled: parsed.enabled === true, verbosity: parsed.verbosity === true }
      }
    } catch {}
    return { enabled: false, verbosity: false }
  }

  /**
   * Broadcast the global token-compression settings to every live host
   * (fire-and-forget, like setYolo). Persistence is the caller's job — new
   * hosts pick the settings up from app_settings at boot.
   */
  setCompressionAll(enabled: boolean, verbosity: boolean): void {
    for (const [subchatId, handle] of this.hosts) {
      if (handle.killed) continue
      try {
        this.sendCommand(handle, { t: 'setCompression', enabled, verbosity })
        handle.meta.compressionEnabled = enabled
        if (subchatId !== '__utility__') {
          this.emitUI(subchatId, { type: 'session-meta', meta: { compressionEnabled: enabled } })
        }
      } catch {}
    }
  }

  /**
   * Toggle full sandbox mode (OS-level isolation for shell commands).
   * DB-first so the setting survives with no host running; a live host
   * applies it immediately and the truthful status it reports is reconciled
   * back into the DB — the UI never claims isolation that isn't active.
   */
  async setSandbox(
    subchatId: string,
    enabled: boolean,
    allowNetwork: boolean
  ): Promise<SandboxRuntimeInfo> {
    getDb()
      .update(schema.subchats)
      .set({ fullSandbox: enabled, sandboxNetwork: allowNetwork })
      .where(eq(schema.subchats.id, subchatId))
      .run()

    const handle = this.hosts.get(subchatId)
    if (!handle || handle.killed) {
      // No live host: nothing can run shell commands, so the persisted flags
      // are the whole truth — they apply at the next boot via HostBootConfig.
      return {
        enabled,
        allowNetwork,
        available: process.platform === 'darwin' || process.platform === 'linux',
        backend: 'none'
      }
    }

    let status: SandboxRuntimeInfo
    try {
      await handle.readyPromise
      status = await this.request<SandboxRuntimeInfo>(handle, {
        t: 'setSandbox',
        reqId: randomUUID(),
        enabled,
        allowNetwork
      })
    } catch (err) {
      // Host couldn't apply — never leave the DB claiming isolation.
      getDb()
        .update(schema.subchats)
        .set({ fullSandbox: false })
        .where(eq(schema.subchats.id, subchatId))
        .run()
      handle.meta.fullSandbox = false
      handle.meta.sandboxError = err instanceof Error ? err.message : String(err)
      this.emitUI(subchatId, { type: 'session-meta', meta: { ...handle.meta } })
      throw err
    }

    // Reconcile persisted flags with what is actually applied.
    getDb()
      .update(schema.subchats)
      .set({ fullSandbox: status.enabled, sandboxNetwork: status.allowNetwork })
      .where(eq(schema.subchats.id, subchatId))
      .run()
    handle.meta.fullSandbox = status.enabled
    handle.meta.sandboxNetwork = status.allowNetwork
    handle.meta.isolationAvailable = status.available
    handle.meta.sandboxError = status.error
    this.emitUI(subchatId, { type: 'session-meta', meta: { ...handle.meta } })
    return status
  }

  async setThinking(subchatId: string, level: string): Promise<void> {
    const handle = await this.ensureHost(subchatId)
    this.sendCommand(handle, { t: 'setThinking', level })
  }

  async newThread(subchatId: string): Promise<{ threadId: string }> {
    const handle = await this.ensureHost(subchatId)
    const res = await this.request<{ threadId: string }>(handle, {
      t: 'newThread',
      reqId: randomUUID()
    })
    this.bindThread(subchatId, handle, res.threadId)
    return res
  }

  /** Persist the subchat↔thread binding and broadcast fresh session meta. */
  private bindThread(subchatId: string, handle: HostHandle, threadId: string | null): void {
    handle.meta.threadId = threadId ?? undefined
    getDb()
      .update(schema.subchats)
      .set({ mastraThreadId: threadId })
      .where(eq(schema.subchats.id, subchatId))
      .run()
    this.emitUI(subchatId, { type: 'session-meta', meta: { ...handle.meta } })
  }

  /** Insert a transcript marker (thread switches interleave histories). */
  private insertMarker(subchatId: string, text: string): void {
    const marker: StoredMessage = {
      id: randomUUID(),
      role: 'assistant',
      parts: [{ type: 'info', level: 'info', text }],
      createdAt: Date.now()
    }
    this.persistMessage(subchatId, marker, true)
    this.emitUI(subchatId, { type: 'message-upsert', message: marker })
  }

  /** Public transcript-marker insert (persists + emits; needs no live host). */
  postMarker(subchatId: string, text: string): void {
    this.insertMarker(subchatId, text)
  }

  async listThreads(subchatId: string): Promise<ThreadInfo[]> {
    const handle = await this.ensureHost(subchatId)
    return this.request<ThreadInfo[]>(handle, { t: 'threadList', reqId: randomUUID() })
  }

  async switchThread(subchatId: string, threadId: string): Promise<{ threadId: string }> {
    const handle = await this.ensureHost(subchatId)
    const res = await this.request<{ threadId: string | null }>(handle, {
      t: 'threadSwitch',
      reqId: randomUUID(),
      threadId
    })
    this.bindThread(subchatId, handle, res.threadId)
    this.insertMarker(subchatId, `Switched to thread ${res.threadId ?? threadId}`)
    return { threadId: res.threadId ?? threadId }
  }

  /** Renames the session's active thread (SDK constraint). */
  async renameThread(subchatId: string, title: string): Promise<void> {
    const handle = await this.ensureHost(subchatId)
    await this.request(handle, { t: 'threadRename', reqId: randomUUID(), title })
  }

  async cloneThread(
    subchatId: string,
    sourceThreadId?: string,
    title?: string
  ): Promise<{ threadId: string }> {
    const handle = await this.ensureHost(subchatId)
    const res = await this.request<{ threadId: string }>(handle, {
      t: 'threadClone',
      reqId: randomUUID(),
      sourceThreadId,
      title
    })
    this.bindThread(subchatId, handle, res.threadId)
    this.insertMarker(subchatId, `Cloned into new thread ${res.threadId}`)
    return res
  }

  /**
   * Fork support: bind this subchat's (fresh) host to a truncated clone of
   * another subchat's thread. Runs on the fork's own host so the source
   * host is never disturbed; returns the clone id plus a source→clone
   * message-id map for the retained prefix.
   */
  async forkThread(
    subchatId: string,
    sourceThreadId: string,
    anchorMessageId: string,
    title?: string
  ): Promise<{ threadId: string; idMap: Record<string, string> }> {
    const handle = await this.ensureHost(subchatId)
    const res = await this.request<{ threadId: string; idMap: Record<string, string> }>(
      handle,
      { t: 'forkThread', reqId: randomUUID(), sourceThreadId, anchorMessageId, title },
      60_000
    )
    this.bindThread(subchatId, handle, res.threadId)
    return res
  }

  /**
   * Rollback support: delete the agent's memory of everything after the
   * anchor (last surviving assistant message). The revert note itself is
   * stored on the subchat and delivered with the next message send.
   */
  async rewindThread(subchatId: string, anchorMessageId: string): Promise<{ deleted: number }> {
    const handle = await this.ensureHost(subchatId)
    return this.request<{ deleted: number }>(handle, {
      t: 'rewindThread',
      reqId: randomUUID(),
      anchorMessageId
    })
  }

  async deleteThread(subchatId: string, threadId: string): Promise<{ threadId: string }> {
    const handle = await this.ensureHost(subchatId)
    const res = await this.request<{ threadId: string | null }>(handle, {
      t: 'threadDelete',
      reqId: randomUUID(),
      threadId
    })
    this.bindThread(subchatId, handle, res.threadId)
    return { threadId: res.threadId ?? '' }
  }

  /** Current tool-permission rules + session grants. */
  async getPermissions(subchatId: string): Promise<PermissionsSnapshot> {
    const handle = await this.ensureHost(subchatId)
    return this.request<PermissionsSnapshot>(handle, { t: 'getPermissions', reqId: randomUUID() })
  }

  async setPermission(
    subchatId: string,
    scope: 'tool' | 'category',
    name: string,
    policy: PermissionPolicy
  ): Promise<PermissionsSnapshot> {
    const handle = await this.ensureHost(subchatId)
    return this.request<PermissionsSnapshot>(handle, {
      t: 'setPermission',
      reqId: randomUUID(),
      scope,
      name,
      policy
    })
  }

  /** The active thread's durable goal objective, or null. */
  async goalGet(subchatId: string): Promise<GoalInfo | null> {
    const handle = await this.ensureHost(subchatId)
    const goal = await this.request<GoalInfo | null>(handle, { t: 'goalGet', reqId: randomUUID() })
    // Keeps the auto-continue stand-down and done-goal cleanup in sync after
    // a host restart.
    this.noteGoalStatus(subchatId, goal?.status)
    return goal
  }

  async goalSet(
    subchatId: string,
    objective: string,
    judgeModelId?: string,
    maxRuns?: number
  ): Promise<GoalInfo | null> {
    const handle = await this.ensureHost(subchatId)
    const goal = await this.request<GoalInfo | null>(handle, {
      t: 'goalSet',
      reqId: randomUUID(),
      objective,
      judgeModelId,
      maxRuns
    })
    this.noteGoalStatus(subchatId, 'active')
    this.insertMarker(subchatId, `Goal set: ${objective}`)
    return goal
  }

  /**
   * Clear a goal the judge already marked done, before a new user prompt is
   * sent. Best-effort: a failure only leaves the finished goal on screen.
   */
  private async clearFinishedGoal(subchatId: string, handle: HostHandle): Promise<void> {
    if (!this.doneGoals.has(subchatId)) return
    this.noteGoalStatus(subchatId, null)
    try {
      await this.request<null>(handle, { t: 'goalClear', reqId: randomUUID() })
      this.insertMarker(subchatId, 'The finished goal was cleared — this prompt runs on its own.')
    } catch {}
  }

  /**
   * The user is planning again (plan mode) while an earlier plan's goal is
   * still active. Left running, that goal's judge would grade the planning
   * turn against the old plan and push the agent to keep implementing it
   * instead of presenting a new plan. Pause it — approving the new plan
   * replaces it, and the user can resume it from the goal strip otherwise.
   */
  private async pausePlanGoalWhilePlanning(subchatId: string, handle: HostHandle): Promise<void> {
    if (handle.meta.mode !== 'plan') return
    if (!this.activeGoals.has(subchatId) || !this.goalPlanPaths.has(subchatId)) return
    try {
      const goal = await this.request<GoalInfo | null>(handle, {
        t: 'goalUpdate',
        reqId: randomUUID(),
        status: 'paused'
      })
      this.noteGoalStatus(subchatId, goal?.status)
      this.insertMarker(
        subchatId,
        'Paused the current goal while you plan. Approving a new plan replaces it; otherwise resume it from the goal strip.'
      )
    } catch {}
  }

  async goalClear(subchatId: string): Promise<void> {
    const handle = await this.ensureHost(subchatId)
    await this.request<null>(handle, { t: 'goalClear', reqId: randomUUID() })
    this.noteGoalStatus(subchatId, null)
    this.insertMarker(subchatId, 'Goal cleared')
  }

  /** Adjust judge/max-runs or pause/resume the existing goal. */
  async goalUpdate(
    subchatId: string,
    patch: { judgeModelId?: string; maxRuns?: number; status?: 'active' | 'paused' }
  ): Promise<GoalInfo | null> {
    const handle = await this.ensureHost(subchatId)
    const goal = await this.request<GoalInfo | null>(handle, {
      t: 'goalUpdate',
      reqId: randomUUID(),
      ...patch
    })
    this.noteGoalStatus(subchatId, goal?.status)
    // Markers only for status changes; config tweaks stay silent (omSet precedent).
    if (patch.status && goal) {
      this.insertMarker(subchatId, patch.status === 'paused' ? 'Goal paused' : 'Goal resumed')
    }
    return goal
  }

  /**
   * Kick off a run for a just-set or resumed goal, but only when the subchat
   * is fully idle — a running turn, a pending queue flush, queued prompts or
   * a pending suspension all mean a run is (or will be) underway and the
   * judge will evaluate it against the goal anyway.
   */
  async startGoalRun(subchatId: string, text: string): Promise<void> {
    if (
      this.isRunning(subchatId) ||
      this.awaitingRunStart.has(subchatId) ||
      this.promptQueue.size(subchatId) > 0
    )
      return
    const pendingSuspensions = this.hosts.get(subchatId)?.translator.pendingSuspensions
    if (pendingSuspensions && pendingSuspensions.size > 0) return
    const checkpointRef = await this.captureSendCheckpoint(subchatId)
    await this.sendMessage(subchatId, text, checkpointRef)
  }

  /** Observational Memory runtime config from live session state. */
  async omGet(subchatId: string): Promise<OmRuntimeInfo> {
    const handle = await this.ensureHost(subchatId)
    return this.request<OmRuntimeInfo>(handle, { t: 'omGet', reqId: randomUUID() })
  }

  async omSet(subchatId: string, patch: OmRuntimePatch): Promise<OmRuntimeInfo> {
    const handle = await this.ensureHost(subchatId)
    return this.request<OmRuntimeInfo>(handle, { t: 'omSet', reqId: randomUUID(), patch })
  }

  /** Custom .md slash commands discovered for the subchat's cwd. */
  async listCommands(subchatId: string): Promise<SlashCommandInfo[]> {
    const handle = await this.ensureHost(subchatId)
    return this.request<SlashCommandInfo[]>(handle, { t: 'listCommands', reqId: randomUUID() })
  }

  /** Expand a custom command and send it; transcript shows `/name args`. */
  async runCommand(
    subchatId: string,
    name: string,
    args: string,
    checkpointRef?: string
  ): Promise<void> {
    const handle = await this.ensureHost(subchatId)
    const { prompt } = await this.request<{ prompt: string }>(handle, {
      t: 'expandCommand',
      reqId: randomUUID(),
      name,
      args
    })
    const display = `/${name}${args.trim() ? ` ${args.trim()}` : ''}`
    await this.sendMessage(subchatId, prompt, checkpointRef, display)
  }

  /** Re-read global + project hooks.json in the live host. */
  async reloadHooks(subchatId: string): Promise<void> {
    const handle = await this.ensureHost(subchatId)
    await this.request<null>(handle, { t: 'reloadHooks', reqId: randomUUID() })
  }

  /** The live session's memory resource id. */
  async resourceInfo(subchatId: string): Promise<ResourceInfo> {
    const handle = await this.ensureHost(subchatId)
    return this.request<ResourceInfo>(handle, { t: 'resourceInfo', reqId: randomUUID() })
  }

  /** The machine's default resource id (no chat required — utility host). */
  async defaultResourceId(): Promise<string> {
    const handle = await this.ensureUtilityHost()
    const info = await this.request<ResourceInfo>(handle, {
      t: 'resourceInfo',
      reqId: randomUUID()
    })
    return info.resourceId
  }

  /** Session-state keys surfaced to the UI (notifications, smartEditing, sandbox paths). */
  async stateGet(subchatId: string): Promise<SessionStateInfo> {
    const handle = await this.ensureHost(subchatId)
    return this.request<SessionStateInfo>(handle, { t: 'stateGet', reqId: randomUUID() })
  }

  async stateSet(subchatId: string, patch: SessionStatePatch): Promise<SessionStateInfo> {
    const handle = await this.ensureHost(subchatId)
    return this.request<SessionStateInfo>(handle, { t: 'stateSet', reqId: randomUUID(), patch })
  }

  /** Context-window usage audit for the /context popover. */
  async contextUsage(subchatId: string): Promise<ContextUsageInfo> {
    const handle = await this.ensureHost(subchatId)
    return this.request<ContextUsageInfo>(handle, { t: 'contextUsage', reqId: randomUUID() })
  }

  /** GitHub PR subscription state for the subchat's active thread. */
  async githubPrStatus(subchatId: string): Promise<GithubPrStatusInfo> {
    const handle = await this.ensureHost(subchatId)
    return this.request<GithubPrStatusInfo>(handle, { t: 'githubPrStatus', reqId: randomUUID() })
  }

  /** Subscribe the active thread to a PR (owner/repo default to the origin remote). */
  async githubPrSubscribe(
    subchatId: string,
    number: number,
    mode?: 'working' | 'review',
    owner?: string,
    repo?: string
  ): Promise<GithubPrStatusInfo> {
    const handle = await this.ensureHost(subchatId)
    return this.request<GithubPrStatusInfo>(handle, {
      t: 'githubPrSubscribe',
      reqId: randomUUID(),
      number,
      mode,
      owner,
      repo
    })
  }

  /** Unsubscribe the active thread from a PR. */
  async githubPrUnsubscribe(
    subchatId: string,
    number: number,
    owner?: string,
    repo?: string
  ): Promise<GithubPrStatusInfo> {
    const handle = await this.ensureHost(subchatId)
    return this.request<GithubPrStatusInfo>(handle, {
      t: 'githubPrUnsubscribe',
      reqId: randomUUID(),
      number,
      owner,
      repo
    })
  }

  /** Knowledge nodes for one scope (/knowledge browser; opt-in via experimental knowledge). */
  async knowledgeList(subchatId: string, scope?: KnowledgeScopeLevel): Promise<KnowledgeListInfo> {
    const handle = await this.ensureHost(subchatId)
    return this.request<KnowledgeListInfo>(handle, {
      t: 'knowledgeList',
      reqId: randomUUID(),
      scope
    })
  }

  /** Detail for one knowledge node by handle. */
  async knowledgeGet(subchatId: string, id: string): Promise<KnowledgeEntryDetail> {
    const handle = await this.ensureHost(subchatId)
    return this.request<KnowledgeEntryDetail>(handle, {
      t: 'knowledgeGet',
      reqId: randomUUID(),
      id
    })
  }

  /** User-invocable workspace skills (SKILL.md) for the subchat's cwd. */
  async listSkills(subchatId: string): Promise<SkillInfo[]> {
    const handle = await this.ensureHost(subchatId)
    return this.request<SkillInfo[]>(handle, { t: 'listSkills', reqId: randomUUID() })
  }

  /** Activate a skill and send it; transcript shows `/skill name args`. */
  async runSkill(
    subchatId: string,
    name: string,
    args: string,
    checkpointRef?: string
  ): Promise<void> {
    const handle = await this.ensureHost(subchatId)
    const { display, prompt } = await this.request<{ display: string; prompt: string }>(handle, {
      t: 'runSkill',
      reqId: randomUUID(),
      name,
      args
    })
    await this.sendMessage(subchatId, prompt, checkpointRef, display)
  }

  /** Plugins/skills loaded by the subchat's host. */
  async listPlugins(subchatId: string): Promise<PluginInfo[]> {
    const handle = await this.ensureHost(subchatId)
    return this.request<PluginInfo[]>(handle, { t: 'listPlugins', reqId: randomUUID() })
  }

  /** Install a plugin; runs on the subchat's host so 'project' scope hits its cwd. */
  async pluginInstall(
    subchatId: string,
    source: 'local' | 'github',
    pathOrUrl: string,
    scope: PluginScope
  ): Promise<PluginInfo[]> {
    const handle = await this.ensureHost(subchatId)
    // GitHub installs clone a repo — allow well beyond the default timeout.
    return this.request<PluginInfo[]>(
      handle,
      { t: 'pluginInstall', reqId: randomUUID(), source, pathOrUrl, scope },
      5 * 60_000
    )
  }

  async pluginUninstall(
    subchatId: string,
    pluginId: string,
    scope: PluginScope
  ): Promise<PluginInfo[]> {
    const handle = await this.ensureHost(subchatId)
    return this.request<PluginInfo[]>(handle, {
      t: 'pluginUninstall',
      reqId: randomUUID(),
      pluginId,
      scope
    })
  }

  async pluginSetEnabled(
    subchatId: string,
    pluginId: string,
    scope: PluginScope,
    enabled: boolean
  ): Promise<PluginInfo[]> {
    const handle = await this.ensureHost(subchatId)
    return this.request<PluginInfo[]>(handle, {
      t: 'pluginSetEnabled',
      reqId: randomUUID(),
      pluginId,
      scope,
      enabled
    })
  }

  async pluginSetConfig(
    subchatId: string,
    pluginId: string,
    scope: PluginScope,
    key: string,
    value: string | boolean
  ): Promise<PluginInfo[]> {
    const handle = await this.ensureHost(subchatId)
    return this.request<PluginInfo[]>(handle, {
      t: 'pluginSetConfig',
      reqId: randomUUID(),
      pluginId,
      scope,
      key,
      value
    })
  }

  /** Chat-built workflows stored by the SDK (subchat's host). */
  async workflowsList(subchatId: string): Promise<WorkflowInfo[]> {
    const handle = await this.ensureHost(subchatId)
    return this.request<WorkflowInfo[]>(handle, { t: 'workflowsList', reqId: randomUUID() })
  }

  /** Run a stored workflow to completion; long timeout — steps may call models. */
  async workflowRun(
    subchatId: string,
    workflowId: string,
    inputJson?: string
  ): Promise<WorkflowRunResult> {
    const handle = await this.ensureHost(subchatId)
    return this.request<WorkflowRunResult>(
      handle,
      { t: 'workflowRun', reqId: randomUUID(), workflowId, inputJson },
      10 * 60_000
    )
  }

  async workflowDelete(subchatId: string, workflowId: string): Promise<void> {
    const handle = await this.ensureHost(subchatId)
    await this.request(handle, { t: 'workflowDelete', reqId: randomUUID(), workflowId })
  }

  /** Read a stored workflow's editable definition as pretty-printed JSON. */
  async workflowGet(subchatId: string, workflowId: string): Promise<WorkflowDefinitionResult> {
    const handle = await this.ensureHost(subchatId)
    return this.request<WorkflowDefinitionResult>(handle, {
      t: 'workflowGet',
      reqId: randomUUID(),
      workflowId
    })
  }

  /** Validated upsert of an edited workflow definition (addDynamicWorkflow). */
  async workflowSave(subchatId: string, definitionJson: string): Promise<{ id: string }> {
    const handle = await this.ensureHost(subchatId)
    return this.request<{ id: string }>(handle, {
      t: 'workflowSave',
      reqId: randomUUID(),
      definitionJson
    })
  }

  /** Built-in + custom model packs and OM packs, filtered by provider access. */
  async listPacks(): Promise<PacksInfo> {
    const handle = await this.ensureUtilityHost()
    return this.request<PacksInfo>(handle, { t: 'listPacks', reqId: randomUUID() })
  }

  /** The SDK's speech-to-text model registry (voice settings picker). */
  async sttRegistry(): Promise<SttModelInfo[]> {
    const handle = await this.ensureUtilityHost()
    return this.request<SttModelInfo[]>(handle, { t: 'sttRegistry', reqId: randomUUID() })
  }

  /** Cloud STT — runs in the shared utility host; independent of any agent run. */
  async transcribe(input: {
    audioBase64: string
    mimeType: string
    provider?: string
    model?: string
  }): Promise<{ text: string }> {
    const handle = await this.ensureUtilityHost()
    // Long timeout: cloud transcription of a multi-minute clip can take a while.
    return this.request<{ text: string }>(
      handle,
      { t: 'transcribe', reqId: randomUUID(), ...input },
      120_000
    )
  }

  async listModels(subchatId?: string): Promise<ModelInfo[]> {
    const handle = subchatId ? await this.ensureHost(subchatId) : await this.ensureUtilityHost()
    const models = await this.request<ModelInfo[]>(handle, { t: 'listModels', reqId: randomUUID() })
    // The SDK's catalog emits gateway-prefixed ids its own resolver can't parse,
    // and marks keyless custom providers (local Ollama etc.) as unusable even
    // though it runs them keyless — normalize both from settings.json.
    const settings = await readSettings()
    return normalizeCustomProviderModels(models, settings.customProviders ?? [])
  }

  async authList(): Promise<AuthEntry[]> {
    const handle = await this.ensureUtilityHost()
    return this.request<AuthEntry[]>(handle, { t: 'authList', reqId: randomUUID() })
  }

  /** OAuth accounts stored per provider (multi-account rotation / pack account preferences). */
  async authAccounts(providers: string[]): Promise<Record<string, OAuthAccountInfo[]>> {
    const handle = await this.ensureUtilityHost()
    return this.request<Record<string, OAuthAccountInfo[]>>(handle, {
      t: 'authAccounts',
      reqId: randomUUID(),
      providers
    })
  }

  async authSet(provider: string, apiKey: string): Promise<void> {
    const handle = await this.ensureUtilityHost()
    await this.request(handle, { t: 'authSet', reqId: randomUUID(), provider, key: apiKey })
    // Mutually exclusive with an env-var reference — a stored key wins in the
    // SDK, so drop any mapping to keep the UI truthful.
    const mappings = this.providerKeyEnvMappings()
    if (provider in mappings) {
      delete mappings[provider]
      this.writeAppSetting('providerKeyEnvVars', mappings)
      await this.syncProviderKeyEnv()
    }
    await this.broadcastAuthReload(handle)
  }

  async authRemove(provider: string): Promise<void> {
    const handle = await this.ensureUtilityHost()
    await this.request(handle, { t: 'authRemove', reqId: randomUUID(), provider })
    await this.broadcastAuthReload(handle)
  }

  /**
   * Credentials changed on one host — tell every other live host to re-read
   * auth.json and drop its model-catalog cache, so hasApiKey is correct
   * everywhere without a restart. Best-effort: failures are ignored.
   */
  private async broadcastAuthReload(exclude?: HostHandle): Promise<void> {
    const handles = new Set<HostHandle>(this.hosts.values())
    if (this.utilityHost) handles.add(this.utilityHost)
    await Promise.all(
      [...handles]
        .filter((h) => h !== exclude && !h.killed && h.status === 'ready')
        .map((h) => this.request(h, { t: 'authReload', reqId: randomUUID() }).catch(() => {}))
    )
  }

  // ---- Env-var-referenced provider keys ------------------------------------

  /** What the last sync pushed to hosts, so removals null out live vars. */
  private lastInjectedKeyEnv: Record<string, string> = {}

  /** Read an app_settings JSON value; missing/corrupt rows read as undefined. */
  private readAppSetting(key: string): unknown {
    try {
      const row = getDb()
        .select()
        .from(schema.appSettings)
        .where(eq(schema.appSettings.key, key))
        .get()
      if (row) return JSON.parse(row.value) as unknown
    } catch {}
    return undefined
  }

  private writeAppSetting(key: string, value: unknown): void {
    const db = getDb()
    const json = JSON.stringify(value)
    const existing = db
      .select()
      .from(schema.appSettings)
      .where(eq(schema.appSettings.key, key))
      .get()
    if (existing) {
      db.update(schema.appSettings)
        .set({ value: json })
        .where(eq(schema.appSettings.key, key))
        .run()
    } else {
      db.insert(schema.appSettings).values({ key, value: json }).run()
    }
  }

  /** Persisted provider → env-var-name mappings (names only, never key values). */
  private providerKeyEnvMappings(): ProviderKeyEnvMappings {
    const raw = this.readAppSetting('providerKeyEnvVars')
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out: ProviderKeyEnvMappings = {}
    for (const [provider, m] of Object.entries(raw as Record<string, unknown>)) {
      const mapping = m as { envVar?: unknown; standardVar?: unknown }
      if (typeof mapping?.envVar === 'string' && typeof mapping?.standardVar === 'string') {
        out[provider] = { envVar: mapping.envVar, standardVar: mapping.standardVar }
      }
    }
    return out
  }

  /** Catalog apiKeyEnvVar names cached for fork-time auto-detect (offline-safe). */
  private cachedKnownEnvVars(): string[] {
    const raw = this.readAppSetting('knownProviderEnvVars')
    return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : []
  }

  /** The exact env vars (names → key values) to inject into host processes. */
  buildProviderKeyEnv(): Record<string, string> {
    return resolveProviderKeyEnv(
      this.providerKeyEnvMappings(),
      this.cachedKnownEnvVars(),
      getLoginEnvVar
    )
  }

  /**
   * Recompute the injected key vars and push the diff to every live host
   * (best-effort setEnv broadcast — no restarts; new hosts get them at fork).
   * Also refreshes the cached catalog var names so auto-detect self-corrects
   * from the live registry after the seed table ages.
   */
  async syncProviderKeyEnv(): Promise<void> {
    try {
      const models = await this.listModels()
      const names = [...new Set(models.map((m) => m.apiKeyEnvVar).filter((v): v is string => !!v))]
      if (names.length) this.writeAppSetting('knownProviderEnvVars', names.sort())
    } catch {}
    const desired = this.buildProviderKeyEnv()
    const vars: Record<string, string | null> = {}
    for (const [name, value] of Object.entries(desired)) {
      if (this.lastInjectedKeyEnv[name] !== value) vars[name] = value
    }
    for (const name of Object.keys(this.lastInjectedKeyEnv)) {
      if (!(name in desired)) vars[name] = null
    }
    this.lastInjectedKeyEnv = desired
    if (Object.keys(vars).length === 0) return
    const handles = new Set<HostHandle>(this.hosts.values())
    if (this.utilityHost) handles.add(this.utilityHost)
    await Promise.all(
      [...handles]
        .filter((h) => !h.killed && h.status === 'ready')
        .map((h) => this.request(h, { t: 'setEnv', reqId: randomUUID(), vars }).catch(() => {}))
    )
  }

  /** Booleans-only status rows for Settings → API Keys (values never leave main). */
  async providerKeyEnvStatus(): Promise<ProviderKeyEnvStatus[]> {
    const mappings = this.providerKeyEnvMappings()
    const standardVarOf = new Map<string, string>(Object.entries(SEED_PROVIDER_ENV_VARS))
    try {
      for (const m of await this.listModels()) {
        if (m.apiKeyEnvVar) standardVarOf.set(m.provider, m.apiKeyEnvVar)
      }
    } catch {}
    const providers = new Set([...standardVarOf.keys(), ...Object.keys(mappings)])
    const out: ProviderKeyEnvStatus[] = []
    for (const provider of providers) {
      const mapping = mappings[provider]
      const standardVar = standardVarOf.get(provider) ?? null
      const standardDetected = standardVar ? Boolean(getLoginEnvVar(standardVar)?.trim()) : false
      // Only rows the UI shows: an explicit mapping or a detected standard var.
      if (!mapping && !standardDetected) continue
      out.push({
        provider,
        standardVar,
        standardDetected,
        mappedVar: mapping?.envVar ?? null,
        mappedResolved: mapping ? Boolean(getLoginEnvVar(mapping.envVar)?.trim()) : false
      })
    }
    return out.sort((a, b) => a.provider.localeCompare(b.provider))
  }

  /**
   * Save an env-var reference for a provider. Mutually exclusive with a stored
   * key: any auth.json key for the provider is removed so the SDK's stored-
   * key-wins precedence can't shadow the referenced var.
   */
  async setProviderKeyEnv(
    provider: string,
    envVar: string
  ): Promise<{ standardVar: string; resolved: boolean }> {
    let standardVar: string | undefined
    try {
      const models = await this.listModels()
      standardVar = models.find((m) => m.provider === provider && m.apiKeyEnvVar)?.apiKeyEnvVar
    } catch {}
    standardVar ||= standardVarFallback(provider)
    const mappings = this.providerKeyEnvMappings()
    mappings[provider] = { envVar, standardVar }
    this.writeAppSetting('providerKeyEnvVars', mappings)
    await this.authRemove(provider).catch(() => {})
    await this.syncProviderKeyEnv()
    return { standardVar, resolved: Boolean(getLoginEnvVar(envVar)?.trim()) }
  }

  /** Remove a provider's reference; live hosts drop the var unless auto-detected. */
  async removeProviderKeyEnv(provider: string): Promise<void> {
    const mappings = this.providerKeyEnvMappings()
    if (!(provider in mappings)) return
    delete mappings[provider]
    this.writeAppSetting('providerKeyEnvVars', mappings)
    await this.syncProviderKeyEnv()
  }

  // ---- OAuth login flows ---------------------------------------------------

  private oauthEmitter = new EventEmitter()
  /** Which host each in-flight OAuth flow runs on (for prompt/cancel routing). */
  private oauthHandles = new Map<string, HostHandle>()

  onOauthStatus(listener: (ev: OAuthStatusEvent) => void): () => void {
    this.oauthEmitter.on('status', listener)
    return () => this.oauthEmitter.off('status', listener)
  }

  private relayOauthStatus(ev: OAuthStatusEvent): void {
    // Open the provider's auth page for the user; the event still carries the
    // URL so the renderer can offer an "open again" link. Only http(s) URLs —
    // never hand other schemes (file:, app protocols) to the OS.
    if (ev.kind === 'auth-url' && ev.url && /^https?:\/\//i.test(ev.url)) {
      shell.openExternal(ev.url).catch(() => {})
    }
    this.oauthEmitter.emit('status', ev)
  }

  async oauthProviders(): Promise<OAuthProviderInfo[]> {
    const handle = await this.ensureUtilityHost()
    return this.request<OAuthProviderInfo[]>(handle, { t: 'oauthProviders', reqId: randomUUID() })
  }

  /**
   * Start an OAuth login. Returns the flow id immediately; progress and the
   * final done/error arrive via onOauthStatus.
   */
  async oauthStart(provider: string, authMode?: string): Promise<{ flowId: string }> {
    const handle = await this.ensureUtilityHost()
    const flowId = randomUUID()
    this.oauthHandles.set(flowId, handle)
    this.request<{ loggedIn: boolean }>(
      handle,
      { t: 'oauthLogin', reqId: flowId, provider, authMode },
      10 * 60_000 // user completes the flow in a browser
    )
      .then(async (res) => {
        if (res.loggedIn) await this.broadcastAuthReload(handle)
        this.relayOauthStatus({
          flowId,
          kind: res.loggedIn ? 'done' : 'error',
          message: res.loggedIn ? `Logged in to ${provider}` : 'Login did not complete'
        })
      })
      .catch((err: unknown) => {
        this.relayOauthStatus({
          flowId,
          kind: 'error',
          message: err instanceof Error ? err.message : String(err)
        })
      })
      .finally(() => {
        this.oauthHandles.delete(flowId)
      })
    return { flowId }
  }

  oauthPrompt(flowId: string, value: string): void {
    const handle = this.oauthHandles.get(flowId)
    if (handle && !handle.killed) {
      this.sendCommand(handle, { t: 'oauthPrompt', reqId: flowId, value })
    }
  }

  oauthCancel(flowId: string): void {
    const handle = this.oauthHandles.get(flowId)
    if (handle && !handle.killed) {
      this.sendCommand(handle, { t: 'oauthCancel', reqId: flowId })
    }
  }

  async oauthLogout(provider: string): Promise<void> {
    const handle = await this.ensureUtilityHost()
    await this.request(handle, { t: 'oauthLogout', reqId: randomUUID(), provider })
    await this.broadcastAuthReload(handle)
  }

  // ---- MCP server status + OAuth -------------------------------------------

  private mcpEmitter = new EventEmitter()
  /** Last emit time per GitHub plugin-update payload (sorted-names key). */
  private pluginUpdateNotices = new Map<string, number>()

  onMcpAuthUrl(listener: (ev: McpAuthUrlEvent) => void): () => void {
    this.mcpEmitter.on('auth-url', listener)
    return () => this.mcpEmitter.off('auth-url', listener)
  }

  /**
   * Open the MCP consent page for the user; the event still carries the URL
   * so the renderer can offer a fallback link. Only http(s) URLs — never
   * hand other schemes to the OS.
   */
  private relayMcpAuthUrl(ev: McpAuthUrlEvent): void {
    if (/^https?:\/\//i.test(ev.url)) shell.openExternal(ev.url).catch(() => {})
    this.mcpEmitter.emit('auth-url', ev)
  }

  /**
   * Surface a GitHub plugin update as an info event in the subchat whose
   * host noticed it. Every live host polls the same installed set, so
   * identical payloads within 30s are deduped across hosts.
   */
  private notifyGithubPluginsUpdated(subchatId: string, names: string[]): void {
    if (names.length === 0) return
    const key = [...names].sort().join(',')
    const now = Date.now()
    const last = this.pluginUpdateNotices.get(key)
    if (last != null && now - last < 30_000) return
    this.pluginUpdateNotices.set(key, now)
    this.emitUI(subchatId, {
      type: 'info',
      level: 'info',
      text: `GitHub plugins updated: ${names.join(', ')}`
    })
  }

  /**
   * IDE diagnostics for one absolute path. Routed via the subchat's own host
   * when a chat is selected, else the shared utility host — `root` carries
   * the workspace root explicitly so the language servers resolve against it
   * regardless of the serving host's cwd. `content` overrides the on-disk
   * file so unsaved editor buffers can be diagnosed.
   */
  async lspDiagnostics(
    subchatId: string | null,
    path: string,
    root: string,
    content?: string
  ): Promise<LspDiagnosticsResult> {
    const handle = subchatId ? await this.ensureHost(subchatId) : await this.ensureUtilityHost()
    // First call can spawn + initialize a language server, then wait up to
    // 8s for the publish — give the IPC round-trip comfortable headroom.
    return this.request<LspDiagnosticsResult>(
      handle,
      { t: 'lspDiagnostics', reqId: randomUUID(), path, root, content },
      45_000
    )
  }

  /** null subchatId = run against the utility host (no chat required). */
  async mcpStatus(subchatId: string | null): Promise<McpServerStatusInfo[]> {
    const handle = subchatId ? await this.ensureHost(subchatId) : await this.ensureUtilityHost()
    const all = await this.request<McpServerStatusInfo[]>(handle, {
      t: 'mcpStatus',
      reqId: randomUUID()
    })
    return all.map(withNeedsAuthHeuristic)
  }

  async mcpAuthenticate(
    subchatId: string | null,
    serverName: string
  ): Promise<McpServerStatusInfo> {
    if (!subchatId) {
      // Connectors-tab sign-in on an existing entry: if the server needs a
      // pre-registered OAuth client (the runtime's URL client ID would open
      // an error page), pin one and rerun the full connect flow — the host
      // must reboot to pick up the new clientId from mcp.json.
      const upgraded = await this.upgradedOAuthClientConfig(serverName)
      if (upgraded) return this.mcpConnect(serverName, upgraded, true)
    }
    const handle = subchatId ? await this.ensureHost(subchatId) : await this.ensureUtilityHost()
    // Human consent flow in a browser — outlive the host's own 4-minute cap
    // so the SDK's resolves-with-error status wins over an IPC timeout.
    const status = await this.request<McpServerStatusInfo>(
      handle,
      { t: 'mcpAuthenticate', reqId: randomUUID(), serverName },
      5 * 60_000
    )
    // Spread the fresh token to every other cwd's fingerprint (worktrees,
    // project roots) so existing hosts pick it up on their next boot.
    this.mirrorMcpTokensEverywhere()
    return status
  }

  /**
   * The global mcp.json entry with a freshly registered OAuth client pinned,
   * or null when no upgrade is needed (already pinned, CIMD-capable server,
   * token/stdio config) or registration failed. Best-effort: never throws.
   */
  private async upgradedOAuthClientConfig(serverName: string): Promise<McpServerConfig | null> {
    try {
      const config = (await readMcpJson()).mcpServers?.[serverName]
      if (!config?.url) return null
      const upgraded = await withRegisteredOAuthClient(config)
      return upgraded === config ? null : upgraded
    } catch {
      return null
    }
  }

  /**
   * Best-effort outward mirror of MCP OAuth tokens across every cwd a host
   * can boot with (home dir for the utility host, project roots, worktrees).
   */
  private mirrorMcpTokensEverywhere(): void {
    try {
      const db = getDb()
      const projectPaths = db.select({ path: schema.projects.path }).from(schema.projects).all()
      const worktreePaths = db
        .select({ worktreePath: schema.chats.worktreePath })
        .from(schema.chats)
        .all()
      const cwds = [
        os.homedir(),
        ...projectPaths.map((r) => r.path),
        ...worktreePaths.map((r) => r.worktreePath).filter((p): p is string => !!p)
      ]
      void mirrorMcpOAuthTokens(cwds)
    } catch {}
  }

  async mcpCancelAuth(
    subchatId: string | null,
    serverName: string
  ): Promise<{ cancelled: boolean }> {
    // With no subchat, prefer the pinned in-flight connect handle: it bypasses
    // the op queue (which may be blocked on the very OAuth being cancelled)
    // and is immune to ensureUtilityHost's preference for live chat hosts.
    const handle = subchatId
      ? await this.ensureHost(subchatId)
      : (this.mcpConnectHandles.get(serverName) ?? (await this.ensureUtilityHost()))
    if (handle.killed) return { cancelled: false }
    return this.request<{ cancelled: boolean }>(handle, {
      t: 'mcpCancelAuth',
      reqId: randomUUID(),
      serverName
    })
  }

  async mcpReconnect(subchatId: string | null, serverName: string): Promise<McpServerStatusInfo> {
    const handle = subchatId ? await this.ensureHost(subchatId) : await this.ensureUtilityHost()
    // Reconnects can involve slow remote servers; give them a minute.
    return this.request<McpServerStatusInfo>(
      handle,
      { t: 'mcpReconnect', reqId: randomUUID(), serverName },
      60_000
    )
  }

  /**
   * Persistently enable/disable an MCP server (SDK mcp-state.json, no mcp.json
   * edit). `mode: 'inherit'` clears the project override; `global: true`
   * writes the global default instead of a project override.
   */
  async mcpSetEnabled(
    subchatId: string | null,
    serverName: string,
    mode: 'enabled' | 'disabled' | 'inherit',
    global?: boolean
  ): Promise<McpServerStatusInfo> {
    const handle = subchatId ? await this.ensureHost(subchatId) : await this.ensureUtilityHost()
    // Enabling reconnects the server, which can involve slow remote endpoints.
    return this.request<McpServerStatusInfo>(
      handle,
      { t: 'mcpSetEnabled', reqId: randomUUID(), serverName, mode, global },
      60_000
    )
  }

  /**
   * Serializes restart-causing MCP operations so a Disconnect or raw mcp.json
   * save can't restart hosts out from under an in-flight connect/OAuth flow.
   */
  private mcpOpQueue: Promise<unknown> = Promise.resolve()

  private queueMcpOp<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.mcpOpQueue.then(fn)
    this.mcpOpQueue = task.catch(() => {})
    return task
  }

  /** Host running each in-flight connector OAuth, for deterministic cancel routing. */
  private mcpConnectHandles = new Map<string, HostHandle>()

  /**
   * Queued restartAll for global mcp.json edits: the config write itself can
   * happen immediately (hosts only read mcp.json at boot), but the restart
   * defers behind any in-flight connect so it can't kill that flow.
   */
  restartAllQueued(): Promise<void> {
    return this.queueMcpOp(async () => this.restartAll())
  }

  /**
   * Connect a server end-to-end and verify it: write the global mcp.json
   * entry, restart hosts, wait for the fresh utility host to load the server,
   * optionally run the OAuth consent flow, and return the final verified
   * status (connected + toolCount, or needsAuth/error/cancelled). Never
   * rejects for connection outcomes — failures come back as a status. Runs
   * entirely in the main process, so it survives the Settings dialog closing.
   */
  async mcpConnect(
    name: string,
    config: McpServerConfig,
    autoAuth: boolean
  ): Promise<McpServerStatusInfo> {
    return this.queueMcpOp(async () => {
      // Pre-register an OAuth client (RFC 7591) for servers that reject the
      // runtime's URL client ID on the authorize page — best-effort no-op
      // when the server supports CIMD or isn't an OAuth server at all. A
      // client already pinned on the existing entry is reused so reconnects
      // keep their sign-in (the OAuth token fingerprint includes clientId).
      if (autoAuth && config.url && !config.oauth) {
        try {
          const existing = (await readMcpJson()).mcpServers?.[name]
          if (existing?.url === config.url && existing.oauth) {
            config = { ...config, oauth: existing.oauth }
          }
        } catch {}
        config = await withRegisteredOAuthClient(config)
      }
      await updateMcpServers((servers) => {
        servers[name] = config
      })
      this.restartAll()
      let handle: HostHandle
      try {
        handle = await this.ensureUtilityHost()
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        return syntheticMcpFailureStatus(name, config, message)
      }
      // The host loads mcp.json at boot but connects servers asynchronously —
      // poll until this server settles (~18s budget).
      let settled: McpServerStatusInfo | undefined
      for (let i = 0; i < 24 && !settled; i++) {
        if (handle.killed) {
          return syntheticMcpFailureStatus(name, config, 'Agent host exited while connecting')
        }
        try {
          const all = await this.request<McpServerStatusInfo[]>(handle, {
            t: 'mcpStatus',
            reqId: randomUUID()
          })
          const info = all.find((s) => s.name === name)
          // The SDK's own needsAuth detection misses some platforms' error
          // phrasing (e.g. Netlify's "unauthenticated") — re-derive it so the
          // OAuth step below still triggers for them.
          if (isSettledMcpStatus(info)) settled = withNeedsAuthHeuristic(info)
        } catch {}
        if (!settled) await new Promise((resolve) => setTimeout(resolve, 750))
      }
      if (!settled) {
        return syntheticMcpFailureStatus(name, config, 'Timed out waiting for the server to load')
      }
      if (!settled.needsAuth || !autoAuth) return settled
      // OAuth consent flow — pin the handle so cancelAuth can reach this host
      // directly even while the op queue is blocked on this very flow.
      this.mcpConnectHandles.set(name, handle)
      try {
        const status = await this.request<McpServerStatusInfo>(
          handle,
          { t: 'mcpAuthenticate', reqId: randomUUID(), serverName: name },
          5 * 60_000
        )
        // Share the fresh sign-in with every project/worktree cwd fingerprint.
        this.mirrorMcpTokensEverywhere()
        return status
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        return syntheticMcpFailureStatus(name, config, message)
      } finally {
        this.mcpConnectHandles.delete(name)
      }
    })
  }

  /**
   * Drop a subchat's EventEmitter if nothing is subscribed, so the emitters
   * map doesn't accumulate an entry for every subchat ever touched. Live
   * subscriptions hold the emitter instance via closure, so it must stay;
   * emitterFor() recreates it transparently on next use.
   */
  private pruneEmitter(subchatId: string): void {
    const em = this.emitters.get(subchatId)
    if (em && em.listenerCount('event') === 0) this.emitters.delete(subchatId)
  }

  /** Stop the host for a subchat (e.g. on chat delete or app quit). */
  stopHost(subchatId: string): void {
    this.clearIdeNoteTimer(subchatId)
    this.writeBuffer.flush(subchatId)
    this.pruneEmitter(subchatId)
    const handle = this.hosts.get(subchatId)
    if (!handle) return
    this.sendCommand(handle, { t: 'shutdown' })
    setTimeout(() => {
      if (!handle.killed) handle.proc.kill()
    }, 2000)
    this.hosts.delete(subchatId)
  }

  /**
   * Stop a subchat's host and wait until the process has actually exited, so
   * callers can safely rewrite its working tree (e.g. snapshot rollback).
   * Never hangs: resolves after timeoutMs even if the exit event is lost.
   */
  async stopHostAndWait(subchatId: string, timeoutMs = 3000): Promise<void> {
    this.clearIdeNoteTimer(subchatId)
    this.writeBuffer.flush(subchatId)
    this.pruneEmitter(subchatId)
    // A host still booting is not in `hosts` yet; without waiting, the boot
    // would finish after this returns and leave a process running for a chat
    // (and working tree) the caller is about to delete or rewrite.
    const booting = this.bootingHosts.get(subchatId)
    if (booting) {
      await Promise.race([
        booting.then(
          () => {},
          () => {}
        ),
        new Promise<void>((resolve) => setTimeout(resolve, 10_000))
      ])
    }
    const handle = this.hosts.get(subchatId)
    this.hosts.delete(subchatId)
    if (!handle || handle.killed) return

    const exited = new Promise<void>((resolve) => {
      handle.proc.once('exit', () => resolve())
    })
    this.sendCommand(handle, { t: 'shutdown' })
    // Escalate to a hard kill before the outer timeout gives up on waiting.
    setTimeout(
      () => {
        if (!handle.killed) handle.proc.kill()
      },
      Math.max(500, timeoutMs - 1000)
    )
    await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))])
  }

  /** Restart hosts (e.g. after mcp.json change). */
  restartAll(): void {
    for (const id of [...this.hosts.keys()]) this.stopHost(id)
    if (this.utilityHost) {
      const h = this.utilityHost
      this.utilityHost = null
      this.sendCommand(h, { t: 'shutdown' })
      setTimeout(() => {
        if (!h.killed) h.proc.kill()
      }, 2000)
    }
  }

  /**
   * Restart only the hosts whose subchats belong to the given project (its
   * worktrees included). Falls back to stopping when the lookup fails.
   */
  restartByProject(projectPath: string): void {
    const db = getDb()
    for (const subchatId of [...this.hosts.keys()]) {
      const subchat = db
        .select({ chatId: schema.subchats.chatId })
        .from(schema.subchats)
        .where(eq(schema.subchats.id, subchatId))
        .get()
      const chat = subchat
        ? db
            .select({ projectId: schema.chats.projectId })
            .from(schema.chats)
            .where(eq(schema.chats.id, subchat.chatId))
            .get()
        : undefined
      const project = chat
        ? db
            .select({ path: schema.projects.path })
            .from(schema.projects)
            .where(eq(schema.projects.id, chat.projectId))
            .get()
        : undefined
      if (!project || project.path === projectPath) this.stopHost(subchatId)
    }
  }

  shutdownAll(): void {
    this.writeBuffer.flush()
    this.restartAll()
  }

  /**
   * Verify the bundled mastracode runtime can actually boot by ensuring the
   * utility host is up. Cheap when a host is already running.
   */
  async preflight(): Promise<{ ok: boolean; error?: string }> {
    try {
      await this.ensureUtilityHost()
      return { ok: true }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return { ok: false, error: this.lastBootError ?? message }
    }
  }

  /** Host used only for auth/model queries; cwd = home dir, never runs the agent. */
  private async ensureUtilityHost(): Promise<HostHandle> {
    // Hold boots during storage maintenance (see pruneStorage).
    if (this.pruneGate) await this.pruneGate.catch(() => {})
    // Prefer any live chat host to avoid an extra process.
    for (const handle of this.hosts.values()) {
      if (!handle.killed && handle.status === 'ready') return handle
    }
    if (this.utilityHost && !this.utilityHost.killed) {
      await this.utilityHost.readyPromise
      return this.utilityHost
    }
    const boot: HostBootConfig = { cwd: os.homedir(), yolo: false }
    const handle = this.spawnHost('__utility__', boot)
    this.utilityHost = handle
    handle.proc.on('exit', () => {
      if (this.utilityHost === handle) this.utilityHost = null
    })
    await handle.readyPromise
    return handle
  }
}

export const agentSessionManager = new AgentSessionManager()
