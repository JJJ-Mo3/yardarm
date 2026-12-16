/**
 * Wire protocol between the main process and the agent-host utilityProcess.
 * This file plus agent-host.ts are the only places that need to change when
 * the mastracode SDK changes.
 */
import type { KnowledgeNoteBoot } from './knowledge-notes'

/** main -> host */
export type HostCommand =
  | { t: 'send'; text: string; files?: FileAttachment[] }
  | {
      t: 'approve'
      toolCallId: string
      decision: 'approve' | 'decline' | 'always_allow_category'
      feedback?: string
    }
  | { t: 'alwaysAllowTool'; toolName: string }
  | { t: 'suspension'; toolCallId: string; resumeData: unknown }
  | { t: 'abort' }
  | { t: 'setMode'; mode: string }
  | { t: 'setModel'; modelId: string }
  | { t: 'setYolo'; yolo: boolean }
  /** Toggle prompt token compression + verbosity steering (global setting, fire-and-forget). */
  | { t: 'setCompression'; enabled: boolean; verbosity: boolean }
  /** Toggle the self-verification guidance (verify work before finishing) without a restart. */
  | { t: 'setVerification'; enabled: boolean; browser: boolean }
  /**
   * Toggle OS-level isolation (seatbelt/bwrap) for agent shell commands.
   * Request/response so availability failures surface to the UI.
   */
  | { t: 'setSandbox'; reqId: string; enabled: boolean; allowNetwork: boolean }
  | { t: 'setThinking'; level: string }
  | { t: 'newThread'; reqId: string }
  | { t: 'threadList'; reqId: string }
  | { t: 'threadSwitch'; reqId: string; threadId: string }
  | { t: 'threadRename'; reqId: string; title: string }
  | { t: 'threadClone'; reqId: string; sourceThreadId?: string; title?: string }
  /**
   * Fork support: bind this (fresh) host to a truncated clone of another
   * subchat's thread. Clones via the SDK (which binds the session to the
   * clone), deletes the clone's messages after the anchor, and returns the
   * clone id plus a source→clone message-id map for the retained prefix
   * (clones get fresh message ids).
   */
  | {
      t: 'forkThread'
      reqId: string
      sourceThreadId: string
      anchorMessageId: string
      title?: string
    }
  | { t: 'threadDelete'; reqId: string; threadId: string }
  /**
   * Rollback support: delete the agent's memory of every thread message after
   * the anchor (last surviving assistant message). The revert note itself is
   * delivered by the main process with the next message send.
   */
  | { t: 'rewindThread'; reqId: string; anchorMessageId: string }
  /**
   * Deliver an IDE-edit note to the agent: mid-run as a system-reminder
   * signal, or — when the session is idle with a bound thread — persisted
   * straight into the thread's memory for the next run. Never starts a run.
   * Responds with an IdeNoteResult; delivered: false when a tool
   * approval/suspension/abort is parked or no thread exists yet.
   */
  | { t: 'ideNote'; reqId: string; text: string }
  /**
   * "Send now": deliver a user message onto the ACTIVE run so the agent reads
   * it at its next step (the SDK joins a message sent mid-run to the running
   * turn as a while-active user signal). Responds with a SteerResult;
   * delivered: false — nothing sent — when no run is active or a tool
   * approval / suspension / abort is parked (sending would decline the gate).
   */
  | { t: 'steer'; reqId: string; text: string; files?: FileAttachment[] }
  /** Main's answer to a host 'resize-image' request (no data = could not resize). */
  | { t: 'resizeImageResult'; reqId: string; data?: string; mediaType?: string }
  | { t: 'getPermissions'; reqId: string }
  | {
      t: 'setPermission'
      reqId: string
      scope: 'tool' | 'category'
      name: string
      policy: PermissionPolicy
    }
  | { t: 'goalGet'; reqId: string }
  | { t: 'goalSet'; reqId: string; objective: string; judgeModelId?: string; maxRuns?: number }
  | { t: 'goalClear'; reqId: string }
  /** Adjust judge/max-runs or pause/resume the existing goal (status 'done' is judge-only). */
  | {
      t: 'goalUpdate'
      reqId: string
      judgeModelId?: string
      maxRuns?: number
      status?: 'active' | 'paused'
    }
  | { t: 'omGet'; reqId: string }
  | { t: 'omSet'; reqId: string; patch: OmRuntimePatch }
  | { t: 'listModels'; reqId: string }
  | { t: 'listCommands'; reqId: string }
  | { t: 'expandCommand'; reqId: string; name: string; args: string }
  | { t: 'reloadHooks'; reqId: string }
  | { t: 'resourceInfo'; reqId: string }
  | { t: 'listPlugins'; reqId: string }
  | {
      t: 'pluginInstall'
      reqId: string
      source: 'local' | 'github'
      pathOrUrl: string
      scope: PluginScope
    }
  | { t: 'pluginUninstall'; reqId: string; pluginId: string; scope: PluginScope }
  | { t: 'pluginSetEnabled'; reqId: string; pluginId: string; scope: PluginScope; enabled: boolean }
  | {
      t: 'pluginSetConfig'
      reqId: string
      pluginId: string
      scope: PluginScope
      key: string
      value: string | boolean
    }
  /** Chat-built workflows stored by the SDK (responds with WorkflowInfo[]). */
  | { t: 'workflowsList'; reqId: string }
  /** Run a stored workflow; inputJson is a JSON object string (responds with WorkflowRunResult). */
  | { t: 'workflowRun'; reqId: string; workflowId: string; inputJson?: string }
  | { t: 'workflowDelete'; reqId: string; workflowId: string }
  /** Read a stored workflow's editable definition (responds with WorkflowDefinitionResult). */
  | { t: 'workflowGet'; reqId: string; workflowId: string }
  /** Validated upsert of a workflow definition via addDynamicWorkflow (responds with { id }). */
  | { t: 'workflowSave'; reqId: string; definitionJson: string }
  /** Read session-state keys (notifications, smartEditing, sandboxAllowedPaths). */
  | { t: 'stateGet'; reqId: string }
  | { t: 'stateSet'; reqId: string; patch: SessionStatePatch }
  /** Context-window usage audit (/context) — responds with ContextUsageInfo. */
  | { t: 'contextUsage'; reqId: string }
  /** GitHub PR subscriptions for the active thread — responds with GithubPrStatusInfo. */
  | { t: 'githubPrStatus'; reqId: string }
  /**
   * Subscribe the active thread to a PR (owner/repo default to the workspace
   * origin remote). Responds with the refreshed GithubPrStatusInfo.
   */
  | {
      t: 'githubPrSubscribe'
      reqId: string
      number: number
      owner?: string
      repo?: string
      mode?: 'working' | 'review'
    }
  | { t: 'githubPrUnsubscribe'; reqId: string; number: number; owner?: string; repo?: string }
  /** Browse the SDK's knowledge nodes (experimental knowledge) — responds with KnowledgeListInfo. */
  | { t: 'knowledgeList'; reqId: string; scope?: KnowledgeScopeLevel }
  /** Detail for one knowledge node by handle — responds with KnowledgeEntryDetail. */
  | { t: 'knowledgeGet'; reqId: string; id: string }
  | { t: 'listSkills'; reqId: string }
  /** Activate a workspace skill: returns the display text + expanded content. */
  | { t: 'runSkill'; reqId: string; name: string; args: string }
  | { t: 'listPacks'; reqId: string }
  | { t: 'sttRegistry'; reqId: string }
  /**
   * Cloud STT: transcribe a recorded audio clip. provider/model are the
   * current voice settings, read by main at call time (hosts read
   * settings.json only at boot, but dictation must honor live edits).
   */
  | {
      t: 'transcribe'
      reqId: string
      /** Base64 audio (no data: prefix). */
      audioBase64: string
      /** e.g. 'audio/webm;codecs=opus' */
      mimeType: string
      provider?: string
      model?: string
    }
  | { t: 'authList'; reqId: string }
  /** OAuth accounts stored for each given provider (multi-account rotation). */
  | { t: 'authAccounts'; reqId: string; providers: string[] }
  | { t: 'authSet'; reqId: string; provider: string; key: string }
  | { t: 'authRemove'; reqId: string; provider: string }
  /** Credentials changed elsewhere — re-read auth.json and drop model caches. */
  | { t: 'authReload'; reqId: string }
  /** Set/delete process.env vars in the host (null deletes) and drop model caches. */
  | { t: 'setEnv'; reqId: string; vars: Record<string, string | null> }
  | { t: 'oauthProviders'; reqId: string }
  | { t: 'oauthLogin'; reqId: string; provider: string; authMode?: string }
  /** Answer a pending onPrompt of the login flow identified by reqId. */
  | { t: 'oauthPrompt'; reqId: string; value: string }
  /** Abort the login flow identified by reqId. */
  | { t: 'oauthCancel'; reqId: string }
  | { t: 'oauthLogout'; reqId: string; provider: string }
  /** Live MCP server statuses (empty array when the manager is unavailable). */
  | { t: 'mcpStatus'; reqId: string }
  /**
   * Run the OAuth flow for an MCP server that reported needsAuth. Resolves
   * with the final McpServerStatusInfo (inspect error/cancelled — the SDK
   * call never rejects); the authorization URL arrives as an mcp-auth-url
   * host message.
   */
  | { t: 'mcpAuthenticate'; reqId: string; serverName: string }
  | { t: 'mcpCancelAuth'; reqId: string; serverName: string }
  | { t: 'mcpReconnect'; reqId: string; serverName: string }
  /**
   * Persistently enable/disable an MCP server (SDK mcp-state.json) without
   * editing mcp.json. `mode: 'inherit'` clears this project's override so the
   * global default applies again; `global: true` writes the global default
   * instead of a project override. Enabling reconnects; disabling closes the
   * connection. Resolves with the server's updated McpServerStatusInfo.
   */
  | {
      t: 'mcpSetEnabled'
      reqId: string
      serverName: string
      mode: 'enabled' | 'disabled' | 'inherit'
      global?: boolean
    }
  /**
   * IDE diagnostics for one absolute file path via the SDK's LSP manager.
   * `root` bounds the LSP workspace-root walk (needed when the utility host
   * serves the request — its cwd is the home dir, not the workspace).
   * `content` overrides the on-disk file so unsaved editor buffers can be
   * diagnosed.
   */
  | { t: 'lspDiagnostics'; reqId: string; path: string; root?: string; content?: string }
  /** Enumerate the SDK's tool names grouped by category (responds with ToolCategoryTools[]). */
  | { t: 'listToolNames'; reqId: string }
  /**
   * Run mastracode storage maintenance (/prune). The host quiesces its
   * writers first, responds with PruneResult, then exits — callers must
   * treat the host as gone afterwards.
   */
  | { t: 'prune'; reqId: string; vacuum: boolean; keepMemory: boolean }
  /** Scaffold a new mastracode plugin into targetDir (responds with ScaffoldPluginResult). */
  | {
      t: 'scaffoldPlugin'
      reqId: string
      targetDir: string
      id?: string
      name?: string
      /** Project root relative targetDirs resolve against (defaults to the host cwd). */
      projectRoot?: string
    }
  | { t: 'shutdown' }

/** host -> main */
export type HostMessage =
  | {
      t: 'ready'
      threadId: string | null
      mode: string
      modelId: string
      state: Record<string, unknown>
    }
  | { t: 'boot-error'; error: string }
  /** Raw mastracode AgentControllerEvent (JSON-safe projection) */
  | { t: 'event'; ev: AgentControllerEventLike }
  | { t: 'response'; reqId: string; ok: boolean; data?: unknown; error?: string }
  /** Intermediate status of an OAuth login flow (reqId = the flow's id). */
  | {
      t: 'oauth-status'
      reqId: string
      kind: 'auth-url' | 'progress' | 'prompt'
      url?: string
      instructions?: string
      message?: string
      placeholder?: string
    }
  /** Cumulative estimated tokens saved by prompt compression since host start. */
  | { t: 'compression-stats'; tokensSaved: number }
  /**
   * Ask main to downscale an image (base64) a provider would reject — hosts
   * have no image codec. Answered with a 'resizeImageResult' command.
   */
  | { t: 'resize-image'; reqId: string; data: string; mediaType: string; maxEdge: number }
  /** The image guard changed images in an outgoing prompt (shown once in the transcript). */
  | { t: 'image-guard'; resized: number; dropped: number }
  /** Authorization URL for a pending mcpAuthenticate flow. */
  | { t: 'mcp-auth-url'; serverName: string; url: string }
  /** The SDK's background poll updated GitHub-installed plugins. */
  | { t: 'github-plugins-updated'; names: string[] }
  | { t: 'log'; level: 'info' | 'error'; msg: string }

/**
 * Loosely-typed view of mastracode's AgentControllerEvent union.
 * We match on the `type` discriminator and pass payloads through;
 * unknown event types are surfaced as raw events instead of crashing.
 */
export interface AgentControllerEventLike {
  type: string
  [key: string]: unknown
}

export interface ModelInfo {
  id: string
  provider: string
  modelName: string
  hasApiKey: boolean
  /** The provider's standard API-key env var (e.g. ANTHROPIC_API_KEY). */
  apiKeyEnvVar?: string
  useCount?: number
}

export interface AuthEntry {
  provider: string
  hasKey: boolean
}

/** One stored OAuth account for a provider (SDK auth.json multi-account registry). */
export interface OAuthAccountInfo {
  id: string
  label: string
  active: boolean
}

/**
 * Per-provider status of env-var-referenced API keys (Settings → API Keys).
 * Booleans only — env var values never leave the main process.
 */
export interface ProviderKeyEnvStatus {
  provider: string
  /** The provider's standard env var name, when known. */
  standardVar: string | null
  /** The standard var is set in the captured login-shell env. */
  standardDetected: boolean
  /** Explicit user mapping: env var name to read the key from. */
  mappedVar: string | null
  /** The mapped var is set in the captured login-shell env. */
  mappedResolved: boolean
}

/** An SDK OAuth provider (Anthropic, OpenAI Codex, GitHub Copilot). */
export interface OAuthProviderInfo {
  id: string
  name: string
  usesCallbackServer?: boolean
  authModes?: Array<{ id: string; name: string; description?: string }>
  loggedIn: boolean
  /**
   * Logged in, but the OAuth token is past expiry and a silent refresh
   * failed — the session is dead and the user must log in again.
   */
  expired?: boolean
}

/**
 * OAuth flow status relayed to the renderer. The host emits auth-url,
 * progress and prompt; done/error are synthesized in the main process when
 * the login request settles.
 */
export interface OAuthStatusEvent {
  flowId: string
  kind: 'auth-url' | 'progress' | 'prompt' | 'done' | 'error'
  url?: string
  instructions?: string
  message?: string
  placeholder?: string
}

/** Custom .md slash command discovered by the SDK loader. */
export interface SlashCommandInfo {
  name: string
  description: string
  namespace?: string
}

/** Result of an ideNote command; reason explains a held (undelivered) note. */
export interface IdeNoteResult {
  delivered: boolean
  /** 'mid-run' = signalled onto the live run; 'persisted' = written into thread memory. */
  mode?: 'mid-run' | 'persisted'
  reason?: 'idle' | 'approval' | 'suspension' | 'aborting'
}

/** Why a "Send now" (mid-run steer) was not delivered. */
export type SteerHoldReason = 'idle' | 'approval' | 'suspension' | 'aborting'

/** Result of a steer command. */
export interface SteerResult {
  delivered: boolean
  reason?: SteerHoldReason
}

/** A mastracode thread as listed for the Threads UI. */
export interface ThreadInfo {
  id: string
  title?: string
  createdAt: number
  updatedAt: number
  totalTokens?: number
  /** First user message, truncated — fallback display title. */
  preview?: string
  /** Whether this is the session's currently bound thread. */
  active: boolean
}

/** The durable goal objective for the session's active thread. */
export interface GoalInfo {
  objective: string
  status: 'active' | 'paused' | 'done'
  runsUsed: number
  maxRuns?: number
  judgeModelId?: string
  pausedReason?: string
  startedAt: number
  updatedAt: number
}

/** Observational Memory runtime config, read from live session state. */
export interface OmRuntimeInfo {
  observerModelId?: string
  reflectorModelId?: string
  observationThreshold?: number
  reflectionThreshold?: number
  cavemanObservations?: boolean
  omScope?: string
}

export type OmRuntimePatch = Partial<
  Pick<
    OmRuntimeInfo,
    | 'observerModelId'
    | 'reflectorModelId'
    | 'observationThreshold'
    | 'reflectionThreshold'
    | 'cavemanObservations'
  >
>

/** The session's live memory resource id. */
export interface ResourceInfo {
  resourceId: string
}

/** One declared config field on a plugin (plain JSON from the SDK). */
export interface PluginConfigOption {
  type: 'model' | 'boolean' | 'string'
  label?: string
  description?: string
  default?: string | boolean
}

/** A loaded mastracode plugin/skill pack. */
export interface PluginInfo {
  id: string
  name?: string
  description?: string
  scope: string
  status: string
  toolNames: string[]
  skillCount: number
  commandCount: number
  error?: string
  /** Declared config form; keys line up with configValues. */
  configSchema?: Record<string, PluginConfigOption>
  configValues?: Record<string, string | boolean | undefined>
}

/** Where a plugin is installed: global (~/.mastracode) or project-local. */
export type PluginScope = 'global' | 'project'

/** A chat-built workflow stored by the SDK (workflowsList response). */
export interface WorkflowInfo {
  id: string
  description?: string
  status: 'active' | 'archived'
  /** Step count derived from the stored graph, when available. */
  stepCount?: number
  createdAt?: number
  updatedAt?: number
}

/** Response payload of the `workflowGet` host command. */
export interface WorkflowDefinitionResult {
  /** Pretty-printed JSON of the editable definition fields (id, schemas, graph, …). */
  definitionJson: string
}

/** Response payload of the `workflowRun` host command. */
export interface WorkflowRunResult {
  status: string
  /** Per-step outcomes in execution order (from workflow-step-result events). */
  steps: Array<{ id: string; status: string }>
  /** Final run output, JSON-stringified when present. */
  resultJson?: string
  error?: string
}

/**
 * MCP OAuth authorization URL relayed to the renderer (the main process
 * already opened it in the system browser; the UI shows a fallback link).
 */
export interface McpAuthUrlEvent {
  subchatId: string
  serverName: string
  url: string
}

/** Wire-safe projection of the SDK's McpServerStatus. */
export interface McpServerStatusInfo {
  name: string
  connected: boolean
  connecting?: boolean
  toolCount: number
  toolNames: string[]
  transport: 'stdio' | 'http'
  error?: string
  /** Server requires OAuth before it can connect. */
  needsAuth?: boolean
  /** An OAuth flow is currently in progress for this server. */
  authenticating?: boolean
  /** The last OAuth flow was cancelled by the user (error is expected then). */
  cancelled?: boolean
  /** Persistently disabled via mcp-state.json (never connects until re-enabled). */
  disabled?: boolean
  /** Where the disable flag lives: this project's entry or the global section. */
  disabledScope?: 'project' | 'global'
  /** This project's explicit override; undefined means inheriting the global default. */
  projectOverride?: 'enabled' | 'disabled'
  /** The global default that applies when no project override exists. */
  globalDefault?: 'enabled' | 'disabled'
  /** All MCP servers are disabled by the global kill switch. */
  globalKillSwitch?: boolean
}

/** One measured contributor to the context window (SDK ContextAuditEntry). */
export interface ContextUsageEntry {
  id: string
  label: string
  /** Provenance: file path, server name, model id — whatever identifies the source. */
  detail?: string
  tokens: number
  /** Share of the audit total, 0-100. */
  percent: number
}

/** A category of contributors, e.g. all MCP tool definitions. */
export interface ContextUsageGroup {
  id: string
  label: string
  tokens: number
  percent: number
  entries: ContextUsageEntry[]
  /** Shown alongside the group when its numbers need qualifying. */
  note?: string
}

/**
 * Wire-safe projection of the SDK's ContextAudit (/context report). Token
 * counts are heuristic estimates; percentages are shares of the audited
 * total, not of the model's context window.
 */
export interface ContextUsageInfo {
  /** Context present before the first message: instructions, skills, tools. */
  startup: { tokens: number; percent: number; groups: ContextUsageGroup[] }
  /** Context accumulated by the session: conversation and observation memory. */
  accumulated: { tokens: number; percent: number; groups: ContextUsageGroup[] }
  totalTokens: number
}

/** One PR the active thread is subscribed to (SDK GithubPRSubscription projection). */
export interface GithubPrSubscriptionInfo {
  owner: string
  repo: string
  number: number
  /** working = agent acts on updates; review = notifications only. */
  mode: 'working' | 'review'
  subscribedAt?: string
  lastSyncAt?: string
  lastSyncStatus?: 'success' | 'error' | 'skipped'
  lastSyncError?: string
  /** e.g. open / closed / merged, from the last observed snapshot. */
  lastObservedState?: string
  lastObservedCiState?: string
  lastNotificationSummary?: string
}

/** GitHub PR subscription state for the active thread (/github popover). */
export interface GithubPrStatusInfo {
  /** GithubSignals is constructed (settings.json signals.experimentalGithubSignals). */
  enabled: boolean
  /** The background poller is currently running for this thread. */
  polling: boolean
  pollIntervalMs?: number
  subscriptions: GithubPrSubscriptionInfo[]
}

/** Scope level of the SDK's knowledge inspector. */
export type KnowledgeScopeLevel = 'org' | 'resource' | 'thread'

/** One knowledge node summary (/knowledge browser). */
export interface KnowledgeEntryInfo {
  handle: string
  name: string
  scopeLevel: KnowledgeScopeLevel
  updatedAt: string
  /** Observation records attached to the node (sampled count). */
  records?: number
}

/** Result of a knowledgeList host command. */
export interface KnowledgeListInfo {
  /** The SDK constructed a knowledge inspector for this workspace. */
  available: boolean
  /** Why the inspector (or the requested scope) has nothing to show. */
  unavailableReason?: string
  scopeLevel: KnowledgeScopeLevel
  /** Scope roots the inspector reports, with per-scope availability. */
  scopes: Array<{ level: KnowledgeScopeLevel; available: boolean; reason?: string }>
  entries: KnowledgeEntryInfo[]
}

/** One captured observation record in the knowledge detail pane. */
export interface KnowledgeRecordInfo {
  text: string
  capturedAt: string
  /** Human time qualifier the agent recorded, e.g. "last week". */
  when?: string
}

/** Result of a knowledgeGet host command. */
export interface KnowledgeEntryDetail {
  available: boolean
  unavailableReason?: string
  entry?: KnowledgeEntryInfo
  records: KnowledgeRecordInfo[]
  /** Records of other nodes that mention this one. */
  mentioning: KnowledgeRecordInfo[]
  content?: string
  contentTruncated?: boolean
  /** Outgoing targets + incoming parents (relationship preview). */
  related: KnowledgeEntryInfo[]
}

/** One IDE diagnostic. Positions are 1-based (Monaco marker convention). */
export interface LspDiagnosticInfo {
  line: number
  col: number
  endLine: number
  endCol: number
  severity: 'error' | 'warning' | 'info' | 'hint'
  message: string
  source?: string
}

/** Result of an lspDiagnostics host command. */
export interface LspDiagnosticsResult {
  diagnostics: LspDiagnosticInfo[]
  /** Set when no diagnostics could be produced (no server, unsupported file…). */
  unavailableReason?: string
  /** Set when the reason is an uninstalled optional server pack — the UI offers a download. */
  missingPackId?: string
}

/** Repository hosting provider a project's PR/MR features talk to. */
export type RepoProvider = 'github' | 'gitlab'

/** Per-project repo-host setting: auto-detect from the origin remote, or forced. */
export type RepoHostSetting = RepoProvider | 'auto'

/** Base64 file attachment for Session.sendMessage. */
export interface FileAttachment {
  data: string
  mediaType: string
  filename?: string
}

/** Session-state keys exposed to the UI (subset of MastraCodeState). */
export interface SessionStateInfo {
  notifications: 'bell' | 'system' | 'both' | 'off'
  smartEditing: boolean
  sandboxAllowedPaths: string[]
  /** Skip ~/.mastracode global instruction files for this session. */
  skipGlobalInstructions: boolean
}

export type SessionStatePatch = Partial<SessionStateInfo>

/**
 * Live OS-isolation status of the host's workspace sandbox (full sandbox
 * mode). Not part of mastracode session state — synthesized by the host.
 */
export interface SandboxRuntimeInfo {
  enabled: boolean
  allowNetwork: boolean
  available: boolean
  backend: 'seatbelt' | 'bwrap' | 'none'
  error?: string
}

/** A user-invocable workspace skill (SKILL.md). */
export interface SkillInfo {
  name: string
  description?: string
}

/** A built-in or custom model pack (per-mode model selections). */
export interface ModePackInfo {
  id: string
  name: string
  description?: string
  models: Record<string, string>
}

/** An Observational Memory model pack. */
export interface OmPackInfo {
  id: string
  name: string
  description?: string
  modelId: string
}

export interface PacksInfo {
  modePacks: ModePackInfo[]
  omPacks: OmPackInfo[]
}

/** An STT registry entry for the voice settings picker. */
export interface SttModelInfo {
  provider: string
  model: string
  label: string
  /** A usable API key exists (env var or stored apikey:<provider> — never OAuth). */
  hasKey: boolean
  /** Env var the host/CLI reads for this provider (e.g. GROQ_API_KEY). */
  envVar: string
}

export type PermissionPolicy = 'allow' | 'ask' | 'deny'

/** Tool categories mastracode groups permissions by. */
export const TOOL_CATEGORIES = ['read', 'edit', 'execute', 'mcp', 'other'] as const
export type ToolCategoryName = (typeof TOOL_CATEGORIES)[number]

/**
 * Snapshot of the session's tool-permission state: persisted rules (session
 * state, survive restarts with the thread) plus in-memory "always allow"
 * grants (reset when the agent process restarts).
 */
export interface PermissionsSnapshot {
  categories: Partial<Record<string, PermissionPolicy>>
  tools: Partial<Record<string, PermissionPolicy>>
  grantedCategories: string[]
  grantedTools: string[]
}

/**
 * A custom subagent definition (from .mastracode/agents/*.md), passed to the
 * SDK so the main agent can delegate tasks to it via the `subagent` tool.
 */
export interface SubagentDefinition {
  id: string
  name: string
  description: string
  instructions: string
  defaultModelId?: string
  maxSteps?: number
  /** Forked subagents inherit the parent conversation; instructions/model are ignored. */
  forked?: boolean
}

/** One SDK tool category with its member tool names (listToolNames response). */
export interface ToolCategoryTools {
  category: string
  label: string
  description: string
  tools: string[]
}

/** Response payload of the `prune` host command (log lines from runStorageMaintenance). */
export interface PruneResult {
  log: string[]
}

/** Response payload of the `scaffoldPlugin` host command. */
export interface ScaffoldPluginResult {
  path: string
}

/**
 * Factory harness setup mode: `platform` scaffolds sign into the Mastra
 * platform (hosted Postgres/sandboxes), `local` scaffolds self-host with
 * `--no-platform` (docker Postgres, local sandboxes).
 */
export type FactoryMode = 'platform' | 'local'

/** Factory harness config persisted in app_settings under the `factory` key. */
export interface FactoryConfig {
  /** Absolute path of the Factory server checkout, or null before setup. */
  dir: string | null
  mode: FactoryMode
}

/** Passed to the host via the YARDARM_BOOT env var (JSON). */
export interface HostBootConfig {
  cwd: string
  threadId?: string | null
  /**
   * Start on a brand-new thread instead of whatever the runtime would resume.
   * With no threadId the SDK picks the most recent thread for the working
   * directory — which belongs to another conversation whenever two subchats
   * share a folder (a side-question helper and its chat, or two chats without
   * worktrees). Set for every subchat that has no thread of its own yet.
   */
  freshThread?: boolean
  mode?: string
  modelId?: string
  yolo?: boolean
  thinkingLevel?: string
  /** OS-level isolation for agent shell commands (full sandbox mode). */
  sandbox?: { enabled: boolean; allowNetwork: boolean }
  /** Prompt token compression + verbosity steering (global, applied transiently per LLM call). */
  compression?: { enabled: boolean; verbosity: boolean }
  /** Custom subagent definitions (global + project .mastracode/agents). */
  subagents?: SubagentDefinition[]
  /**
   * Enable the SDK's built-in explore/plan/execute subagents when no custom
   * definitions exist (mirrors the CLI's preferences.subagentsEnabled gate;
   * the SDK enables natives by default, so omitting/false passes [] instead).
   */
  nativeSubagents?: boolean
  /**
   * Commit co-author identity for the SDK's commit guidance (the
   * Co-Authored-By trailer is unconditional prompt text; unset fields fall
   * back to the SDK default, mastra-platform[bot]).
   */
  coAuthor?: { name?: string; email?: string }
  /** Tool names removed from the agent's tool set before exposure to the model. */
  disabledTools?: string[]
  /** Inject the CONFIDENCE marker guidance (default on; app_settings opt-out). */
  confidenceGuidance?: boolean
  /**
   * Self-verification steering (verify work before finishing): opt-in via
   * app_settings `verifyWork` with a per-subchat override; browser adds the
   * browser-tools smoke-test sentence.
   */
  verification?: { enabled: boolean; browser: boolean }
  /**
   * User-authored knowledge notes for this project
   * (src/shared/knowledge-notes.ts): pinned bodies are inlined into the
   * system prompt, lookup notes are listed by title and served on demand by
   * the auto-approved knowledge_note_lookup extra tool. suggestGuidance asks
   * the agent for one-line "Suggested knowledge:" proposals (app_settings
   * `suggestKnowledge`, default on).
   */
  knowledgeNotes?: {
    pinned: KnowledgeNoteBoot[]
    lookup: KnowledgeNoteBoot[]
    suggestGuidance: boolean
  }
  /**
   * Inject the "Follow-up:" next-step marker guidance (default on;
   * app_settings `followUpSuggestions` opt-out). The renderer turns the
   * markers into composer-prefill chips (src/shared/follow-ups.ts).
   */
  followUpSuggestions?: boolean
  /**
   * Packaged builds only: absolute path to the vendored mastracode runtime
   * (Resources/agent-runtime). The host imports mastracode/@mastra/code-sdk
   * from its node_modules instead of the app's bundled tree.
   */
  agentRuntimePath?: string
  /**
   * Root of downloaded optional language-server packs
   * (<userData>/lsp-servers). See src/shared/lsp-packs.ts.
   */
  lspServersDir?: string
}
