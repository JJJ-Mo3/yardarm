/**
 * Agent router: the renderer's interface to a subchat's agent session — event
 * stream, sending and queueing prompts, approvals and suspensions, mode/model/
 * thinking state, goals, threads, and the other host commands.
 */
import { observable } from '@trpc/server/observable'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { getDb, schema } from '../../db'
import { agentSessionManager } from '../../agent/agent-session-manager'
import { onFocusChat, type FocusChatRequest } from '../../notifications'
import { captureCheckpoint } from '../../git/ops'
import { readSettings } from '../../mastra-config/settings-json'
import { MODES, type AgentUIEvent, type SubchatStatusInfo } from '../../../../shared/ui-message'
import { publicProcedure, router } from '../trpc'
import type { FileAttachment } from '../../../../shared/ipc-types'

function subchatCwd(subchatId: string): string | null {
  const db = getDb()
  const subchat = db.select().from(schema.subchats).where(eq(schema.subchats.id, subchatId)).get()
  if (!subchat) return null
  const chat = db.select().from(schema.chats).where(eq(schema.chats.id, subchat.chatId)).get()
  if (!chat) return null
  if (chat.worktreePath) return chat.worktreePath
  const project = db
    .select()
    .from(schema.projects)
    .where(eq(schema.projects.id, chat.projectId))
    .get()
  return project?.path ?? null
}

const attachmentList = z.array(
  z.object({
    data: z.string().min(1),
    mediaType: z.string().min(1),
    filename: z.string().optional()
  })
)

/**
 * Save a message's attachments into the chat's working directory and append
 * the note naming their paths (see attachment-store.ts). The transcript keeps
 * showing the original text: displayText is pinned to it when a note is added.
 */
async function withSavedAttachments(input: {
  subchatId: string
  content: string
  displayText?: string
  files?: FileAttachment[]
  textFiles?: FileAttachment[]
}): Promise<{ content: string; displayText?: string }> {
  const all = [...(input.textFiles ?? []), ...(input.files ?? [])]
  if (all.length === 0) return { content: input.content, displayText: input.displayText }
  const note = await agentSessionManager.saveAttachments(input.subchatId, all)
  if (!note) return { content: input.content, displayText: input.displayText }
  return {
    content: `${input.content}\n\n${note}`,
    displayText: input.displayText ?? input.content
  }
}

export const agentRouter = router({
  /** Live event stream for one subchat. Seeds history + current state first. */
  stream: publicProcedure.input(z.object({ subchatId: z.string() })).subscription(({ input }) => {
    return observable<AgentUIEvent>((emit) => {
      const { subchatId } = input

      // Seed: full history, status, meta, and any pending gates.
      emit.next({ type: 'messages-reset', messages: agentSessionManager.loadMessages(subchatId) })
      emit.next({ type: 'status', status: agentSessionManager.status(subchatId) })
      // Always seed meta: DB row as the base, live host values (minus undefined
      // keys, which would clobber the base on spread) on top.
      const live = agentSessionManager.meta(subchatId) ?? {}
      const defined = Object.fromEntries(Object.entries(live).filter(([, v]) => v !== undefined))
      emit.next({
        type: 'session-meta',
        meta: { ...agentSessionManager.persistedMeta(subchatId), ...defined }
      })
      const tasks = agentSessionManager.tasks(subchatId)
      if (tasks.length > 0) emit.next({ type: 'task-list', tasks })
      if (agentSessionManager.isRunning(subchatId)) emit.next({ type: 'run-started' })
      for (const ev of agentSessionManager.pendingApprovals(subchatId)) emit.next(ev)
      const queued = agentSessionManager.queuedPrompts(subchatId)
      if (queued.length > 0) emit.next({ type: 'queued-prompts', items: queued })

      const off = agentSessionManager.onEvents(subchatId, (ev) => emit.next(ev))
      return off
    })
  }),

  /** Cross-chat live status: seeds a snapshot of all hosts, then streams changes. */
  statusAll: publicProcedure.subscription(() => {
    return observable<SubchatStatusInfo>((emit) => {
      for (const info of agentSessionManager.statusSnapshot()) emit.next(info)
      return agentSessionManager.onStatus((info) => emit.next(info))
    })
  }),

  /**
   * Inbox data across all projects: running state and pending approvals /
   * questions of every live agent host, plus titles for the chats the
   * renderer flagged as finished-but-not-viewed. Nothing is reported for
   * chats whose host is not running in this session.
   */
  inbox: publicProcedure
    .input(z.object({ unseenChatIds: z.array(z.string()).max(500).default([]) }))
    .query(({ input }) => agentSessionManager.inboxSnapshot(input.unseenChatIds)),

  /** Fired when a desktop notification is clicked; the renderer selects the chat. */
  focusRequests: publicProcedure.subscription(() => {
    return observable<FocusChatRequest>((emit) => {
      return onFocusChat((req) => emit.next(req))
    })
  }),

  send: publicProcedure
    .input(
      z.object({
        subchatId: z.string(),
        content: z.string().min(1),
        /** Transcript text (e.g. `Review: PR #42`) when content is an expanded prompt. */
        displayText: z.string().optional(),
        /** Render the transcript entry as a muted marker line instead of a user bubble. */
        displayKind: z.literal('marker').optional(),
        files: attachmentList.optional(),
        /**
         * Text attachments the renderer already inlined into `content`; sent
         * again only so they can be saved beside the native files.
         */
        textFiles: attachmentList.optional()
      })
    )
    .mutation(async ({ input }) => {
      const withNote = await withSavedAttachments(input)
      // Queues behind an active run (dismissable, flushed FIFO on run end);
      // sends immediately when idle. Checkpoint capture happens at send time
      // inside the manager.
      await agentSessionManager.sendOrQueue(
        input.subchatId,
        withNote.content,
        input.files,
        withNote.displayText,
        input.displayKind
      )
      return { ok: true }
    }),

  /**
   * "Send now": deliver a queued prompt (by id) or fresh composer text onto
   * the active run so the agent reads it at its next step. Returns
   * delivered: false with a reason when it could not (no active run, pending
   * approval or question, abort in flight); composer text is then queued or
   * sent normally (`queued: true`) and a queued prompt stays queued.
   */
  sendNow: publicProcedure
    .input(
      z
        .object({
          subchatId: z.string(),
          queuedId: z.string().optional(),
          content: z.string().min(1).optional(),
          displayText: z.string().optional(),
          files: attachmentList.optional(),
          textFiles: attachmentList.optional()
        })
        .refine((v) => (v.queuedId === undefined) !== (v.content === undefined), {
          message: 'Provide exactly one of queuedId or content'
        })
    )
    .mutation(async ({ input }) => {
      if (input.queuedId !== undefined) {
        return agentSessionManager.sendNow(input.subchatId, { queuedId: input.queuedId })
      }
      const withNote = await withSavedAttachments({
        subchatId: input.subchatId,
        content: input.content ?? '',
        displayText: input.displayText,
        files: input.files,
        textFiles: input.textFiles
      })
      return agentSessionManager.sendNow(input.subchatId, {
        content: withNote.content,
        files: input.files,
        displayText: withNote.displayText
      })
    }),

  /** Remove a queued prompt before it sends. */
  dismissQueued: publicProcedure
    .input(z.object({ subchatId: z.string(), id: z.string() }))
    .mutation(({ input }) => {
      agentSessionManager.dismissQueuedPrompt(input.subchatId, input.id)
      return { ok: true }
    }),

  /** Move a queued prompt before another queued prompt (or to the end). */
  reorderQueued: publicProcedure
    .input(z.object({ subchatId: z.string(), id: z.string(), beforeId: z.string().optional() }))
    .mutation(({ input }) => {
      agentSessionManager.reorderQueuedPrompt(input.subchatId, input.id, input.beforeId)
      return { ok: true }
    }),

  /** Edit a queued prompt's text before it sends (plain prompts only). */
  updateQueued: publicProcedure
    .input(z.object({ subchatId: z.string(), id: z.string(), text: z.string().min(1) }))
    .mutation(({ input }) => {
      agentSessionManager.editQueuedPrompt(input.subchatId, input.id, input.text)
      return { ok: true }
    }),

  approve: publicProcedure
    .input(
      z.object({
        subchatId: z.string(),
        toolCallId: z.string(),
        decision: z.enum(['approve', 'decline', 'always_allow_category']),
        feedback: z.string().optional(),
        alwaysAllowToolName: z.string().optional()
      })
    )
    .mutation(async ({ input }) => {
      if (input.alwaysAllowToolName) {
        await agentSessionManager.alwaysAllowTool(input.subchatId, input.alwaysAllowToolName)
      }
      await agentSessionManager.approve(
        input.subchatId,
        input.toolCallId,
        input.decision,
        input.feedback
      )
      return { ok: true }
    }),

  respondSuspension: publicProcedure
    .input(
      z.object({
        subchatId: z.string(),
        toolCallId: z.string(),
        resumeData: z.unknown(),
        toolName: z.string().optional()
      })
    )
    .mutation(async ({ input }) => {
      await agentSessionManager.respondSuspension(
        input.subchatId,
        input.toolCallId,
        input.resumeData,
        input.toolName
      )
      return { ok: true }
    }),

  abort: publicProcedure.input(z.object({ subchatId: z.string() })).mutation(({ input }) => {
    agentSessionManager.abort(input.subchatId)
    return { ok: true }
  }),

  setMode: publicProcedure
    .input(z.object({ subchatId: z.string(), modeId: z.enum(MODES) }))
    .mutation(async ({ input }) => {
      await agentSessionManager.setMode(input.subchatId, input.modeId)
      return { ok: true }
    }),

  setModel: publicProcedure
    .input(z.object({ subchatId: z.string(), modelId: z.string() }))
    .mutation(async ({ input }) => {
      await agentSessionManager.setModel(input.subchatId, input.modelId)
      return { ok: true }
    }),

  setYolo: publicProcedure
    .input(z.object({ subchatId: z.string(), yolo: z.boolean() }))
    .mutation(async ({ input }) => {
      await agentSessionManager.setYolo(input.subchatId, input.yolo)
      return { ok: true }
    }),

  /** Per-subchat self-verification override + the resolved effective value. */
  verifyWork: publicProcedure
    .input(z.object({ subchatId: z.string() }))
    .query(({ input }) => agentSessionManager.getVerifyWork(input.subchatId)),

  /** Set/clear the per-subchat self-verification override (null = follow global). */
  setVerifyWork: publicProcedure
    .input(z.object({ subchatId: z.string(), value: z.boolean().nullable() }))
    .mutation(async ({ input }) => {
      await agentSessionManager.setVerifyWork(input.subchatId, input.value)
      return { ok: true }
    }),

  /** Per-subchat tasks auto-continue override + the resolved effective value. */
  autoContinue: publicProcedure
    .input(z.object({ subchatId: z.string() }))
    .query(({ input }) => agentSessionManager.getAutoContinue(input.subchatId)),

  /** Set/clear the per-subchat tasks auto-continue override (null = follow global). */
  setAutoContinue: publicProcedure
    .input(z.object({ subchatId: z.string(), value: z.boolean().nullable() }))
    .mutation(({ input }) => {
      agentSessionManager.setAutoContinue(input.subchatId, input.value)
      return { ok: true }
    }),

  /**
   * Global token-compression settings (compression + verbosity steering):
   * persist to app_settings and broadcast to all live hosts in one place so
   * the two can't drift.
   */
  setTokenCompression: publicProcedure
    .input(z.object({ enabled: z.boolean(), verbosity: z.boolean() }))
    .mutation(({ input }) => {
      const db = getDb()
      const value = JSON.stringify({ enabled: input.enabled, verbosity: input.verbosity })
      const existing = db
        .select()
        .from(schema.appSettings)
        .where(eq(schema.appSettings.key, 'tokenCompression'))
        .get()
      if (existing) {
        db.update(schema.appSettings)
          .set({ value })
          .where(eq(schema.appSettings.key, 'tokenCompression'))
          .run()
      } else {
        db.insert(schema.appSettings).values({ key: 'tokenCompression', value }).run()
      }
      agentSessionManager.setCompressionAll(input.enabled, input.verbosity)
      return { ok: true }
    }),

  /** Global disabled-tool names (removed from the agent's tool set at host boot). */
  getDisabledTools: publicProcedure.query(() => {
    return agentSessionManager.getDisabledTools()
  }),

  /** Persist the disabled-tool list; restarts every agent host to apply it. */
  setDisabledTools: publicProcedure
    .input(z.object({ tools: z.array(z.string()) }))
    .mutation(({ input }) => {
      agentSessionManager.setDisabledTools(input.tools)
      return { ok: true }
    }),

  /** SDK tool names grouped by category, for the disable-tools settings UI. */
  listToolNames: publicProcedure.query(async () => {
    return agentSessionManager.listToolNames()
  }),

  /**
   * Run mastracode storage maintenance (/prune). Stops every running agent
   * while it holds the databases; returns the maintenance log lines.
   */
  prune: publicProcedure
    .input(z.object({ vacuum: z.boolean(), keepMemory: z.boolean() }))
    .mutation(async ({ input }) => {
      return agentSessionManager.pruneStorage(input)
    }),

  /** Toggle full sandbox mode; returns the truthful applied status. */
  setSandbox: publicProcedure
    .input(z.object({ subchatId: z.string(), enabled: z.boolean(), allowNetwork: z.boolean() }))
    .mutation(async ({ input }) => {
      return agentSessionManager.setSandbox(input.subchatId, input.enabled, input.allowNetwork)
    }),

  setThinking: publicProcedure
    .input(z.object({ subchatId: z.string(), level: z.string() }))
    .mutation(async ({ input }) => {
      await agentSessionManager.setThinking(input.subchatId, input.level)
      return { ok: true }
    }),

  listModels: publicProcedure
    .input(z.object({ subchatId: z.string().optional() }).optional())
    .query(async ({ input }) => {
      return agentSessionManager.listModels(input?.subchatId)
    }),

  newThread: publicProcedure
    .input(z.object({ subchatId: z.string() }))
    .mutation(async ({ input }) => {
      return agentSessionManager.newThread(input.subchatId)
    }),

  listThreads: publicProcedure
    .input(z.object({ subchatId: z.string() }))
    .query(async ({ input }) => {
      return agentSessionManager.listThreads(input.subchatId)
    }),

  switchThread: publicProcedure
    .input(z.object({ subchatId: z.string(), threadId: z.string() }))
    .mutation(async ({ input }) => {
      return agentSessionManager.switchThread(input.subchatId, input.threadId)
    }),

  /** Renames the subchat's active thread (SDK constraint). */
  renameThread: publicProcedure
    .input(z.object({ subchatId: z.string(), title: z.string().min(1) }))
    .mutation(async ({ input }) => {
      await agentSessionManager.renameThread(input.subchatId, input.title)
      return { ok: true }
    }),

  cloneThread: publicProcedure
    .input(
      z.object({
        subchatId: z.string(),
        sourceThreadId: z.string().optional(),
        title: z.string().optional()
      })
    )
    .mutation(async ({ input }) => {
      return agentSessionManager.cloneThread(input.subchatId, input.sourceThreadId, input.title)
    }),

  deleteThread: publicProcedure
    .input(z.object({ subchatId: z.string(), threadId: z.string() }))
    .mutation(async ({ input }) => {
      return agentSessionManager.deleteThread(input.subchatId, input.threadId)
    }),

  /** The active thread's goal objective, or null. */
  goalGet: publicProcedure.input(z.object({ subchatId: z.string() })).query(async ({ input }) => {
    return agentSessionManager.goalGet(input.subchatId)
  }),

  /** Set a goal. Judge model / max turns default from global settings. */
  goalSet: publicProcedure
    .input(
      z.object({
        subchatId: z.string(),
        objective: z.string().min(1),
        judgeModelId: z.string().optional(),
        maxRuns: z.number().int().positive().optional(),
        /** Kick off a run toward the goal right away (idle subchats only). */
        start: z.boolean().optional()
      })
    )
    .mutation(async ({ input }) => {
      let judgeModelId = input.judgeModelId
      let maxRuns = input.maxRuns
      if (!judgeModelId || maxRuns === undefined) {
        const settings = await readSettings()
        judgeModelId = judgeModelId ?? settings.models?.goalJudgeModel ?? undefined
        maxRuns = maxRuns ?? settings.models?.goalMaxTurns ?? undefined
      }
      // Without a judge model the SDK treats the goal as a no-op.
      if (!judgeModelId) {
        const meta = agentSessionManager.meta(input.subchatId)
        judgeModelId = meta?.modelId
      }
      const goal = await agentSessionManager.goalSet(
        input.subchatId,
        input.objective,
        judgeModelId,
        maxRuns
      )
      if (input.start) {
        await agentSessionManager.startGoalRun(input.subchatId, 'Begin working toward the goal.')
      }
      return goal
    }),

  goalClear: publicProcedure
    .input(z.object({ subchatId: z.string() }))
    .mutation(async ({ input }) => {
      await agentSessionManager.goalClear(input.subchatId)
      return { ok: true }
    }),

  /** Pause/resume the goal or adjust its judge model / max runs. */
  goalUpdate: publicProcedure
    .input(
      z.object({
        subchatId: z.string(),
        judgeModelId: z.string().optional(),
        maxRuns: z.number().int().positive().optional(),
        status: z.enum(['active', 'paused']).optional()
      })
    )
    .mutation(async ({ input }) => {
      const goal = await agentSessionManager.goalUpdate(input.subchatId, {
        judgeModelId: input.judgeModelId,
        maxRuns: input.maxRuns,
        status: input.status
      })
      // Resuming shouldn't need a follow-up prompt: pick the work back up now.
      if (input.status === 'active') {
        await agentSessionManager.startGoalRun(input.subchatId, 'Continue working toward the goal.')
      }
      return goal
    }),

  /** Observational Memory runtime config from live session state. */
  omGet: publicProcedure.input(z.object({ subchatId: z.string() })).query(async ({ input }) => {
    return agentSessionManager.omGet(input.subchatId)
  }),

  omSet: publicProcedure
    .input(
      z.object({
        subchatId: z.string(),
        patch: z.object({
          observerModelId: z.string().optional(),
          reflectorModelId: z.string().optional(),
          // Min 1000: the SDK sizes its OM buffer at 20% of the threshold (with a
          // 2000-token activation window), so tiny values break Memory validation.
          observationThreshold: z.number().int().min(1000).optional(),
          reflectionThreshold: z.number().int().min(1000).optional(),
          cavemanObservations: z.boolean().optional()
        })
      })
    )
    .mutation(async ({ input }) => {
      return agentSessionManager.omSet(input.subchatId, input.patch)
    }),

  /** Tool-permission rules (persisted in session state) + session grants. */
  getPermissions: publicProcedure
    .input(z.object({ subchatId: z.string() }))
    .query(async ({ input }) => {
      return agentSessionManager.getPermissions(input.subchatId)
    }),

  setPermission: publicProcedure
    .input(
      z.object({
        subchatId: z.string(),
        scope: z.enum(['tool', 'category']),
        name: z.string().min(1),
        policy: z.enum(['allow', 'ask', 'deny'])
      })
    )
    .mutation(async ({ input }) => {
      return agentSessionManager.setPermission(
        input.subchatId,
        input.scope,
        input.name,
        input.policy
      )
    }),

  /** Session-state keys surfaced to the UI (notifications, smartEditing, sandbox paths). */
  stateGet: publicProcedure.input(z.object({ subchatId: z.string() })).query(async ({ input }) => {
    return agentSessionManager.stateGet(input.subchatId)
  }),

  /** Context-window usage audit for the /context popover. */
  contextUsage: publicProcedure
    .input(z.object({ subchatId: z.string() }))
    .query(async ({ input }) => {
      return agentSessionManager.contextUsage(input.subchatId)
    }),

  /** GitHub PR subscriptions for this subchat's active thread. */
  githubPrStatus: publicProcedure
    .input(z.object({ subchatId: z.string() }))
    .query(async ({ input }) => {
      return agentSessionManager.githubPrStatus(input.subchatId)
    }),

  githubPrSubscribe: publicProcedure
    .input(
      z.object({
        subchatId: z.string(),
        number: z.number().int().positive(),
        mode: z.enum(['working', 'review']).optional(),
        owner: z.string().optional(),
        repo: z.string().optional()
      })
    )
    .mutation(async ({ input }) => {
      return agentSessionManager.githubPrSubscribe(
        input.subchatId,
        input.number,
        input.mode,
        input.owner,
        input.repo
      )
    }),

  githubPrUnsubscribe: publicProcedure
    .input(
      z.object({
        subchatId: z.string(),
        number: z.number().int().positive(),
        owner: z.string().optional(),
        repo: z.string().optional()
      })
    )
    .mutation(async ({ input }) => {
      return agentSessionManager.githubPrUnsubscribe(
        input.subchatId,
        input.number,
        input.owner,
        input.repo
      )
    }),

  /** Knowledge browser (/knowledge dialog; opt-in via experimental knowledge). */
  knowledgeList: publicProcedure
    .input(
      z.object({ subchatId: z.string(), scope: z.enum(['org', 'resource', 'thread']).optional() })
    )
    .query(async ({ input }) => {
      return agentSessionManager.knowledgeList(input.subchatId, input.scope)
    }),

  knowledgeGet: publicProcedure
    .input(z.object({ subchatId: z.string(), id: z.string().min(1) }))
    .query(async ({ input }) => {
      return agentSessionManager.knowledgeGet(input.subchatId, input.id)
    }),

  stateSet: publicProcedure
    .input(
      z.object({
        subchatId: z.string(),
        patch: z.object({
          notifications: z.enum(['bell', 'system', 'both', 'off']).optional(),
          smartEditing: z.boolean().optional(),
          sandboxAllowedPaths: z.array(z.string()).optional(),
          skipGlobalInstructions: z.boolean().optional()
        })
      })
    )
    .mutation(async ({ input }) => {
      return agentSessionManager.stateSet(input.subchatId, input.patch)
    }),

  /** User-invocable workspace skills (SKILL.md) in this subchat's worktree. */
  listSkills: publicProcedure
    .input(z.object({ subchatId: z.string() }))
    .query(async ({ input }) => {
      return agentSessionManager.listSkills(input.subchatId)
    }),

  /** Activate a skill and send it as a prompt. */
  runSkill: publicProcedure
    .input(z.object({ subchatId: z.string(), name: z.string().min(1), args: z.string() }))
    .mutation(async ({ input }) => {
      const cwd = subchatCwd(input.subchatId)
      const checkpointRef = cwd ? await captureCheckpoint(cwd) : null
      await agentSessionManager.runSkill(
        input.subchatId,
        input.name,
        input.args,
        checkpointRef ?? undefined
      )
      return { ok: true }
    }),

  /** Custom .md slash commands available in this subchat's worktree. */
  listCommands: publicProcedure
    .input(z.object({ subchatId: z.string() }))
    .query(async ({ input }) => {
      return agentSessionManager.listCommands(input.subchatId)
    }),

  /** Expand a custom command and send it as a prompt. */
  runCommand: publicProcedure
    .input(z.object({ subchatId: z.string(), name: z.string().min(1), args: z.string() }))
    .mutation(async ({ input }) => {
      const cwd = subchatCwd(input.subchatId)
      const checkpointRef = cwd ? await captureCheckpoint(cwd) : null
      await agentSessionManager.runCommand(
        input.subchatId,
        input.name,
        input.args,
        checkpointRef ?? undefined
      )
      return { ok: true }
    })
})
