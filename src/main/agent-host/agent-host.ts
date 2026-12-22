/**
 * Agent host — runs inside an Electron utilityProcess, one per active chat.
 *
 * Boots mastracode with cwd pointed at the chat's git worktree and bridges
 * the interactive Session API to the main process over parentPort messages.
 * This is the single integration point with the mastracode SDK.
 */
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type {
  HostBootConfig,
  HostCommand,
  HostMessage,
  LspDiagnosticsResult,
  SandboxRuntimeInfo,
  SttModelInfo
} from '../../shared/ipc-types'
import { z } from 'zod'
import { patchApprovalRunBudget } from './approval-run-budget'
import { CONFIDENCE_GUIDANCE, CONFIDENCE_GUIDANCE_PREFIX } from '../../shared/confidence'
import {
  PLAN_APPROVED_GUIDANCE,
  PLAN_APPROVED_GUIDANCE_PREFIX,
  PLAN_ESTIMATE_GUIDANCE,
  PLAN_ESTIMATE_GUIDANCE_PREFIX
} from '../../shared/plan-goal'
import { FOLLOW_UP_GUIDANCE } from '../../shared/follow-ups'
import {
  buildKnowledgeBlock,
  KNOWLEDGE_BLOCK_PREFIX,
  KNOWLEDGE_LOOKUP_TOOL_NAME,
  SUGGEST_KNOWLEDGE_GUIDANCE
} from '../../shared/knowledge-notes'
import { buildVerificationGuidance } from '../../shared/verification'
import {
  installCoordinatedTokenRefresh,
  isExpiredOAuth,
  KEEP_FRESH_INTERVAL_MS,
  type AuthStorageLike
} from './auth-token-refresh'
import { createCompressionProcessor } from './compression-processor'
import { wrapFetchWithImageGuard } from './image-fetch-guard'
import {
  countPlanModeHeadings,
  fixStaleModePrompt,
  type ModePromptMessage
} from './mode-prompt-fix'
import {
  guardPromptImages,
  type GuardPromptMessage,
  type ImageResizer,
  type ResizedImage
} from './image-guard'
import {
  fallbackLanguageId,
  findExecutable,
  lspUriCandidates,
  mapLspDiagnostics
} from './lsp-diagnostics'
import { LSP_PACKS, type LspPackId } from '../../shared/lsp-packs'
import { resolvePackEntry } from './lsp-pack-resolve'
import { installNoTimeoutFetch } from './no-timeout-fetch'
import { RETRIEVAL_TOOL_NAME } from './prompt-compression'
import { createRetrievalStore } from './retrieval-store'
import { RunStallTracker } from './run-stall-watchdog'
import { STALL_ERROR_MARKER } from '../../shared/stall-error'
import { SandboxIsolationManager, type WorkspaceLike } from './sandbox-isolation'
import {
  buildSttRequest,
  envVarFor,
  httpErrorMessage,
  missingKeyMessage,
  parseDeepgramTranscription,
  parseOpenAiTranscription,
  resolveSttApiKey
} from './stt-transcribe'
import { shouldAutoApprove } from './task-auto-approve'

// The SDK drives model requests through globalThis.fetch; disable undici's
// ~300s idle timeouts so slow local models can't die with "terminated".
installNoTimeoutFetch()

// Network-level image guard, installed at load time so every model request
// from this process is covered — including ones the prompt-level guard never
// sees (Observational Memory's observer/reflector, the goal judge, subagents,
// title generation). The resizer is wired in once the host has booted; until
// then requests pass straight through.
let hostImageResizer: ImageResizer | null = null
let hostImageReport: ((result: { resized: number; dropped: number }) => void) | null = null
globalThis.fetch = wrapFetchWithImageGuard(
  globalThis.fetch,
  (data, mediaType, maxEdge) =>
    hostImageResizer ? hostImageResizer(data, mediaType, maxEdge) : Promise.resolve(null),
  (result) => hostImageReport?.(result),
  () => hostImageResizer !== null
)

/**
 * Packaged builds: root of the vendored mastracode runtime
 * (Resources/agent-runtime). Unset in dev, where bare specifiers resolve
 * normally from the app's node_modules.
 */
let runtimeDir: string | undefined

/**
 * Root of downloaded optional language-server packs
 * (<userData>/lsp-servers). See src/shared/lsp-packs.ts.
 */
let lspServersDir: string | undefined

/** Resolve an exports-map entry, preferring the import condition. */
function resolveExportTarget(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    const v = value as Record<string, unknown>
    return resolveExportTarget(v.import) ?? resolveExportTarget(v.default)
  }
  return undefined
}

/**
 * Import a module from the vendored agent runtime when packaged. The app
 * bundle's own node_modules tree is mis-linked by electron-builder's pnpm
 * walker (wrong @ai-sdk/* versions nested together), so the packaged host
 * must load mastracode/@mastra/code-sdk from Resources/agent-runtime instead.
 */
async function runtimeImport<T>(spec: string): Promise<T> {
  if (!runtimeDir) return (await import(spec)) as T
  const m = /^((?:@[^/]+\/)?[^/]+)(\/.+)?$/.exec(spec)
  if (!m) throw new Error(`Invalid module specifier: ${spec}`)
  const pkgDir = path.join(runtimeDir, 'node_modules', m[1])
  const pkg = JSON.parse(readFileSync(path.join(pkgDir, 'package.json'), 'utf8')) as {
    main?: string
    exports?: Record<string, unknown>
  }
  const key = m[2] ? `.${m[2]}` : '.'
  let target = pkg.exports ? resolveExportTarget(pkg.exports[key]) : undefined
  if (!target && pkg.exports && m[2]) {
    // Literal "./*" substitution (e.g. @mastra/code-sdk maps ./* -> ./dist/*.js).
    const wildcard = resolveExportTarget(pkg.exports['./*'])
    if (wildcard) target = wildcard.replace('*', m[2].slice(1))
  }
  if (!target) target = m[2] ? `.${m[2]}` : (pkg.main ?? './index.js')
  return (await import(pathToFileURL(path.join(pkgDir, target)).href)) as T
}

/**
 * Absolute path of a file inside a package in the active runtime tree: the
 * vendored Resources/agent-runtime when packaged, the app's node_modules in
 * dev (resolved from this bundle's location — process.cwd() is the worktree).
 */
function resolveRuntimeFile(pkg: string, sub: string): string {
  if (runtimeDir) return path.join(runtimeDir, 'node_modules', pkg, sub)
  const req = createRequire(__filename)
  return path.join(path.dirname(req.resolve(`${pkg}/package.json`)), sub)
}

interface ParentPort {
  on(event: 'message', listener: (ev: { data: HostCommand }) => void): void
  postMessage(data: unknown): void
  start?: () => void
}

const parentPort = (process as unknown as { parentPort: ParentPort }).parentPort

function post(msg: HostMessage): void {
  try {
    parentPort.postMessage(msg)
  } catch {
    // Payload not structured-cloneable — fall back to a JSON-safe projection.
    try {
      parentPort.postMessage(JSON.parse(JSON.stringify(msg)))
    } catch (err) {
      parentPort.postMessage({
        t: 'log',
        level: 'error',
        msg: `Failed to serialize message: ${String(err)}`
      } satisfies HostMessage)
    }
  }
}

// ---- LSP diagnostics (IDE problems panel) ---------------------------------

interface LspClientLike {
  notifyOpen(filePath: string, content: string, languageId: string): void
  notifyClose(filePath: string): void
  waitForDiagnostics(
    filePath: string,
    timeoutMs?: number,
    waitForChange?: boolean
  ): Promise<unknown>
  /** Soft-private publish cache; polled directly for encoded-URI publishes. */
  diagnostics?: Map<string, unknown[]>
  /** Soft-private jsonrpc connection; used to answer workspace/configuration. */
  connection?: { onRequest(method: string, handler: (params: unknown) => unknown): void }
  /** Soft-private server child process; used for crash eviction + cleanup. */
  process?: { once(event: 'exit', listener: () => void): void; kill(): void } | null
  shutdown?: () => Promise<void>
}

/** Files this host has sent didOpen for (didClose+didOpen refreshes them). */
const lspOpenedPaths = new Set<string>()

/**
 * Language servers behind the IDE problems panel. Two flavors share one
 * table, cache and client-construction path:
 *
 * - `entry` servers ship inside the agent runtime and are spawned as
 *   Electron-run-as-node. The SDK's own spawn path needs each server binary
 *   preinstalled (project-local or on PATH) — neither holds for a packaged
 *   GUI app (bare launchd PATH) or a plain project, which is why the problems
 *   panel showed "no language server available" everywhere.
 * - `binary` servers are native toolchain binaries that can't reasonably be
 *   bundled (gopls, rust-analyzer, ruby-lsp). They are resolved from the
 *   host's PATH plus well-known install dirs (EXTERNAL_LSP_DIRS); when
 *   missing, the panel shows the entry's install `hint`. This replaces the
 *   SDK manager's own go/rust spawns, which broke on typical setups (gopls
 *   in ~/go/bin off the GUI PATH; a bogus `rust-analyzer --stdio` flag).
 *
 * `settings(root)` is returned as the spawn result's `initialization`: the
 * SDK client sends it as initializationOptions AND re-sends it as
 * `workspace/didChangeConfiguration` settings, which is how the css/json/yaml
 * servers receive their validate flags.
 */
interface LspServerDef {
  id: string
  languageIds: string[]
  /** Marker files pinning the workspace root (nearest ancestor wins). */
  rootMarkers: string[]
  settings?: (root: string) => unknown
  /** Bundled: package + node entry script, run via ELECTRON_RUN_AS_NODE. */
  entry?: [pkg: string, sub: string]
  /**
   * Entry servers only: the optional downloadable pack carrying the package
   * (src/shared/lsp-packs.ts). Unset means bundled in the app runtime.
   */
  packId?: LspPackId
  /** External: binary name resolved from PATH + EXTERNAL_LSP_DIRS. */
  binary?: string
  /** External: arguments for the binary (stdio transport assumed). */
  args?: string[]
  /** External: install instructions shown when the binary is missing. */
  hint?: string
}

/**
 * Well-known install dirs GUI/login PATHs regularly miss. Cross-platform:
 * ~/go/bin and ~/.cargo/bin resolve on all three OSes, ~/.local/bin covers
 * Linux pipx/user installs, scoop shims cover Windows.
 */
const EXTERNAL_LSP_DIRS = [
  path.join(os.homedir(), 'go', 'bin'),
  path.join(os.homedir(), '.cargo', 'bin'),
  '/opt/homebrew/bin',
  '/usr/local/bin',
  path.join(os.homedir(), '.local', 'bin'),
  path.join(os.homedir(), 'scoop', 'shims'),
  path.join(os.homedir(), '.rbenv', 'shims'),
  path.join(os.homedir(), '.asdf', 'shims')
]

const LSP_SERVERS: LspServerDef[] = [
  {
    id: 'typescript',
    languageIds: ['typescript', 'typescriptreact', 'javascript', 'javascriptreact'],
    entry: ['typescript-language-server', 'lib/cli.mjs'],
    rootMarkers: ['tsconfig.json', 'package.json'],
    // The project's own typescript is preferred for tsserver so diagnostics
    // match its version; the bundled one is the fallback.
    settings: (root) => {
      let tsserverPath: string
      try {
        tsserverPath = createRequire(path.join(root, 'package.json')).resolve(
          'typescript/lib/tsserver.js'
        )
      } catch {
        tsserverPath = resolveRuntimeFile('typescript', 'lib/tsserver.js')
      }
      return { tsserver: { path: tsserverPath, logVerbosity: 'off' } }
    }
  },
  {
    id: 'html',
    languageIds: ['html'],
    entry: ['vscode-langservers-extracted', 'bin/vscode-html-language-server'],
    packId: 'web',
    rootMarkers: ['package.json'],
    // js/ts.implicitProjectConfig must be a real object: the embedded JS mode
    // dereferences it unguarded, and an empty workspace/configuration answer
    // crashes validation for the whole document (including embedded CSS).
    settings: () => ({
      html: { validate: { scripts: true, styles: true } },
      css: {},
      javascript: {},
      'js/ts': { implicitProjectConfig: { strictNullChecks: false, experimentalDecorators: false } }
    })
  },
  {
    id: 'css',
    languageIds: ['css', 'scss', 'less'],
    entry: ['vscode-langservers-extracted', 'bin/vscode-css-language-server'],
    packId: 'web',
    rootMarkers: ['package.json'],
    settings: () => ({
      css: { validate: true },
      scss: { validate: true },
      less: { validate: true }
    })
  },
  {
    id: 'json',
    languageIds: ['json', 'jsonc'],
    entry: ['vscode-langservers-extracted', 'bin/vscode-json-language-server'],
    packId: 'web',
    rootMarkers: ['package.json'],
    settings: () => ({ json: { validate: { enable: true }, schemas: [] } })
  },
  {
    id: 'yaml',
    languageIds: ['yaml'],
    entry: ['yaml-language-server', 'bin/yaml-language-server'],
    packId: 'yaml',
    rootMarkers: ['package.json'],
    // schemaStore off: no network fetches from the diagnostics path.
    settings: () => ({
      yaml: { validate: true, hover: false, completion: false, schemaStore: { enable: false } }
    })
  },
  {
    id: 'python',
    languageIds: ['python'],
    entry: ['pyright', 'langserver.index.js'],
    packId: 'python',
    rootMarkers: ['pyrightconfig.json', 'pyproject.toml', 'setup.py', 'requirements.txt']
  },
  {
    id: 'erb',
    languageIds: ['erb'],
    entry: ['@herb-tools/language-server', 'bin/herb-language-server'],
    packId: 'erb',
    rootMarkers: ['Gemfile', 'package.json']
  },
  {
    id: 'go',
    languageIds: ['go'],
    binary: 'gopls',
    args: ['serve'],
    rootMarkers: ['go.mod'],
    hint: 'install gopls ("brew install gopls" or "go install golang.org/x/tools/gopls@latest").'
  },
  {
    id: 'rust',
    languageIds: ['rust'],
    binary: 'rust-analyzer',
    // rust-analyzer speaks stdio by default and rejects unknown flags — no
    // --stdio here (the SDK's own spawn passes it and dies immediately).
    args: [],
    rootMarkers: ['Cargo.toml'],
    hint: 'install rust-analyzer ("rustup component add rust-analyzer" or "brew install rust-analyzer").'
  },
  {
    id: 'ruby',
    languageIds: ['ruby'],
    binary: 'ruby-lsp',
    args: [],
    rootMarkers: ['Gemfile', '.ruby-version'],
    hint: 'install ruby-lsp ("gem install ruby-lsp"); Rails features come from your project\'s ruby-lsp-rails gem.'
  }
]

const lspServerByLanguage = new Map<string, LspServerDef>(
  LSP_SERVERS.flatMap((s) => s.languageIds.map((l) => [l, s] as const))
)

/** Language-server clients, keyed by `${server.id}:${root}`. */
const lspClients = new Map<string, Promise<LspClientLike>>()

/**
 * Nearest ancestor containing one of the marker files (LSP workspace root).
 * The walk stops at `stopAt` (the workspace root — the subchat cwd, or the
 * explicit root a utility-host request carries) so a marker in an unrelated
 * ancestor (e.g. a package.json above the worktrees dir) can't hijack the
 * root.
 */
function findLspRoot(fileDir: string, markers: string[], stopAt: string): string {
  let current = fileDir
  for (;;) {
    if (markers.some((m) => existsSync(path.join(current, m)))) return current
    if (current === stopAt) return stopAt
    const parent = path.dirname(current)
    if (parent === current) return stopAt
    current = parent
  }
}

/**
 * Entry script for an entry server, or undefined when it needs a pack that
 * isn't installed. Bundled servers resolve from the app runtime; pack servers
 * resolve from downloaded packs, with the repo node_modules as the dev-mode
 * fallback so `pnpm dev` diagnoses every language with no downloads.
 */
function resolveLspEntryPath(server: LspServerDef): string | undefined {
  const [pkg, sub] = server.entry!
  if (!server.packId) return resolveRuntimeFile(pkg, sub)
  const pack = LSP_PACKS.find((p) => p.id === server.packId)
  if (lspServersDir && pack) {
    const resolved = resolvePackEntry(lspServersDir, pack.id, pkg, sub, pack.version)
    if (resolved) return resolved
  }
  if (!runtimeDir) {
    try {
      const devPath = resolveRuntimeFile(pkg, sub)
      if (existsSync(devPath)) return devPath
    } catch {}
  }
  return undefined
}

function getLspClient(
  server: LspServerDef,
  filePath: string,
  stopAt: string,
  binaryPath?: string,
  entryPath?: string
): Promise<LspClientLike> {
  const root = findLspRoot(path.dirname(filePath), server.rootMarkers, stopAt)
  const key = `${server.id}:${root}`
  const cached = lspClients.get(key)
  if (cached) return cached
  const promise = (async (): Promise<LspClientLike> => {
    const { LSPClient } = await runtimeImport<{
      LSPClient: new (
        serverInfo: unknown,
        workspaceRoot: string
      ) => LspClientLike & { initialize(): Promise<void> }
    }>('@mastra/code-sdk/lsp/client')
    const spawnServer = server.entry
      ? (): ReturnType<typeof spawn> => {
          const script = entryPath ?? resolveRuntimeFile(server.entry![0], server.entry![1])
          return spawn(process.execPath, [script, '--stdio'], {
            cwd: root,
            stdio: ['pipe', 'pipe', 'pipe'] as const,
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
          })
        }
      : (): ReturnType<typeof spawn> =>
          // External toolchain binary — plain spawn, no ELECTRON_RUN_AS_NODE.
          spawn(binaryPath ?? server.binary!, server.args ?? [], {
            cwd: root,
            stdio: ['pipe', 'pipe', 'pipe'] as const
          })
    const serverInfo = {
      id: server.id,
      name: `${server.id} language server${server.entry ? ' (bundled)' : ''}`,
      languageIds: server.languageIds,
      root: () => root,
      spawn: () => ({
        process: spawnServer(),
        initialization: server.settings?.(root)
      })
    }
    const client = new LSPClient(serverInfo, root)
    try {
      await client.initialize()
    } catch (err) {
      // initialize can time out with the server process still alive — reap it
      // so a retry doesn't stack orphaned servers.
      try {
        client.process?.kill()
      } catch {}
      throw err
    }
    // A crashed/exited server must not keep serving requests from the cache —
    // evict it so the next request spawns a fresh one.
    client.process?.once('exit', () => {
      lspClients.delete(key)
    })
    // The SDK answers workspace/configuration with {} per item, which loses
    // the settings above for servers that use scoped config lookups (and the
    // html server's embedded JS mode crashes on it). Re-register the handler
    // (vscode-jsonrpc replaces same-method handlers) to answer each item's
    // section from this server's settings.
    const cfg = server.settings?.(root) as Record<string, unknown> | undefined
    if (cfg && client.connection) {
      client.connection.onRequest('workspace/configuration', (params) => {
        const items = (params as { items?: { section?: string }[] } | undefined)?.items ?? []
        return items.map((item) => cfg[item.section ?? ''] ?? {})
      })
    }
    return client
  })()
  // Drop failed initializations from the cache so a later request retries.
  const guarded = promise.catch((err) => {
    lspClients.delete(key)
    throw err
  })
  lspClients.set(key, guarded)
  return guarded
}

/**
 * Poll the client's publish cache for any URI key a server may use for the
 * file. With requireNonEmpty the early empty syntax pass (tsls) is skipped
 * until the semantic publish lands or the window closes.
 */
async function pollLspDiagnostics(
  map: Map<string, unknown[]>,
  uris: string[],
  timeoutMs: number,
  requireNonEmpty: boolean
): Promise<unknown[] | undefined> {
  const start = Date.now()
  let last: unknown[] | undefined
  while (Date.now() - start < timeoutMs) {
    for (const uri of uris) {
      const d = map.get(uri)
      if (d !== undefined) {
        last = d
        if (!requireNonEmpty || d.length > 0) return d
      }
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  return last
}

/** Options for collectLspDiagnostics (see the lspDiagnostics host command). */
interface LspCollectOptions {
  /** Workspace root override — required when this host's cwd is not it. */
  root?: string
  /** Buffer content override so unsaved editor buffers can be diagnosed. */
  content?: string
}

/**
 * Fetch fresh diagnostics for one absolute path via the SDK's LSP manager.
 * The workspace root is opts.root when given, else process.cwd() (the
 * subchat cwd, chdir at boot). Refreshes use didClose+didOpen so a stale
 * publish is never mistaken for a fresh one. The publish cache is read
 * directly (both raw and percent-encoded URI keys) because servers normalize
 * URIs — under the SDK's raw-key lookups, paths with spaces (every Yardarm
 * worktree) never see their diagnostics.
 * Never throws — every failure degrades to an unavailableReason.
 */
async function collectLspDiagnostics(
  filePath: string,
  opts?: LspCollectOptions
): Promise<LspDiagnosticsResult> {
  // Serialize per file: concurrent collects share the client's publish cache
  // and would race each other's delete/didOpen cycles for the same URIs.
  const prev = lspCollectChains.get(filePath)
  const next = prev
    ? prev.then(() => collectLspDiagnosticsNow(filePath, opts))
    : collectLspDiagnosticsNow(filePath, opts)
  lspCollectChains.set(filePath, next)
  void next.finally(() => {
    if (lspCollectChains.get(filePath) === next) lspCollectChains.delete(filePath)
  })
  return next
}

/** In-flight collects per file (see collectLspDiagnostics). */
const lspCollectChains = new Map<string, Promise<LspDiagnosticsResult>>()

async function collectLspDiagnosticsNow(
  filePath: string,
  opts?: LspCollectOptions
): Promise<LspDiagnosticsResult> {
  try {
    const [{ lspManager }, { getLanguageId }] = await Promise.all([
      runtimeImport<{
        lspManager: {
          getClient(filePath: string, workspaceRoot: string): Promise<LspClientLike | null>
        }
      }>('@mastra/code-sdk/lsp/index'),
      runtimeImport<{ getLanguageId(filePath: string): string | undefined }>(
        '@mastra/code-sdk/lsp/language'
      )
    ])
    // The SDK's extension map has no Ruby/ERB entries — fall back locally.
    const languageId = getLanguageId(filePath) ?? fallbackLanguageId(filePath)
    if (!languageId) {
      return { diagnostics: [], unavailableReason: 'No language server supports this file type' }
    }
    // Languages in LSP_SERVERS use our own client path (bundled node servers
    // or external toolchain binaries); anything else goes through the SDK
    // manager, which needs the server binary on PATH.
    const workspaceRoot = opts?.root ?? process.cwd()
    const def = lspServerByLanguage.get(languageId)
    let client: LspClientLike | null
    if (def?.binary) {
      const binaryPath = findExecutable(def.binary, process.env.PATH, EXTERNAL_LSP_DIRS)
      if (!binaryPath) {
        return {
          diagnostics: [],
          unavailableReason: `No ${languageId} language server found — ${def.hint ?? `install ${def.binary} and make sure it is on your PATH.`}`
        }
      }
      client = await getLspClient(def, filePath, workspaceRoot, binaryPath)
    } else if (def) {
      const entryPath = resolveLspEntryPath(def)
      if (!entryPath) {
        // Resolution is checked before client creation, so nothing stale is
        // cached — the first refresh after a pack install just works.
        const pack = LSP_PACKS.find((p) => p.id === def.packId)
        return {
          diagnostics: [],
          unavailableReason: pack
            ? `The ${pack.name} language server is an optional download (~${pack.approxSizeMb} MB) — get it from Settings → Languages.`
            : `No ${languageId} language server is installed.`,
          missingPackId: pack?.id
        }
      }
      client = await getLspClient(def, filePath, workspaceRoot, undefined, entryPath)
    } else {
      client = await lspManager.getClient(filePath, workspaceRoot)
    }
    if (!client) {
      return {
        diagnostics: [],
        unavailableReason: `No diagnostics support for ${languageId} files.`
      }
    }
    const content = opts?.content ?? readFileSync(filePath, 'utf8')
    const uris = lspUriCandidates(filePath)
    if (lspOpenedPaths.has(filePath)) client.notifyClose(filePath)
    lspOpenedPaths.add(filePath)
    // notifyClose only clears the raw-URI cache entry; drop encoded ones too
    // so the polls below can't return a previous publish as fresh.
    if (client.diagnostics) for (const uri of uris) client.diagnostics.delete(uri)
    client.notifyOpen(filePath, content, languageId)
    if (!client.diagnostics) {
      // SDK internals changed shape — fall back to its own (raw-URI) wait.
      return { diagnostics: mapLspDiagnostics(await client.waitForDiagnostics(filePath, 8000)) }
    }
    let raw = await pollLspDiagnostics(client.diagnostics, uris, 8000, false)
    if (Array.isArray(raw) && raw.length === 0) {
      raw = await pollLspDiagnostics(client.diagnostics, uris, 4000, true)
    }
    if (raw === undefined) {
      // No publish at all inside the window — distinguish "server silent"
      // from a genuinely clean file so the UI doesn't show a false all-clear.
      return {
        diagnostics: [],
        unavailableReason: 'The language server did not respond in time — try refreshing.'
      }
    }
    return { diagnostics: mapLspDiagnostics(raw) }
  } catch (err) {
    return { diagnostics: [], unavailableReason: `Language server error: ${String(err)}` }
  }
}

/** Make an arbitrary SDK event JSON/structured-clone safe. */
function sanitizeEvent(ev: Record<string, unknown>): Record<string, unknown> {
  // Errors nested inside objects stringify to {} — project them explicitly.
  const replacer = (_key: string, value: unknown): unknown =>
    value instanceof Error
      ? { name: value.name, message: value.message, stack: value.stack }
      : value
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(ev)) {
    if (v instanceof Error) {
      out[k] = { name: v.name, message: v.message, stack: v.stack }
    } else if (v instanceof Date) {
      out[k] = v.getTime()
    } else if (typeof v === 'function') {
      // drop
    } else if (v !== null && typeof v === 'object') {
      try {
        out[k] = JSON.parse(JSON.stringify(v, replacer))
      } catch {
        out[k] = String(v)
      }
    } else {
      out[k] = v
    }
  }
  return out
}

/**
 * submit_plan suspends with only `{path}` — the plan markdown is not in the
 * payload (the TUI reads it from disk too). Merge `{title, plan}` into the
 * suspendPayload so the UI can show the plan without a second round-trip.
 * Mirrors code-sdk's resolvePlanPath/readPlanFile.
 */
function enrichPlanSuspension(ev: Record<string, unknown>): void {
  try {
    const payload = ev.suspendPayload as Record<string, unknown> | undefined
    const planPath = typeof payload?.path === 'string' ? payload.path : undefined
    if (!payload || !planPath) return
    const abs = path.isAbsolute(planPath) ? planPath : path.resolve(process.cwd(), planPath)
    const raw = readFileSync(abs, 'utf-8')
    const lines = raw.split(/\r?\n/)
    const headingIndex = lines.findIndex((line) => line.trim().length > 0)
    const heading = headingIndex >= 0 ? lines[headingIndex] : undefined
    if (heading?.startsWith('# ')) {
      payload.title = heading.slice(2).trim()
      payload.plan = lines
        .slice(headingIndex + 1)
        .join('\n')
        .replace(/^\n+/, '')
        .trimEnd()
    } else {
      payload.title = ''
      payload.plan = raw.trimEnd()
    }
  } catch {
    // Plan file unreadable — leave the payload untouched; the UI falls back.
  }
}

/** Project a GoalObjectiveRecord onto the wire-safe GoalInfo shape. */
function mapGoal(record: {
  objective: string
  status: 'active' | 'paused' | 'done'
  runsUsed: number
  maxRuns?: number
  judgeModelId?: string
  pausedReason?: string
  startedAt: number
  updatedAt: number
}): Record<string, unknown> {
  return {
    objective: record.objective,
    status: record.status,
    runsUsed: record.runsUsed,
    maxRuns: record.maxRuns,
    judgeModelId: record.judgeModelId,
    pausedReason: record.pausedReason,
    startedAt: record.startedAt,
    updatedAt: record.updatedAt
  }
}

/**
 * Yardarm-specific system-prompt guidance, injected via the SDK's
 * pluginInstructions state (rendered under "# Plugin Instructions" by
 * getDynamicInstructions on every request). The UI turns the marked option
 * into a "Recommended" badge.
 */
const ASK_USER_GUIDANCE =
  'When you call the ask_user tool with options and one option is clearly the best choice, ' +
  'append " (Recommended)" to that option\'s label and list it first. ' +
  'Mark at most one option per question.'

async function main(): Promise<void> {
  const bootRaw = process.env.YARDARM_BOOT
  if (!bootRaw) {
    post({ t: 'boot-error', error: 'YARDARM_BOOT env var missing' })
    process.exit(1)
  }
  const boot: HostBootConfig = JSON.parse(bootRaw)
  runtimeDir = boot.agentRuntimePath
  lspServersDir = boot.lspServersDir

  const nodeVersion = process.versions.node
  const [major, minor] = nodeVersion.split('.').map(Number)
  if (major < 22 || (major === 22 && minor < 19)) {
    post({ t: 'boot-error', error: `mastracode requires Node >= 22.19.0, got ${nodeVersion}` })
    process.exit(1)
  }

  if (!existsSync(boot.cwd)) {
    post({
      t: 'boot-error',
      error: `Working directory no longer exists: ${boot.cwd}. Re-add the project or delete this chat.`
    })
    process.exit(1)
  }
  process.chdir(boot.cwd)

  let sdk: typeof import('mastracode')
  try {
    sdk = await runtimeImport<typeof import('mastracode')>('mastracode')
  } catch (err) {
    post({ t: 'boot-error', error: `Failed to load mastracode: ${String(err)}` })
    process.exit(1)
    return
  }

  const initialState: Record<string, unknown> = {}
  if (boot.yolo !== undefined) initialState.yolo = boot.yolo
  if (boot.thinkingLevel) initialState.thinkingLevel = boot.thinkingLevel

  // Token compression: transiently shrink stale tool outputs right before
  // each provider call (input processor, prompt substitution only — thread
  // history is never modified). Prefer the SDK's estimator; chars/4 fallback.
  let estimate = (text: string): number => Math.ceil(text.length / 4)
  try {
    const te = await runtimeImport<{ tokenEstimate: (t: string | object) => number }>(
      '@mastra/code-sdk/utils/token-estimator'
    )
    estimate = (text) => te.tokenEstimate(text)
  } catch {}
  // Reversible compression: originals of rewritten tool results are kept in a
  // bounded store so the model can get them back via retrieve_full_output.
  const retrievalStore = createRetrievalStore({ maxEntries: 200, maxBytes: 8 * 1024 * 1024 })
  const compression = createCompressionProcessor({
    enabled: boot.compression?.enabled ?? false,
    verbosity: boot.compression?.verbosity ?? false,
    estimate,
    onStats: (tokensSaved) => post({ t: 'compression-stats', tokensSaved }),
    onOriginals: (originals) => {
      for (const o of originals) retrievalStore.put(o.toolCallId, o.toolName, o.text)
    }
  })

  // Image guard: providers reject a whole request when one image is too large
  // (see image-guard.ts). Hosts have no image codec, so resizing is delegated
  // to main; results are cached because the same image is re-sent every step.
  const pendingResizes = new Map<string, (res: ResizedImage | null) => void>()
  const resizeCache = new Map<string, ResizedImage | null>()
  const RESIZE_CACHE_MAX = 40
  const resizeViaMain = (
    data: Uint8Array,
    mediaType: string,
    maxEdge: number
  ): Promise<ResizedImage | null> => {
    const key = `${maxEdge}:${createHash('sha1').update(data).digest('hex')}`
    if (resizeCache.has(key)) return Promise.resolve(resizeCache.get(key) ?? null)
    return new Promise<ResizedImage | null>((resolve) => {
      const reqId = randomUUID()
      const settle = (res: ResizedImage | null): void => {
        if (!pendingResizes.delete(reqId)) return
        clearTimeout(timer)
        resizeCache.set(key, res)
        if (resizeCache.size > RESIZE_CACHE_MAX) {
          const oldest = resizeCache.keys().next().value
          if (oldest !== undefined) resizeCache.delete(oldest)
        }
        resolve(res)
      }
      // Never hang a model call on main: give up and let the guard drop the image.
      const timer = setTimeout(() => settle(null), 20_000)
      pendingResizes.set(reqId, settle)
      post({
        t: 'resize-image',
        reqId,
        data: Buffer.from(data).toString('base64'),
        mediaType,
        maxEdge
      })
    })
  }
  /** Prompts already reported, so a re-sent image is only announced once. */
  const reportedGuardKeys = new Set<string>()
  hostImageResizer = resizeViaMain
  hostImageReport = (result) => {
    // Background model calls (memory observer, judge, …) re-send the same
    // images on every call: announce each distinct outcome once.
    const reportKey = `net:${result.resized}:${result.dropped}`
    if (reportedGuardKeys.has(reportKey)) return
    reportedGuardKeys.add(reportKey)
    post({ t: 'image-guard', resized: result.resized, dropped: result.dropped })
  }
  // Mode-prompt fix: after a plan is approved the SDK resumes the suspended
  // run with its original plan-mode instructions, so the model keeps reading
  // "Plan Mode — READ-ONLY" while the session is in build mode (see
  // mode-prompt-fix.ts). The session and the SDK's build prompt only exist
  // after boot, so both are bound late.
  let currentModeId: (() => string | undefined) | null = null
  let currentBuildPrompt: (() => string | null) | null = null
  let modeFixLogged = false
  const modePromptProcessor = {
    id: 'yardarm-mode-prompt',
    processLLMRequest: ({
      prompt
    }: {
      prompt: ModePromptMessage[]
    }): { prompt: ModePromptMessage[] } | undefined => {
      if (!Array.isArray(prompt) || !currentModeId) return undefined
      try {
        const result = fixStaleModePrompt(prompt, currentModeId(), currentBuildPrompt?.() ?? null)
        if (!result.changed) return undefined
        if (!modeFixLogged) {
          modeFixLogged = true
          const before = countPlanModeHeadings(prompt)
          const after = countPlanModeHeadings(result.prompt)
          post({
            t: 'log',
            level: 'info',
            msg:
              'mode prompt: replaced stale plan-mode instructions with the build prompt ' +
              `(system copies ${before.system} → ${after.system}; in other messages ${after.other})`
          })
        }
        return { prompt: result.prompt }
      } catch (err) {
        post({ t: 'log', level: 'error', msg: `mode prompt fix failed: ${String(err)}` })
        return undefined
      }
    }
  }

  let lastGuardImageCount = 0
  const imageGuardProcessor = {
    id: 'yardarm-image-guard',
    processLLMRequest: async ({
      prompt
    }: {
      prompt: GuardPromptMessage[]
    }): Promise<{ prompt: GuardPromptMessage[] } | undefined> => {
      if (!Array.isArray(prompt)) return undefined
      try {
        const result = await guardPromptImages(prompt, resizeViaMain)
        // One line per distinct image count, so a "still failing" report can
        // be checked against what the guard actually saw.
        if (result.images > 0 && result.images !== lastGuardImageCount) {
          lastGuardImageCount = result.images
          post({
            t: 'log',
            level: 'info',
            msg: `image guard: ${result.images} inline image(s) in prompt, ${result.resized} resized, ${result.dropped} dropped`
          })
        }
        if (!result.changed) return undefined
        const reportKey = `${result.resized}:${result.dropped}:${resizeCache.size}`
        if (!reportedGuardKeys.has(reportKey)) {
          reportedGuardKeys.add(reportKey)
          post({ t: 'image-guard', resized: result.resized, dropped: result.dropped })
        }
        return { prompt: result.prompt }
      } catch (err) {
        // The guard is best-effort; a failure must never block the request.
        post({ t: 'log', level: 'error', msg: `image guard failed: ${String(err)}` })
        return undefined
      }
    }
  }

  /** Max characters returned per retrieve_full_output call (offset paginates). */
  const RETRIEVAL_CHUNK_CHARS = 20_000
  const retrievalTool = {
    id: RETRIEVAL_TOOL_NAME,
    description:
      'Retrieve the full original output of an earlier tool call that Yardarm compressed ' +
      '(compressed results carry a "[Yardarm compressed" marker naming the toolCallId). ' +
      `Returns up to ${RETRIEVAL_CHUNK_CHARS} characters per call; pass offset to continue.`,
    inputSchema: z.object({
      toolCallId: z.string().describe('The toolCallId named in the compression marker'),
      offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('Character offset to continue a previous retrieval from (default 0)')
    }),
    execute: ({ toolCallId, offset }: { toolCallId: string; offset?: number }): string => {
      const entry = retrievalStore.get(toolCallId)
      if (!entry) {
        return `No stored output for toolCallId "${toolCallId}" — it may have expired; re-run the original tool instead.`
      }
      const start = Math.min(offset ?? 0, entry.text.length)
      const chunk = entry.text.slice(start, start + RETRIEVAL_CHUNK_CHARS)
      const end = start + chunk.length
      const header =
        `Full output of ${entry.toolName} (${entry.text.length} chars), ` +
        `chars ${start}-${end}${end < entry.text.length ? ` — call again with offset ${end} for more` : ''}:\n`
      return header + chunk
    }
  }
  // Unpinned knowledge notes: the prompt block lists them by title; the agent
  // fetches a body on demand with this read-only, auto-approved tool.
  const knowledgeNotesById = new Map(
    (boot.knowledgeNotes?.lookup ?? []).map((n) => [n.id, { title: n.title, body: n.body }])
  )
  const knowledgeLookupTool = {
    id: KNOWLEDGE_LOOKUP_TOOL_NAME,
    description:
      'Fetch the body of a user-authored Yardarm knowledge note listed in the ' +
      '"[Yardarm knowledge notes]" section of your instructions (pass the id shown there).',
    inputSchema: z.object({
      id: z.string().describe('The note id from the knowledge-notes index')
    }),
    execute: ({ id }: { id: string }): string => {
      const note = knowledgeNotesById.get(id)
      if (!note) {
        return `No knowledge note with id "${id}" — check the index in your instructions; the note may have been deleted.`
      }
      return `${note.title}\n\n${note.body}`
    }
  }

  // Prefer real Tool instances (marker symbol, validation) built by the
  // runtime's own createTool; the plain ToolLike objects are the fallback.
  // Our bundled zod schemas interop via the Standard Schema interface.
  let retrievalToolInstance: unknown = retrievalTool
  let knowledgeLookupToolInstance: unknown = knowledgeLookupTool
  try {
    const toolsMod = await runtimeImport<{ createTool: (cfg: never) => unknown }>(
      '@mastra/core/tools'
    )
    retrievalToolInstance = toolsMod.createTool(retrievalTool as never)
    knowledgeLookupToolInstance = toolsMod.createTool(knowledgeLookupTool as never)
  } catch (err) {
    post({
      t: 'log',
      level: 'error',
      msg: `createTool unavailable, using ToolLike: ${String(err)}`
    })
  }

  let mc: Awaited<ReturnType<typeof sdk.createMastraCode>>
  try {
    // Since SDK 1.16 the built-in explore/plan/execute subagents are NOT
    // enabled by default — `createMastraCode` defaults `subagents` to none,
    // and the former `undefined`-enables behavior is gone. Enabling them now
    // means passing the exported `builtinSubagents` array. Custom definitions
    // win (they replace the set); otherwise mirror the CLI's
    // preferences.subagentsEnabled opt-in gate (boot.nativeSubagents).
    type SdkSubagents = NonNullable<Parameters<typeof sdk.createMastraCode>[0]>['subagents']
    mc = await sdk.createMastraCode({
      cwd: boot.cwd,
      // Cross-process run streaming (unix sockets under /tmp/mc/<resourceId>).
      // The CLI tab's mastracode TUI runs in this same cwd with this mode on
      // by default; sharing it means runs started in either process stream
      // live into the other (the SDK's subscribeToThread remote-run path), so
      // CLI-tab activity shows up in the chat transcript and vice versa.
      // Thread locks are dropped in this mode — the pubsub coordinates
      // concurrent sends instead. The SDK self-disables this on win32.
      unixSocketPubSub: true,
      initialState: Object.keys(initialState).length ? (initialState as never) : undefined,
      subagents: boot.subagents?.length
        ? (boot.subagents as SdkSubagents)
        : boot.nativeSubagents
          ? ([...sdk.builtinSubagents] as SdkSubagents)
          : [],
      disabledTools: boot.disabledTools?.length ? boot.disabledTools : undefined,
      // Commit co-author identity for the SDK's (unconditional) commit
      // guidance; unset fields fall back to mastra-platform[bot].
      coAuthor: boot.coAuthor,
      // planApprovalStartsGoal is left at the SDK default (true): Yardarm's
      // plan card sets the approved plan as the goal (session manager
      // setPlanGoal) unless the user turns that off for the approval, so the
      // plan-mode prompt asks for goal-ready plans with verifiable outcomes.
      // Image guard first, so compression sees the already-fixed prompt.
      inputProcessors: [
        modePromptProcessor as never,
        imageGuardProcessor as never,
        compression.processor as never
      ],
      extraTools: {
        [RETRIEVAL_TOOL_NAME]: retrievalToolInstance as never,
        // Only exposed when there are lookup notes — the prompt block that
        // references the tool is also absent otherwise.
        ...(knowledgeNotesById.size > 0
          ? { [KNOWLEDGE_LOOKUP_TOOL_NAME]: knowledgeLookupToolInstance as never }
          : {})
      }
    })
  } catch (err) {
    post({
      t: 'boot-error',
      error: err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err)
    })
    process.exit(1)
    return
  }

  const { session, controller, authStorage } = mc

  // Bind the mode-prompt fix now that the session exists. The build prompt
  // comes from the SDK itself so the replacement matches what a fresh build
  // run would get, including the approved-plan block.
  currentModeId = () => session.mode.get()
  try {
    const prompts = await runtimeImport<{
      buildModePromptFn: (ctx: { activePlan?: unknown }) => string
    }>('@mastra/code-sdk/agents/prompts/build')
    currentBuildPrompt = () => {
      try {
        const state = (session.state.get() ?? {}) as { activePlan?: unknown }
        return prompts.buildModePromptFn({ activePlan: state.activePlan ?? null })
      } catch {
        return null
      }
    }
  } catch (err) {
    // Without the SDK prompt the fix falls back to an override notice.
    post({ t: 'log', level: 'error', msg: `build prompt import failed: ${String(err)}` })
  }

  // OAuth tokens expire while the app sits idle, and the SDK's lazy
  // refresh-on-request both races across our per-subchat host processes
  // (refresh tokens rotate — the losers get invalid_grant and can revoke the
  // whole grant) and silently gives up on any failure, telling the user to
  // /login again. Coordinate refreshes with an in-process mutex + a lock file
  // next to auth.json, and keep tokens fresh on an interval so expiry is
  // handled while idle instead of at send time. authPath is soft-private.
  try {
    const tokenRefresh = installCoordinatedTokenRefresh(authStorage as unknown as AuthStorageLike, {
      authPath: (authStorage as unknown as { authPath?: string }).authPath,
      log: (level, msg) => post({ t: 'log', level, msg })
    })
    const keepFresh = setInterval(
      () => void tokenRefresh.refreshExpiringSoon(),
      KEEP_FRESH_INTERVAL_MS
    )
    keepFresh.unref()
    void tokenRefresh.refreshExpiringSoon()
  } catch (err) {
    post({ t: 'log', level: 'error', msg: `token refresh install failed: ${String(err)}` })
  }

  // The SDK never connects MCP servers on its own — the mastracode TUI calls
  // mcpManager.initInBackground() after boot. Mirror that here so server
  // statuses and tools populate without needing an agent run (the Connectors
  // UI polls mcpStatus on a host that may never run an agent).
  if (mc.mcpManager?.hasServers()) {
    void mc.mcpManager.initInBackground().catch((err: unknown) => {
      post({ t: 'log', level: 'error', msg: `mcp init failed: ${String(err)}` })
    })
  }

  // SDK quirk: the tool-approval resume path omits the shared run budget
  // (maxSteps), capping the resumed run at the loop default of 5 steps — the
  // agent silently stops mid-task after an approval. Re-supply it at runtime.
  // Best-effort: if SDK internals change, degrade to the old behavior.
  try {
    patchApprovalRunBudget(session as unknown as Parameters<typeof patchApprovalRunBudget>[0])
  } catch (err) {
    post({ t: 'log', level: 'error', msg: `approval run-budget patch failed: ${String(err)}` })
  }

  // Full sandbox mode: OS-level isolation (seatbelt/bwrap) for shell
  // commands, applied by swapping the workspace's sandbox at runtime — see
  // sandbox-isolation.ts. Fail visible: errors are logged and surfaced,
  // never silently swallowed.
  const sandboxManager = new SandboxIsolationManager()
  const resolveWorkspaceForSandbox = async (): Promise<WorkspaceLike> => {
    const ws = await controller.resolveWorkspace({ session: session as never })
    if (!ws) throw new Error('workspace unavailable')
    return ws as unknown as WorkspaceLike
  }
  /**
   * Re-apply the current isolation config (fire-and-forget). Picks up
   * request_access grants and re-asserts the swap after thread changes;
   * no-ops when isolation is off or nothing drifted.
   */
  const refreshSandbox = (): void => {
    if (!sandboxManager.isolationActive) return
    void (async () => {
      try {
        await sandboxManager.refreshPaths(await resolveWorkspaceForSandbox())
      } catch (err) {
        post({ t: 'log', level: 'error', msg: `sandbox refresh failed: ${String(err)}` })
      }
    })()
  }

  /**
   * Drop the controller's ~10s model-catalog cache so the next listModels
   * recomputes hasApiKey after credentials change. core 1.55.0 exposes an
   * official invalidateAvailableModelsCache(); fall back to nulling the
   * soft-private property for older runtimes.
   */
  const bustModelCache = (): void => {
    const c = controller as unknown as {
      invalidateAvailableModelsCache?: () => void
      availableModelsCache?: unknown
    }
    if (typeof c.invalidateAvailableModelsCache === 'function') c.invalidateAvailableModelsCache()
    else c.availableModelsCache = null
  }

  /**
   * Storage-backed Memory instance. mc.memory is usually a dynamic factory
   * ({requestContext}) => Memory; it tolerates an empty context (all state
   * reads are optional) and returns the storage-backed instance.
   */
  type MemoryLike = {
    deleteMessages(ids: string[]): Promise<void>
    saveMessages(args: { messages: unknown[] }): Promise<unknown>
  }
  const resolveMemory = (): MemoryLike => {
    const memRaw = mc.memory as unknown
    const mem =
      typeof memRaw === 'function'
        ? (memRaw as (args: { requestContext: { get(k: string): unknown } }) => MemoryLike)({
            requestContext: { get: () => undefined }
          })
        : (memRaw as MemoryLike | undefined)
    if (!mem) throw new Error('memory instance unavailable')
    return mem
  }

  /** Project session state onto the wire-safe SessionStateInfo shape. */
  const stateInfo = (): Record<string, unknown> => {
    const st = (session.state.get() ?? {}) as Record<string, unknown>
    return {
      notifications: st.notifications ?? 'off',
      smartEditing: st.smartEditing ?? false,
      sandboxAllowedPaths: st.sandboxAllowedPaths ?? [],
      skipGlobalInstructions: st.skipGlobalInstructions ?? false
    }
  }

  /** Project LoadedPlugins onto the wire-safe PluginInfo shape. */
  const mapPlugins = (list: typeof mc.loadedPlugins): Record<string, unknown>[] =>
    list.map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description,
      scope: p.scope,
      status: p.status,
      toolNames: p.toolNames,
      skillCount: p.skillPaths?.length ?? 0,
      commandCount: p.commandPaths?.length ?? 0,
      // A failed reload keeps the previously loaded version running (SDK
      // 1.19.1+) and records why in reloadError — surface it the same way.
      error:
        p.error ??
        (p.reloadError
          ? `Reload failed — still running the previously loaded version: ${p.reloadError}`
          : undefined),
      // Plain JSON data declared by the plugin (MastraCodePluginConfigSchema)
      // — safe to send over the wire as-is.
      configSchema: p.configSchema,
      configValues: p.configValues
    }))

  /** Project the SDK's McpServerStatus onto the wire-safe McpServerStatusInfo shape. */
  const mapMcpStatus = (
    s: ReturnType<NonNullable<typeof mc.mcpManager>['getServerStatuses']>[number]
  ): Record<string, unknown> => ({
    name: s.name,
    connected: s.connected,
    connecting: s.connecting,
    toolCount: s.toolCount,
    toolNames: s.toolNames,
    transport: s.transport,
    error: s.error,
    needsAuth: s.needsAuth,
    authenticating: s.authenticating,
    cancelled: s.cancelled,
    disabled: s.disabled,
    disabledScope: s.disabledScope,
    projectOverride: s.projectOverride,
    globalDefault: s.globalDefault,
    globalKillSwitch: s.globalKillSwitch
  })

  /** Project the SDK's StoredWorkflowRow onto the wire-safe WorkflowInfo shape. */
  const mapWorkflow = (w: {
    id: string
    description?: string
    status: 'active' | 'archived'
    graph?: unknown[]
    createdAt?: Date
    updatedAt?: Date
  }): Record<string, unknown> => ({
    id: w.id,
    description: w.description,
    status: w.status,
    stepCount: Array.isArray(w.graph) ? w.graph.length : undefined,
    createdAt: w.createdAt ? new Date(w.createdAt).getTime() : undefined,
    updatedAt: w.updatedAt ? new Date(w.updatedAt).getTime() : undefined
  })

  /** The Mastra instance workflow storage/runs hang off; throws when absent. */
  const mastraForWorkflows = (): NonNullable<ReturnType<typeof controller.getMastra>> => {
    const mastra = controller.getMastra()
    if (!mastra) throw new Error('Workflow storage unavailable')
    return mastra
  }

  /**
   * Synthetic RequestContext for workflow runs, mirroring the CLI's
   * /workflows-run shim: agent steps resolve their model from
   * `controller.session.modelId` on the context and Memory reads the
   * MastraMemory entry — without these the run fails before the first step.
   */
  const buildWorkflowRequestContext = async (): Promise<unknown> => {
    const rcMod = await runtimeImport<{
      RequestContext: new () => { set(key: string, value: unknown): void }
    }>('@mastra/core/request-context')
    const modeId = session.mode.get()
    const modelId =
      session.model.get() ||
      controller.listModes().find((m) => m.id === modeId)?.defaultModelId ||
      ''
    const rc = new rcMod.RequestContext()
    rc.set('controller', {
      controllerId: controller.id,
      state: session.state.get() ?? {},
      getState: () => session.state.get() ?? {},
      setState: (updates: never) => session.state.set(updates),
      threadId: session.thread.getId() ?? undefined,
      resourceId: session.identity.getResourceId(),
      session: {
        id: session.identity.getId(),
        ownerId: session.identity.getOwnerId(),
        modeId,
        modelId,
        state: {
          get: () => session.state.get() ?? {},
          set: (updates: never) => session.state.set(updates),
          update: (updater: never) =>
            (session.state as { update?: (u: never) => unknown }).update?.(updater)
        }
      }
    })
    rc.set('MastraMemory', {
      thread: { id: randomUUID() },
      resourceId: session.identity.getResourceId(),
      memoryConfig: undefined
    })
    return rc
  }

  // Latest request's prompt-token count, tracked from raw usage_update
  // events — sizes the conversation share of the /context audit.
  let latestPromptTokens: number | undefined

  /**
   * Build the /context usage audit, mirroring the CLI's handler: dynamic
   * instruction sections read the live session through a minimal
   * RequestContext shim, the skills catalog and MCP tool definitions are
   * rebuilt from the workspace, and the conversation share comes from the
   * latest request's prompt tokens plus observation-memory progress.
   */
  const collectContextUsage = async (): Promise<unknown> => {
    const { getDynamicInstructionSections } = await runtimeImport<{
      getDynamicInstructionSections: (opts: { requestContext: unknown }) => Promise<unknown[]>
    }>('@mastra/code-sdk/agents/instructions')
    const { buildContextAudit } = await runtimeImport<{
      buildContextAudit: (input: Record<string, unknown>) => unknown
    }>('@mastra/code-sdk/agents/context-audit')
    // getDynamicInstructionSections only reads live state and the session's
    // mode/model through requestContext.get('controller') — supplying that
    // shape directly audits the session as it is now, without a request.
    const requestContext = {
      get: (key: string) =>
        key === 'controller'
          ? {
              getState: () => session.state.get(),
              session: { modeId: session.mode.get(), modelId: session.model.get() }
            }
          : undefined
    }
    const instructionSections = await getDynamicInstructionSections({ requestContext })
    // Skills catalog, rebuilt exactly as the skills processor injects it
    // (the `${path}/SKILL.md` location matches the processor default).
    let skillsCatalog: string | undefined
    try {
      const workspace = await controller.resolveWorkspace({ session: session as never })
      const skillsApi = workspace?.skills as
        | {
            list: () => Promise<{ path: string }[]>
            get: (name: string) => Promise<unknown>
          }
        | undefined
      const listed = skillsApi ? await skillsApi.list() : []
      if (skillsApi && listed.length > 0) {
        const skills = (await Promise.all(listed.map((meta) => skillsApi.get(meta.path)))).filter(
          (
            s
          ): s is { name: string; description?: string; path: string; source: { type: string } } =>
            !!s
        )
        const { formatSkillsCatalog } = await runtimeImport<{
          formatSkillsCatalog: (skills: unknown[]) => string
        }>('@mastra/core/processors')
        skillsCatalog = formatSkillsCatalog(
          Array.from(new Map(skills.map((s) => [s.path, s])).values()).map((s) => ({
            name: s.name,
            description: s.description,
            location: `${s.path}/SKILL.md`,
            source: s.source.type
          }))
        )
      }
    } catch {}
    // MCP tool definitions, attributed to the server that provides each one.
    const mcpTools: Record<string, unknown>[] = []
    try {
      const mm = mc.mcpManager
      if (mm) {
        const tools = mm.getTools() as Record<
          string,
          { description?: unknown; inputSchema?: unknown; parameters?: unknown } | undefined
        >
        const serverByTool = new Map<string, string>()
        for (const status of mm.getServerStatuses()) {
          for (const toolName of status.toolNames) serverByTool.set(toolName, status.name)
        }
        for (const [name, tool] of Object.entries(tools)) {
          mcpTools.push({
            name,
            description: typeof tool?.description === 'string' ? tool.description : undefined,
            parameters: tool?.inputSchema ?? tool?.parameters,
            server: serverByTool.get(name) ?? 'mcp'
          })
        }
      }
    } catch {}
    const ds = session.displayState.get() as unknown as {
      omProgress?: { observationTokens?: number }
    }
    const audit = buildContextAudit({
      instructionSections,
      skillsCatalog,
      tools: mcpTools,
      conversation: { promptTokens: latestPromptTokens },
      injectedObservations: { tokens: ds?.omProgress?.observationTokens ?? 0 }
    })
    // The audit is plain data; round-trip through JSON to guarantee it.
    return JSON.parse(JSON.stringify(audit))
  }

  /**
   * GitHub PR subscription state for the active thread (wire-safe
   * GithubPrStatusInfo). Subscriptions live in the thread's metadata under
   * metadata.mastra.githubSignals (the SDK's GITHUB_SIGNALS_METADATA_KEY) —
   * the same place the mastracode TUI reads them from. `mc.githubSignals` is
   * undefined unless settings.json signals.experimentalGithubSignals is on.
   */
  const collectGithubPrStatus = async (): Promise<Record<string, unknown>> => {
    const gh = mc.githubSignals
    const threadId = session.thread.getId()
    if (!gh || !threadId) return { enabled: !!gh, polling: false, subscriptions: [] }
    const resourceId = session.identity.getResourceId()
    const thread = await session.thread.getById({ threadId })
    const mastraMeta = (thread?.metadata as { mastra?: Record<string, unknown> } | undefined)
      ?.mastra
    const ghMeta = mastraMeta?.githubSignals as { subscriptions?: unknown } | undefined
    const rawSubs = Array.isArray(ghMeta?.subscriptions) ? ghMeta.subscriptions : []
    const subscriptions = rawSubs
      .filter(
        (s): s is Record<string, unknown> =>
          !!s && typeof s === 'object' && typeof (s as { number?: unknown }).number === 'number'
      )
      .map((s) => ({
        owner: typeof s.owner === 'string' ? s.owner : '',
        repo: typeof s.repo === 'string' ? s.repo : '',
        number: s.number,
        mode: s.mode === 'review' ? 'review' : 'working',
        subscribedAt: s.subscribedAt,
        lastSyncAt: s.lastSyncAt,
        lastSyncStatus: s.lastSyncStatus,
        lastSyncError: s.lastSyncError,
        lastObservedState: s.lastObservedState,
        lastObservedCiState: s.lastObservedCiState,
        lastNotificationSummary: s.lastNotificationSummary
      }))
    return {
      enabled: true,
      polling: gh.isPollingThreadRunning({ threadId, resourceId }),
      pollIntervalMs: gh.getPollIntervalMs(),
      subscriptions
    }
  }

  // Surface the SDK's background GitHub-plugin update poll so the UI can
  // tell the user their installed plugins changed. Best-effort.
  try {
    mc.pluginManager?.onGithubPluginsUpdated((names) => {
      post({ t: 'github-plugins-updated', names })
    })
  } catch (err) {
    post({ t: 'log', level: 'error', msg: `plugin update subscription failed: ${String(err)}` })
  }

  // Stalled-run watchdog. HTTP timeouts are deliberately disabled (see
  // no-timeout-fetch.ts), so a half-dead provider connection can stall the
  // SDK stream silently — no data, no error, no agent_end — leaving the run
  // spinning forever and the prompt queue blocked behind it. When a run has
  // gone completely silent for its whole budget (model budget while waiting
  // on output, a much larger one while a tool executes, never while a gate
  // waits on the user), abort it; if even the abort produces no agent_end,
  // synthesize one so the UI and queue unblock. The session manager detects
  // the STALL_ERROR_MARKER in the error and auto-continues the run once per
  // user prompt, so the "send a new message" instruction only surfaces when
  // that retry budget is already spent.
  const stallTracker = new RunStallTracker()
  const stallCheck = setInterval(() => {
    if (!stallTracker.check()) return
    const mins = Math.round(stallTracker.silenceMs() / 60_000)
    const what = stallTracker.stalledInTool
      ? `A tool call produced no output for ~${mins} minute${mins === 1 ? '' : 's'}`
      : `No response from the model provider for ~${mins} minute${mins === 1 ? '' : 's'}`
    const msg = `${what} — ${STALL_ERROR_MARKER}. Send a new message to retry.`
    post({ t: 'log', level: 'error', msg: `stall watchdog fired: ${msg}` })
    post({ t: 'event', ev: { type: 'error', error: { message: msg } } })
    try {
      session.abort()
    } catch {}
    setTimeout(() => {
      if (!stallTracker.active) return // the abort produced a real agent_end
      stallTracker.noteEvent('agent_end')
      post({ t: 'event', ev: { type: 'agent_end', reason: 'stalled' } })
    }, 15_000)
  }, 30_000)
  stallCheck.unref()

  session.subscribe((event) => {
    const raw = event as { type?: unknown; toolCallId?: unknown }
    stallTracker.noteEvent(String(raw.type ?? ''), raw.toolCallId)
    if (raw.type === 'usage_update') {
      const usage = (event as { usage?: { promptTokens?: number } }).usage
      if (typeof usage?.promptTokens === 'number') latestPromptTokens = usage.promptTokens
    }
    // The display_state_changed firehose is large and derivable; skip it.
    if ((event as { type: string }).type === 'display_state_changed') return
    const ev = sanitizeEvent(event as unknown as Record<string, unknown>)
    if (ev.type === 'tool_suspended' && ev.toolName === 'submit_plan') enrichPlanSuspension(ev)
    // request_access grants land in state.sandboxAllowedPaths — rebuild the
    // isolated sandbox so grants apply to shell commands too.
    if (ev.type === 'state_changed') refreshSandbox()
    // The SDK's always-allow tools (task list + interactive/planning tools)
    // shouldn't need user approval (see task-auto-approve.ts). Approve
    // in-process and skip the event so no approval card flashes; on any
    // failure fall through so the run can't hang invisibly.
    if (
      ev.type === 'tool_approval_required' &&
      typeof ev.toolName === 'string' &&
      typeof ev.toolCallId === 'string'
    ) {
      try {
        const rules = session.permissions.getRules()
        if (shouldAutoApprove(ev.toolName, rules.tools[ev.toolName])) {
          session.respondToToolApproval({ decision: 'approve', toolCallId: ev.toolCallId })
          return
        }
      } catch (err) {
        post({ t: 'log', level: 'error', msg: `task auto-approve failed: ${String(err)}` })
      }
    }
    // YOLO (auto-approve) must cover sandbox access too: request_access is an
    // interactive suspension rather than a tool approval, so the SDK's yolo
    // handling never answers it and the card would prompt even with
    // auto-approve on. Grant in-process and skip the event; if the resume
    // fails, surface the card late rather than hanging the run invisibly.
    if (
      ev.type === 'tool_suspended' &&
      ev.toolName === 'request_access' &&
      typeof ev.toolCallId === 'string' &&
      (session.state.get() as { yolo?: unknown } | undefined)?.yolo === true
    ) {
      const toolCallId = ev.toolCallId
      stallTracker.noteGateResponse(toolCallId)
      session.respondToToolSuspension({ resumeData: 'Yes', toolCallId }).catch((err: unknown) => {
        post({ t: 'log', level: 'error', msg: `yolo sandbox auto-grant failed: ${String(err)}` })
        post({ t: 'event', ev: ev as never })
      })
      return
    }
    post({ t: 'event', ev: ev as never })
  })

  // Restore or select the thread before reporting ready.
  if (boot.threadId) {
    try {
      await session.thread.switch({ threadId: boot.threadId })
    } catch (err) {
      post({ t: 'log', level: 'error', msg: `thread.switch failed: ${String(err)}` })
    }
  } else if (boot.freshThread) {
    // No thread of its own yet: never inherit the folder's most recent thread
    // (it is another conversation's — see HostBootConfig.freshThread).
    try {
      await session.thread.create()
    } catch (err) {
      post({ t: 'log', level: 'error', msg: `thread.create failed: ${String(err)}` })
    }
  }
  if (boot.mode) {
    try {
      await session.mode.switch({ modeId: boot.mode })
    } catch (err) {
      post({ t: 'log', level: 'error', msg: `mode.switch failed: ${String(err)}` })
    }
  }
  if (boot.modelId) {
    try {
      await session.model.switch(boot.modelId)
    } catch (err) {
      post({ t: 'log', level: 'error', msg: `model.switch failed: ${String(err)}` })
    }
  }

  // Reconcile Yardarm's guidance entries in the plugin-instructions state so
  // they reach the system prompt. Confidence, follow-up, and knowledge
  // entries are removed (not just not-added) when disabled/empty, so turning
  // a setting off or deleting notes also clears state persisted by an earlier
  // boot — the knowledge block is matched by its stable prefix because its
  // contents change with the notes. Re-appending keeps the original order, so
  // an unchanged config never writes.
  try {
    const st = (session.state.get() ?? {}) as { pluginInstructions?: string[] }
    const prev = st.pluginInstructions ?? []
    const next = prev.filter(
      (entry) =>
        // Prefix match (not exact): clears older wordings of the guidance
        // persisted by previous app versions.
        !entry.startsWith(CONFIDENCE_GUIDANCE_PREFIX) &&
        !entry.startsWith(PLAN_ESTIMATE_GUIDANCE_PREFIX) &&
        !entry.startsWith(PLAN_APPROVED_GUIDANCE_PREFIX) &&
        entry !== SUGGEST_KNOWLEDGE_GUIDANCE &&
        entry !== FOLLOW_UP_GUIDANCE &&
        !entry.startsWith(KNOWLEDGE_BLOCK_PREFIX)
    )
    if (!next.includes(ASK_USER_GUIDANCE)) next.push(ASK_USER_GUIDANCE)
    if (boot.confidenceGuidance !== false) next.push(CONFIDENCE_GUIDANCE)
    const knowledgeBlock = boot.knowledgeNotes
      ? buildKnowledgeBlock(boot.knowledgeNotes.pinned, boot.knowledgeNotes.lookup)
      : null
    if (knowledgeBlock) next.push(knowledgeBlock)
    if (boot.knowledgeNotes?.suggestGuidance) next.push(SUGGEST_KNOWLEDGE_GUIDANCE)
    if (boot.followUpSuggestions !== false) next.push(FOLLOW_UP_GUIDANCE)
    // Last, so adding it never reorders the entries above (prefix-cache
    // friendly): the plan card shows the estimate and sizes the goal's turn
    // limit from it.
    next.push(PLAN_ESTIMATE_GUIDANCE)
    next.push(PLAN_APPROVED_GUIDANCE)
    if (next.length !== prev.length || next.some((entry, i) => entry !== prev[i])) {
      await session.state.set({ pluginInstructions: next } as never)
    }
  } catch (err) {
    // Guidance is best-effort; never block boot on it.
    post({ t: 'log', level: 'error', msg: `guidance state.set failed: ${String(err)}` })
  }

  // Self-verification guidance is reconciled (remove both variants, append the
  // active one) rather than just appended: the setVerification command toggles
  // it live, and the browser variant can change between boots. state.set
  // replaces the pluginInstructions array wholesale, which is what we want.
  const reconcileVerification = async (enabled: boolean, browser: boolean): Promise<void> => {
    try {
      const st = (session.state.get() ?? {}) as { pluginInstructions?: string[] }
      const prev = st.pluginInstructions ?? []
      const variants = [
        buildVerificationGuidance({ browser: false }),
        buildVerificationGuidance({ browser: true })
      ]
      const next = prev.filter((entry) => !variants.includes(entry))
      if (enabled) next.push(buildVerificationGuidance({ browser }))
      if (next.length !== prev.length || next.some((entry, i) => entry !== prev[i])) {
        await session.state.set({ pluginInstructions: next } as never)
      }
    } catch (err) {
      // Best-effort steering; never block boot or command handling on it.
      post({ t: 'log', level: 'error', msg: `verification state.set failed: ${String(err)}` })
    }
  }
  await reconcileVerification(
    boot.verification?.enabled === true,
    boot.verification?.browser === true
  )

  // Full sandbox mode: bring isolation up before ready so the very first
  // shell command already runs contained. Fail visible — on error the state
  // reports isolation off plus the error instead of pretending.
  let bootSandbox: SandboxRuntimeInfo = {
    enabled: false,
    allowNetwork: boot.sandbox?.allowNetwork ?? true,
    available: process.platform === 'darwin' || process.platform === 'linux',
    backend: 'none'
  }
  if (boot.sandbox?.enabled) {
    try {
      const ws = await resolveWorkspaceForSandbox()
      const res = await sandboxManager.apply(ws, true, boot.sandbox.allowNetwork)
      if (!res.ok) {
        post({ t: 'log', level: 'error', msg: `sandbox isolation failed: ${res.error}` })
      }
      bootSandbox = sandboxManager.status(ws)
    } catch (err) {
      post({ t: 'log', level: 'error', msg: `sandbox isolation failed: ${String(err)}` })
      bootSandbox = { ...bootSandbox, error: String(err) }
    }
  }

  // Host-synthesized sandbox keys ride along with the mastracode state so
  // the session manager can seed handle.meta (mirrors how yolo arrives).
  const readyState = JSON.parse(JSON.stringify(session.state.get() ?? {})) as Record<
    string,
    unknown
  >
  readyState.fullSandbox = bootSandbox.enabled
  readyState.sandboxNetwork = bootSandbox.allowNetwork
  readyState.isolationAvailable = bootSandbox.available
  if (bootSandbox.error) readyState.sandboxError = bootSandbox.error
  readyState.compressionEnabled = boot.compression?.enabled ?? false
  readyState.compressionSaved = 0

  post({
    t: 'ready',
    threadId: session.thread.getId(),
    mode: session.mode.get(),
    modelId: session.model.get(),
    state: readyState
  })

  async function respond(reqId: string, fn: () => Promise<unknown>): Promise<void> {
    try {
      const data = await fn()
      post({ t: 'response', reqId, ok: true, data })
    } catch (err) {
      post({ t: 'response', reqId, ok: false, error: String(err) })
    }
  }

  /** In-flight OAuth login flows, keyed by the login command's reqId. */
  const oauthFlows = new Map<
    string,
    { abort: AbortController; resolvePrompt: ((value: string) => void) | null }
  >()

  parentPort.on('message', (ev) => {
    const cmd = ev.data
    void (async () => {
      try {
        switch (cmd.t) {
          case 'send':
            stallTracker.noteSend()
            session.sendMessage({ content: cmd.text, files: cmd.files }).catch((err: unknown) => {
              post({ t: 'log', level: 'error', msg: `sendMessage failed: ${String(err)}` })
              post({
                t: 'event',
                ev: { type: 'error', error: { message: String(err) } }
              })
            })
            break
          case 'approve':
            // The gate is answered — the tool (or the model) must make
            // progress now, so the stall watchdog re-arms for this call.
            stallTracker.noteGateResponse(cmd.toolCallId)
            session.respondToToolApproval({
              decision: cmd.decision,
              toolCallId: cmd.toolCallId,
              declineContext: cmd.feedback ? { message: cmd.feedback } : undefined
            })
            break
          case 'alwaysAllowTool':
            await session.permissions.setForTool({ toolName: cmd.toolName, policy: 'allow' })
            break
          case 'suspension': {
            // SDK quirk: resumeToolCall re-enters the tool-approval gate with
            // requireToolApproval on, and only exempts ask_user/request_access.
            // submit_plan resumes ({action: 'approved'|'rejected', ...}) carry no
            // `approved` key, so the gate auto-denies them ("Tool call was not
            // approved by the user") and the plan decision/feedback never reaches
            // the tool. Spread in `approved: true` (approve the tool-call
            // execution — the plan verdict itself is carried by `action`); the
            // tool's zod resume schema strips the extra key.
            let resumeData = cmd.resumeData
            const pending = session.displayState.get().pendingSuspensions.get(cmd.toolCallId)
            if (
              pending?.toolName === 'submit_plan' &&
              resumeData !== null &&
              typeof resumeData === 'object' &&
              !Array.isArray(resumeData) &&
              !('approved' in resumeData)
            ) {
              resumeData = { ...(resumeData as Record<string, unknown>), approved: true }
            }
            // CLI parity: record the approved plan in session state so the
            // build-mode prompt carries it as "# Approved Plan — implement the
            // approved plan above". Without it nothing in later turns says the
            // plan is approved, and a careful model re-submits it.
            if (
              pending?.toolName === 'submit_plan' &&
              resumeData !== null &&
              typeof resumeData === 'object' &&
              (resumeData as Record<string, unknown>).action === 'approved'
            ) {
              const approved = resumeData as Record<string, unknown>
              if (typeof approved.plan === 'string' && approved.plan.trim()) {
                try {
                  await session.state.set({
                    activePlan: {
                      title: typeof approved.title === 'string' ? approved.title : '',
                      plan: approved.plan,
                      approvedAt: new Date().toISOString()
                    }
                  } as never)
                } catch (err) {
                  post({ t: 'log', level: 'error', msg: `activePlan set failed: ${String(err)}` })
                }
              }
            }
            // Same as approvals: once answered, silence is a stall again.
            stallTracker.noteGateResponse(cmd.toolCallId)
            await session.respondToToolSuspension({
              resumeData,
              toolCallId: cmd.toolCallId
            })
            break
          }
          case 'abort':
            session.abort()
            break
          case 'ideNote':
            await respond(cmd.reqId, async () => {
              // Gate order matters — the holds apply to BOTH delivery modes:
              // persisting a row mid-suspension would interleave it between a
              // suspended tool call and its result (providers reject that),
              // and the active signal path has its own hazards (see below).
              const ds = session.displayState.get()
              // sdk 1.0.1 parks signals sent while an abort is in flight
              // until the stream idles — where they'd fall to the idle path.
              // Hold the note back instead.
              if (session.run.isAbortRequested()) return { delivered: false, reason: 'aborting' }
              // The active path declines a parked tool approval ("interrupted
              // by user message") — hold the note back and let the manager
              // retry once the approval resolves.
              if (ds.pendingApprovals.size > 0) return { delivered: false, reason: 'approval' }
              // A signal queued onto a suspended run can drain into a paid
              // follow-up run — hold back here too.
              if (ds.pendingSuspensions.size > 0) return { delivered: false, reason: 'suspension' }
              // Replicate Session.sendSignal's own active-branch condition
              // (sdk 1.0.1) and call sendSignal in the same synchronous tick:
              // if any of these are false the SDK falls to its idle path and
              // *starts a new run* ('wake'), which an IDE note must never do.
              const running =
                session.run.getRunId() !== null &&
                session.stream.activeRunId() !== null &&
                session.run.isRunning()
              if (running) {
                // Bare contents: the SDK wraps signals in its own
                // <system-reminder> markup and escapes nested tags.
                const result = session.sendSignal({ type: 'system-reminder', contents: cmd.text })
                await result.accepted
                post({
                  t: 'log',
                  level: 'info',
                  msg: `ide-note signalled mid-run (${cmd.text.length} chars)`
                })
                return { delivered: true, mode: 'mid-run' }
              }
              // Idle: persist the note directly into the thread's memory so
              // the next run recalls it — never wake the session. The SDK's
              // own idle affordances don't work here: 'wake' starts a run,
              // and persisted 'system-reminder'/'reactive' signal rows are
              // dropped from recall by filterSystemReminderMessages. A
              // user-typed signal WITH an explicit tagName survives both
              // normalization and the recall filter, and renders on the next
              // run as <system-reminder type="ide-edit">…</system-reminder>.
              // Persisting via memory.saveMessages (not the runtime's persist
              // path) avoids synthetic stream frames that would look like a
              // phantom run to the event translator.
              const threadId = session.thread.getId()
              // Fresh chat with no thread yet: don't create one for a note —
              // the manager delivers it with the first prompt instead.
              if (!threadId) return { delivered: false, reason: 'idle' }
              const { signalToMastraDBMessage } = await runtimeImport<{
                signalToMastraDBMessage: (
                  signal: {
                    type: string
                    tagName: string
                    attributes: Record<string, string>
                    contents: string
                  },
                  args: { threadId: string; resourceId: string }
                ) => unknown
              }>('@mastra/core/agent')
              const dbMessage = signalToMastraDBMessage(
                {
                  type: 'user',
                  tagName: 'system-reminder',
                  attributes: { type: 'ide-edit' },
                  contents: cmd.text
                },
                { threadId, resourceId: session.identity.getResourceId() }
              )
              await resolveMemory().saveMessages({ messages: [dbMessage] })
              post({
                t: 'log',
                level: 'info',
                msg: `ide-note persisted to thread (${cmd.text.length} chars)`
              })
              return { delivered: true, mode: 'persisted' }
            })
            break
          case 'resizeImageResult': {
            const settle = pendingResizes.get(cmd.reqId)
            if (settle) {
              settle(
                cmd.data && cmd.mediaType
                  ? {
                      data: new Uint8Array(Buffer.from(cmd.data, 'base64')),
                      mediaType: cmd.mediaType
                    }
                  : null
              )
            }
            break
          }
          case 'steer':
            await respond(cmd.reqId, async () => {
              // Same holds as ideNote: a user message sent mid-run declines a
              // parked tool approval ("interrupted by user message"), drains
              // into a follow-up run past a suspension, and is parked until
              // the stream idles while an abort is in flight.
              const ds = session.displayState.get()
              if (session.run.isAbortRequested()) return { delivered: false, reason: 'aborting' }
              if (ds.pendingApprovals.size > 0) return { delivered: false, reason: 'approval' }
              if (ds.pendingSuspensions.size > 0) return { delivered: false, reason: 'suspension' }
              // Session.sendSignal's own active-branch condition, checked in
              // the same synchronous tick as the send below — otherwise the
              // SDK would start a NEW run instead of joining the active one.
              const running =
                session.run.getRunId() !== null &&
                session.stream.activeRunId() !== null &&
                session.run.isRunning()
              if (!running) return { delivered: false, reason: 'idle' }
              // Session.sendMessage → sendSignal({ type: 'user' }) marks the
              // signal `delivery: 'while-active'` and dispatches it onto the
              // active run. Not awaited: admission is decided synchronously
              // above, and a late failure surfaces as an error event exactly
              // like a normal send.
              session.sendMessage({ content: cmd.text, files: cmd.files }).catch((err: unknown) => {
                post({ t: 'log', level: 'error', msg: `steer sendMessage failed: ${String(err)}` })
                post({
                  t: 'event',
                  ev: { type: 'error', error: { message: String(err) } }
                })
              })
              post({
                t: 'log',
                level: 'info',
                msg: `user message steered mid-run (${cmd.text.length} chars)`
              })
              return { delivered: true }
            })
            break
          case 'setMode':
            try {
              await session.mode.switch({ modeId: cmd.mode })
            } catch (err) {
              post({ t: 'log', level: 'error', msg: `mode.switch failed: ${String(err)}` })
              post({
                t: 'event',
                ev: { type: 'error', error: { message: `Mode switch failed: ${String(err)}` } }
              })
              // The manager persisted the requested mode optimistically; emit
              // the session's true mode so DB and UI revert to reality.
              post({
                t: 'event',
                ev: { type: 'mode_changed', modeId: session.mode.get() }
              })
            }
            break
          case 'setModel':
            try {
              await session.model.switch(cmd.modelId)
            } catch (err) {
              post({ t: 'log', level: 'error', msg: `model.switch failed: ${String(err)}` })
              post({
                t: 'event',
                ev: { type: 'error', error: { message: `Model switch failed: ${String(err)}` } }
              })
              // The manager persisted the requested model optimistically; emit
              // the session's true model so DB and UI revert to reality.
              post({
                t: 'event',
                ev: { type: 'model_changed', modelId: session.model.get() }
              })
            }
            break
          case 'setYolo':
            await session.state.set({ yolo: cmd.yolo } as never)
            break
          case 'setCompression':
            compression.setEnabled(cmd.enabled)
            compression.setVerbosity(cmd.verbosity)
            break
          case 'setVerification':
            await reconcileVerification(cmd.enabled, cmd.browser)
            break
          case 'setThinking':
            await session.state.set({ thinkingLevel: cmd.level } as never)
            break
          case 'setSandbox':
            await respond(cmd.reqId, async () => {
              const ws = await resolveWorkspaceForSandbox()
              await sandboxManager.apply(ws, cmd.enabled, cmd.allowNetwork)
              // Truthful status: reflects what is actually applied (plus any
              // error), so the main process can reconcile the DB and UI.
              return sandboxManager.status(ws)
            })
            break
          case 'newThread':
            await respond(cmd.reqId, async () => {
              const thread = await session.thread.create()
              refreshSandbox()
              return { threadId: thread.id }
            })
            break
          case 'threadList':
            await respond(cmd.reqId, async () => {
              const threads = await session.thread.list()
              const firsts = await session.thread.firstUserMessages({
                threadIds: threads.map((t) => t.id)
              })
              const activeId = session.thread.getId()
              return threads
                .map((t) => {
                  const first = firsts.get(t.id)
                  const textPart = first?.content.parts.find((c) => c.type === 'text')
                  return {
                    id: t.id,
                    title: t.title,
                    createdAt: new Date(t.createdAt).getTime(),
                    updatedAt: new Date(t.updatedAt).getTime(),
                    totalTokens: t.tokenUsage?.totalTokens,
                    preview:
                      textPart && 'text' in textPart ? textPart.text.slice(0, 200) : undefined,
                    active: t.id === activeId
                  }
                })
                .sort((a, b) => b.updatedAt - a.updatedAt)
            })
            break
          case 'threadSwitch':
            await respond(cmd.reqId, async () => {
              await session.thread.switch({ threadId: cmd.threadId })
              refreshSandbox()
              return { threadId: session.thread.getId() }
            })
            break
          case 'threadRename':
            await respond(cmd.reqId, async () => {
              // SDK constraint: rename applies to the session's active thread.
              await session.thread.rename({ title: cmd.title })
              return null
            })
            break
          case 'threadClone':
            await respond(cmd.reqId, async () => {
              const thread = await session.thread.clone({
                sourceThreadId: cmd.sourceThreadId,
                title: cmd.title
              })
              return { threadId: thread.id }
            })
            break
          case 'forkThread':
            await respond(cmd.reqId, async () => {
              // Runs on the fork's own fresh host so the source subchat's
              // host/stream is never disturbed. Memory has no thread-scoped
              // list, so briefly bind to the source to read its message
              // order for the anchor cut.
              await session.thread.switch({ threadId: cmd.sourceThreadId })
              const sourceMsgs = await session.thread.listActiveMessages()
              const anchorIdx = sourceMsgs.findIndex((m) => m.id === cmd.anchorMessageId)
              if (anchorIdx < 0) throw new Error('anchor message not found in source thread')
              // clone() binds the session to the new thread and rebinds the stream.
              const thread = await session.thread.clone({
                sourceThreadId: cmd.sourceThreadId,
                title: cmd.title
              })
              const cloneMsgs = await session.thread.listActiveMessages()
              // Clones get fresh message ids but preserve order, so the cut
              // falls back to the source index (id match kept as a guard).
              const idIdx = cloneMsgs.findIndex((m) => m.id === cmd.anchorMessageId)
              const idx = idIdx >= 0 ? idIdx : Math.min(anchorIdx, cloneMsgs.length - 1)
              const ids = cloneMsgs.slice(idx + 1).map((m) => m.id)
              if (ids.length > 0) await resolveMemory().deleteMessages(ids)
              // Source → clone id map for the retained prefix, so rollback
              // anchors keep working in the forked transcript.
              const idMap: Record<string, string> = {}
              for (let i = 0; i <= idx && i < sourceMsgs.length; i++) {
                idMap[sourceMsgs[i].id] = cloneMsgs[i].id
              }
              refreshSandbox()
              return { threadId: thread.id, idMap }
            })
            break
          case 'threadDelete':
            await respond(cmd.reqId, async () => {
              // Deleting the active thread would leave the session unbound;
              // move to a fresh thread first so the agent stream stays usable.
              if (session.thread.getId() === cmd.threadId) {
                await session.thread.create()
              }
              await session.thread.delete({ threadId: cmd.threadId })
              return { threadId: session.thread.getId() }
            })
            break
          case 'rewindThread':
            await respond(cmd.reqId, async () => {
              // Yardarm already truncated its own chat DB and restored the
              // files; here we bring the agent's memory in line. Assistant
              // message ids in Yardarm's DB are SDK message ids, so the last
              // surviving assistant message anchors the cut.
              const msgs = await session.thread.listActiveMessages()
              const idx = msgs.findIndex((m) => m.id === cmd.anchorMessageId)
              let deleted = 0
              if (idx >= 0) {
                const ids = msgs.slice(idx + 1).map((m) => m.id)
                if (ids.length > 0) {
                  await resolveMemory().deleteMessages(ids)
                  deleted = ids.length
                }
              }
              return { deleted }
            })
            break
          case 'getPermissions':
            await respond(cmd.reqId, async () => {
              const rules = session.permissions.getRules()
              const grants = session.getGrants()
              return {
                categories: rules.categories,
                tools: rules.tools,
                grantedCategories: grants.categories,
                grantedTools: grants.tools
              }
            })
            break
          case 'setPermission':
            await respond(cmd.reqId, async () => {
              if (cmd.scope === 'category') {
                await session.permissions.setForCategory({
                  category: cmd.name as never,
                  policy: cmd.policy
                })
              } else {
                await session.permissions.setForTool({ toolName: cmd.name, policy: cmd.policy })
              }
              const rules = session.permissions.getRules()
              const grants = session.getGrants()
              return {
                categories: rules.categories,
                tools: rules.tools,
                grantedCategories: grants.categories,
                grantedTools: grants.tools
              }
            })
            break
          case 'goalGet':
            await respond(cmd.reqId, async () => {
              const threadId = session.thread.getId()
              if (!threadId) return null
              // The mode agent owns the objective methods (durable threadState 'goal' slot).
              const agent = controller.getCurrentAgent(session as never)
              const record = await agent.getObjective({ threadId })
              return record ? mapGoal(record) : null
            })
            break
          case 'goalSet':
            await respond(cmd.reqId, async () => {
              const threadId = session.thread.getId()
              if (!threadId) throw new Error('No active thread to attach the goal to')
              const agent = controller.getCurrentAgent(session as never)
              const record = await agent.setObjective(cmd.objective, {
                threadId,
                judgeModelId: cmd.judgeModelId,
                maxRuns: cmd.maxRuns
              })
              return record ? mapGoal(record) : null
            })
            break
          case 'goalClear':
            await respond(cmd.reqId, async () => {
              const threadId = session.thread.getId()
              if (!threadId) return null
              const agent = controller.getCurrentAgent(session as never)
              await agent.clearObjective({ threadId })
              // The approved plan stops being the standing instruction with
              // its goal; later prompts must not inherit it.
              try {
                await session.state.set({ activePlan: null } as never)
              } catch {}
              return null
            })
            break
          case 'goalUpdate':
            await respond(cmd.reqId, async () => {
              const threadId = session.thread.getId()
              if (!threadId) return null
              const agent = controller.getCurrentAgent(session as never)
              // No-ops (returns undefined) when the thread has no objective.
              const record = await agent.updateObjectiveOptions({
                threadId,
                judgeModelId: cmd.judgeModelId,
                maxRuns: cmd.maxRuns,
                status: cmd.status
              })
              return record ? mapGoal(record) : null
            })
            break
          case 'omGet':
            await respond(cmd.reqId, async () => {
              const st = (session.state.get() ?? {}) as Record<string, unknown>
              return {
                observerModelId: st.observerModelId,
                reflectorModelId: st.reflectorModelId,
                observationThreshold: st.observationThreshold,
                reflectionThreshold: st.reflectionThreshold,
                cavemanObservations: st.cavemanObservations,
                omScope: st.omScope
              }
            })
            break
          case 'omSet':
            await respond(cmd.reqId, async () => {
              const patch: Record<string, unknown> = {}
              for (const [k, v] of Object.entries(cmd.patch)) {
                if (v !== undefined) patch[k] = v
              }
              await session.state.set(patch as never)
              const st = (session.state.get() ?? {}) as Record<string, unknown>
              return {
                observerModelId: st.observerModelId,
                reflectorModelId: st.reflectorModelId,
                observationThreshold: st.observationThreshold,
                reflectionThreshold: st.reflectionThreshold,
                cavemanObservations: st.cavemanObservations,
                omScope: st.omScope
              }
            })
            break
          case 'listCommands':
            await respond(cmd.reqId, async () => {
              const loader = await runtimeImport<
                typeof import('@mastra/code-sdk/utils/slash-command-loader')
              >('@mastra/code-sdk/utils/slash-command-loader')
              const commands = await loader.loadCustomCommands(boot.cwd)
              return commands.map((c) => ({
                name: c.name,
                description: c.description,
                namespace: c.namespace
              }))
            })
            break
          case 'expandCommand':
            await respond(cmd.reqId, async () => {
              const loader = await runtimeImport<
                typeof import('@mastra/code-sdk/utils/slash-command-loader')
              >('@mastra/code-sdk/utils/slash-command-loader')
              const processor = await runtimeImport<
                typeof import('@mastra/code-sdk/utils/slash-command-processor')
              >('@mastra/code-sdk/utils/slash-command-processor')
              const commands = await loader.loadCustomCommands(boot.cwd)
              const meta = commands.find((c) => c.name === cmd.name)
              if (!meta) throw new Error(`Unknown command: /${cmd.name}`)
              const args = cmd.args.trim() ? cmd.args.trim().split(/\s+/) : []
              const prompt = await processor.processSlashCommand(meta, args, boot.cwd)
              return { prompt }
            })
            break
          case 'reloadHooks':
            await respond(cmd.reqId, async () => {
              mc.hookManager?.reload()
              return null
            })
            break
          case 'resourceInfo':
            await respond(cmd.reqId, async () => ({
              resourceId: session.identity.getResourceId()
            }))
            break
          case 'listPlugins':
            await respond(cmd.reqId, async () => mapPlugins(mc.loadedPlugins))
            break
          case 'pluginInstall':
            await respond(cmd.reqId, async () => {
              const pm = mc.pluginManager
              if (!pm) throw new Error('Plugin manager unavailable')
              if (cmd.source === 'local') await pm.installLocal(cmd.pathOrUrl, cmd.scope)
              else await pm.installGithub(cmd.pathOrUrl, cmd.scope)
              return mapPlugins(await pm.reload())
            })
            break
          case 'pluginUninstall':
            await respond(cmd.reqId, async () => {
              const pm = mc.pluginManager
              if (!pm) throw new Error('Plugin manager unavailable')
              await pm.uninstall(cmd.pluginId, cmd.scope)
              return mapPlugins(await pm.reload())
            })
            break
          case 'pluginSetEnabled':
            await respond(cmd.reqId, async () => {
              const pm = mc.pluginManager
              if (!pm) throw new Error('Plugin manager unavailable')
              await pm.setEnabled(cmd.pluginId, cmd.scope, cmd.enabled)
              return mapPlugins(await pm.reload())
            })
            break
          case 'pluginSetConfig':
            await respond(cmd.reqId, async () => {
              const pm = mc.pluginManager
              if (!pm) throw new Error('Plugin manager unavailable')
              await pm.setConfigValue(cmd.pluginId, cmd.scope, cmd.key, cmd.value)
              return mapPlugins(await pm.reload())
            })
            break
          case 'workflowsList':
            await respond(cmd.reqId, async () => {
              const svc = await runtimeImport<typeof import('@mastra/code-sdk/workflows/service')>(
                '@mastra/code-sdk/workflows/service'
              )
              const { workflows } = await svc.listWorkflows(mastraForWorkflows())
              return workflows.map(mapWorkflow)
            })
            break
          case 'workflowRun':
            await respond(cmd.reqId, async () => {
              const svc = await runtimeImport<typeof import('@mastra/code-sdk/workflows/service')>(
                '@mastra/code-sdk/workflows/service'
              )
              let input: unknown = {}
              const raw = cmd.inputJson?.trim()
              if (raw) {
                try {
                  input = JSON.parse(raw)
                } catch {
                  throw new Error('Workflow input must be valid JSON')
                }
              }
              const steps: Array<{ id: string; status: string }> = []
              const res = await svc.runWorkflow(
                mastraForWorkflows(),
                cmd.workflowId,
                input,
                (await buildWorkflowRequestContext()) as never,
                (evt) => {
                  const id = evt.payload?.id
                  if (evt.type === 'workflow-step-result' && typeof id === 'string') {
                    steps.push({ id, status: String(evt.payload?.status ?? 'unknown') })
                  }
                }
              )
              const errText =
                res.error === undefined
                  ? undefined
                  : res.error instanceof Error
                    ? res.error.message
                    : typeof res.error === 'string'
                      ? res.error
                      : JSON.stringify(res.error)
              return {
                status: res.status,
                steps,
                resultJson: res.result === undefined ? undefined : JSON.stringify(res.result),
                error: errText
              }
            })
            break
          case 'workflowDelete':
            await respond(cmd.reqId, async () => {
              const svc = await runtimeImport<typeof import('@mastra/code-sdk/workflows/service')>(
                '@mastra/code-sdk/workflows/service'
              )
              await svc.deleteWorkflow(mastraForWorkflows(), cmd.workflowId)
              return null
            })
            break
          case 'workflowGet':
            await respond(cmd.reqId, async () => {
              const svc = await runtimeImport<typeof import('@mastra/code-sdk/workflows/service')>(
                '@mastra/code-sdk/workflows/service'
              )
              const row = await svc.getWorkflow(mastraForWorkflows(), cmd.workflowId)
              if (!row) throw new Error('Workflow not found')
              // Only the editable definition fields — drop storage bookkeeping
              // (status, source, authorId, createdAt, updatedAt).
              const r = row as unknown as Record<string, unknown>
              const picked: Record<string, unknown> = {}
              for (const key of [
                'id',
                'description',
                'metadata',
                'inputSchema',
                'outputSchema',
                'stateSchema',
                'requestContextSchema',
                'graph'
              ]) {
                if (r[key] !== undefined) picked[key] = r[key]
              }
              return { definitionJson: JSON.stringify(picked, null, 2) }
            })
            break
          case 'workflowSave':
            await respond(cmd.reqId, async () => {
              let parsed: unknown
              try {
                parsed = JSON.parse(cmd.definitionJson)
              } catch {
                throw new Error('Definition must be valid JSON')
              }
              // Mirror the agent's save-workflow tool: normalize, then let
              // addDynamicWorkflow fully validate + upsert + live-register.
              let def = parsed
              try {
                const builder = await runtimeImport<{
                  normalizeWorkflowBuilderDefinition: (d: unknown) => unknown
                }>('@mastra/core/workflows/builder')
                def = builder.normalizeWorkflowBuilderDefinition(parsed)
              } catch {
                // Subpath unavailable in this runtime — addDynamicWorkflow
                // accepts builder input directly and validates before mutating.
              }
              await mastraForWorkflows().addDynamicWorkflow(def as never)
              const id = (def as { id?: unknown }).id
              return { id: typeof id === 'string' ? id : String(id ?? '') }
            })
            break
          case 'stateGet':
            await respond(cmd.reqId, async () => stateInfo())
            break
          case 'stateSet':
            await respond(cmd.reqId, async () => {
              const patch: Record<string, unknown> = {}
              for (const [k, v] of Object.entries(cmd.patch)) {
                if (v !== undefined) patch[k] = v
              }
              await session.state.set(patch as never)
              return stateInfo()
            })
            break
          case 'contextUsage':
            await respond(cmd.reqId, () => collectContextUsage())
            break
          case 'githubPrStatus':
            await respond(cmd.reqId, () => collectGithubPrStatus())
            break
          case 'githubPrSubscribe':
            await respond(cmd.reqId, async () => {
              const gh = mc.githubSignals
              if (!gh) throw new Error('GitHub signals are disabled — enable them in Settings')
              const threadId = session.thread.requireId()
              const result = await gh.subscribeThreadToPR({
                threadId,
                resourceId: session.identity.getResourceId(),
                pr: { number: cmd.number, owner: cmd.owner, repo: cmd.repo },
                mode: cmd.mode
              })
              if (result.syncResult && !result.syncResult.ok) {
                throw new Error(
                  result.syncResult.error ?? result.syncResult.stderr ?? 'PR sync failed'
                )
              }
              if (result.terminalState) {
                throw new Error(`PR #${cmd.number} is already ${result.terminalState}`)
              }
              return collectGithubPrStatus()
            })
            break
          case 'githubPrUnsubscribe':
            await respond(cmd.reqId, async () => {
              const gh = mc.githubSignals
              if (!gh) throw new Error('GitHub signals are disabled — enable them in Settings')
              const threadId = session.thread.requireId()
              await gh.unsubscribeThreadFromPR({
                threadId,
                resourceId: session.identity.getResourceId(),
                pr: { number: cmd.number, owner: cmd.owner, repo: cmd.repo }
              })
              return collectGithubPrStatus()
            })
            break
          case 'knowledgeList':
            // Knowledge browser (/knowledge). mc.knowledgeInspector is
            // undefined when knowledge is off (opt-in via settings.json
            // signals.experimentalKnowledge since mastracode 0.49) —
            // knowledgeInspectorUnavailableReason says why.
            await respond(cmd.reqId, async () => {
              const inspector = mc.knowledgeInspector
              if (!inspector) {
                return {
                  available: false,
                  unavailableReason:
                    mc.knowledgeInspectorUnavailableReason ??
                    'The knowledge inspector is unavailable in this workspace',
                  scopeLevel: cmd.scope ?? 'resource',
                  scopes: [],
                  entries: []
                }
              }
              const tree = await inspector.getScopeTree()
              const scopes = tree.roots.map((r) => ({
                level: r.level,
                available: r.available,
                reason: r.reason
              }))
              const level = cmd.scope ?? tree.defaultLevel
              const root = tree.roots.find((r) => r.level === level)
              if (root && !root.available) {
                return {
                  available: true,
                  unavailableReason: root.reason ?? `The ${level} scope is unavailable`,
                  scopeLevel: level,
                  scopes,
                  entries: []
                }
              }
              const list = await inspector.listNodes({ level, sort: 'name', limit: 100 })
              return {
                available: true,
                scopeLevel: list.scopeLevel,
                scopes,
                entries: list.nodes.map((n) => ({
                  handle: n.handle,
                  name: n.name,
                  scopeLevel: n.scope.level,
                  updatedAt: n.updatedAt,
                  records: n.relationshipCounts?.records
                }))
              }
            })
            break
          case 'knowledgeGet':
            await respond(cmd.reqId, async () => {
              const inspector = mc.knowledgeInspector
              if (!inspector) {
                return {
                  available: false,
                  unavailableReason:
                    mc.knowledgeInspectorUnavailableReason ??
                    'The knowledge inspector is unavailable in this workspace',
                  records: [],
                  mentioning: [],
                  related: []
                }
              }
              const detail = await inspector.getNode({ handle: cmd.id, recordLimit: 25 })
              const toEntry = (n: typeof detail.node): Record<string, unknown> => ({
                handle: n.handle,
                name: n.name,
                scopeLevel: n.scope.level,
                updatedAt: n.updatedAt,
                records: n.relationshipCounts?.records
              })
              const toRecord = (r: (typeof detail.records)[number]): Record<string, unknown> => ({
                text: r.text,
                capturedAt: r.capturedAt,
                when: r.when
              })
              // Dedupe by handle — a node can be both an outgoing target and an
              // incoming parent — and drop the node itself.
              const related = new Map<string, Record<string, unknown>>()
              for (const n of [...detail.outgoingTargets.nodes, ...detail.incomingParents.nodes]) {
                if (n.handle !== detail.node.handle) related.set(n.handle, toEntry(n))
              }
              return {
                available: true,
                entry: toEntry(detail.node),
                records: detail.records.map(toRecord),
                mentioning: detail.mentioningRecords.map(toRecord),
                content: detail.content,
                contentTruncated: detail.contentTruncated,
                related: [...related.values()]
              }
            })
            break
          case 'listSkills':
            await respond(cmd.reqId, async () => {
              const workspace = await controller.resolveWorkspace({ session: session as never })
              if (!workspace?.skills) return []
              const skills = await workspace.skills.list()
              return skills
                .filter((s) => s['user-invocable'] !== false)
                .map((s) => ({ name: s.name, description: s.description }))
            })
            break
          case 'runSkill':
            await respond(cmd.reqId, async () => {
              const workspace = await controller.resolveWorkspace({ session: session as never })
              if (!workspace?.skills) throw new Error('No workspace skills available')
              const skill = await workspace.skills.get(cmd.name)
              if (!skill) throw new Error(`Unknown skill: ${cmd.name}`)
              if (skill['user-invocable'] === false) {
                throw new Error(`Skill is not user-invocable: ${cmd.name}`)
              }
              const ws =
                await runtimeImport<typeof import('@mastra/core/workspace')>(
                  '@mastra/core/workspace'
                )
              let content = ws.formatSkillActivation(skill)
              const args = cmd.args.trim()
              if (args) content += `\n\nARGUMENTS: ${args}`
              // Match the CLI: escape closing tags so the wrapper stays intact.
              const escaped = content.replaceAll('</skill>', '&lt;/skill&gt;')
              return {
                display: `/skill ${cmd.name}${args ? ` ${args}` : ''}`,
                prompt: `<skill name="${skill.name}">\n${escaped}\n</skill>`
              }
            })
            break
          case 'listPacks':
            await respond(cmd.reqId, async () => {
              const onboarding = await runtimeImport<
                typeof import('@mastra/code-sdk/onboarding/index')
              >('@mastra/code-sdk/onboarding/index')
              authStorage.reload()
              const models = await controller.listAvailableModels()
              // Replicates the CLI's ProviderAccess derivation (no exported helper).
              const accessLevel = (id: string): 'oauth' | 'apikey' | false => {
                const cred = authStorage.get(id)
                if (cred?.type === 'oauth') return 'oauth'
                if (cred?.type === 'api_key' && cred.key.trim()) return 'apikey'
                return false
              }
              const hasEnv = (provider: string): 'apikey' | false =>
                models.some((m) => m.provider === provider && m.hasApiKey) ? 'apikey' : false
              const access: Record<string, 'oauth' | 'apikey' | false> = {
                anthropic: accessLevel('anthropic'),
                openai: accessLevel('openai-codex'),
                cerebras: hasEnv('cerebras'),
                google: hasEnv('google'),
                deepseek: hasEnv('deepseek'),
                'github-copilot': accessLevel('github-copilot')
              }
              for (const m of models) {
                if (m.hasApiKey && access[m.provider] === undefined) access[m.provider] = 'apikey'
              }
              const settings = await onboarding.loadSettings()
              const modePacks = onboarding
                .getAvailableModePacks(access as never, settings.customModelPacks)
                // 'custom' is the CLI's "New Custom Pack…" sentinel, not a real pack.
                .filter((p) => p.id !== 'custom')
                .map((p) => ({
                  id: p.id,
                  name: p.name,
                  description: p.description,
                  models: { ...p.models }
                }))
              const omPacks = onboarding.getAvailableOmPacks(access as never).map((p) => ({
                id: p.id,
                name: p.name,
                description: p.description,
                modelId: p.modelId
              }))
              return { modePacks, omPacks }
            })
            break
          case 'sttRegistry':
            await respond(cmd.reqId, async () => {
              const stt = await runtimeImport<typeof import('@mastra/code-sdk/voice/stt-registry')>(
                '@mastra/code-sdk/voice/stt-registry'
              )
              // Pick up keys saved in other hosts / the CLI since boot.
              authStorage.reload()
              const keyByProvider = new Map<string, boolean>()
              for (const m of stt.STT_MODELS) {
                if (!keyByProvider.has(m.provider)) {
                  keyByProvider.set(
                    m.provider,
                    !!resolveSttApiKey(m.provider, process.env, (p) =>
                      authStorage.getStoredApiKey(p)
                    )
                  )
                }
              }
              const entries: SttModelInfo[] = stt.STT_MODELS.map((m) => ({
                provider: m.provider,
                model: m.model,
                label: m.label,
                hasKey: keyByProvider.get(m.provider) ?? false,
                envVar: envVarFor(m.provider)
              }))
              return entries
            })
            break
          case 'transcribe':
            await respond(cmd.reqId, async () => {
              const stt = await runtimeImport<typeof import('@mastra/code-sdk/voice/stt-registry')>(
                '@mastra/code-sdk/voice/stt-registry'
              )
              const entry = stt.resolveSTTModel(cmd.provider, cmd.model)
              // Pick up keys saved in other hosts / the CLI since boot.
              authStorage.reload()
              const apiKey = resolveSttApiKey(entry.provider, process.env, (p) =>
                authStorage.getStoredApiKey(p)
              )
              if (!apiKey) throw new Error(missingKeyMessage(entry.provider))
              const audio = Buffer.from(cmd.audioBase64, 'base64')
              const spec = buildSttRequest(entry, cmd.mimeType, apiKey)
              let body: FormData | Uint8Array
              if (spec.bodyKind === 'multipart') {
                const form = new FormData()
                form.append('file', new Blob([audio], { type: cmd.mimeType }), 'audio.webm')
                form.append('model', entry.model)
                body = form
              } else {
                body = audio
              }
              const res = await fetch(spec.url, { method: 'POST', headers: spec.headers, body })
              if (!res.ok) {
                throw new Error(httpErrorMessage(entry.provider, res.status, await res.text()))
              }
              const json = (await res.json()) as unknown
              const text =
                entry.resolver === 'deepgram'
                  ? parseDeepgramTranscription(json)
                  : parseOpenAiTranscription(json)
              return { text }
            })
            break
          case 'listModels':
            await respond(cmd.reqId, async () => {
              const models = await controller.listAvailableModels()
              return models.map((m) => ({
                id: m.id,
                provider: m.provider,
                modelName: m.modelName,
                hasApiKey: m.hasApiKey,
                apiKeyEnvVar: m.apiKeyEnvVar,
                useCount: m.useCount
              }))
            })
            break
          case 'authList':
            await respond(cmd.reqId, async () => {
              // Pick up keys written by other hosts / the mastracode CLI.
              authStorage.reload()
              // list() returns raw auth.json keys; API keys are stored under
              // an `apikey:<provider>` prefix while OAuth logins use the bare
              // provider name. Normalize to plain provider names.
              const providers = new Set(
                authStorage
                  .list()
                  .map((entry: string) =>
                    entry.startsWith('apikey:') ? entry.slice('apikey:'.length) : entry
                  )
              )
              return [...providers].map((provider) => ({
                provider,
                hasKey: authStorage.hasStoredApiKey(provider) || authStorage.isLoggedIn(provider)
              }))
            })
            break
          case 'authAccounts':
            await respond(cmd.reqId, async () => {
              // Pick up accounts added by other hosts / the mastracode CLI.
              authStorage.reload()
              const out: Record<string, { id: string; label: string; active: boolean }[]> = {}
              for (const provider of cmd.providers) {
                // Optional call: the multi-account registry is a soft SDK surface.
                const accounts = authStorage.listAccounts?.(provider) ?? []
                out[provider] = accounts.map((a) => ({
                  id: a.id,
                  label: a.label,
                  active: a.active
                }))
              }
              return out
            })
            break
          case 'authSet':
            await respond(cmd.reqId, async () => {
              authStorage.reload()
              // Passing the provider's env var makes the key visible to model
              // resolution in this process immediately (not just on next boot).
              let envVar: string | undefined
              try {
                const models = await controller.listAvailableModels()
                envVar = models.find((m) => m.provider === cmd.provider)?.apiKeyEnvVar
              } catch {
                // Best effort — the key still lands in auth.json for next boot.
              }
              authStorage.setStoredApiKey(cmd.provider, cmd.key, envVar)
              bustModelCache()
              return null
            })
            break
          case 'authRemove':
            await respond(cmd.reqId, async () => {
              authStorage.reload()
              // API keys live under the `apikey:` prefix in auth.json.
              // Also undoes the env-var export, so the key stops authenticating now.
              authStorage.removeStoredApiKey(cmd.provider)
              bustModelCache()
              return null
            })
            break
          case 'authReload':
            await respond(cmd.reqId, async () => {
              // Credentials changed in another host — pick them up here.
              authStorage.reload()
              bustModelCache()
              return null
            })
            break
          case 'setEnv':
            await respond(cmd.reqId, async () => {
              // Env-var-referenced provider keys changed: the SDK's model
              // catalog and request auth read process.env directly, so
              // applying the vars here makes them visible immediately
              // (same trick authSet uses via setStoredApiKey's envVar).
              for (const [name, value] of Object.entries(cmd.vars)) {
                if (value === null) delete process.env[name]
                else process.env[name] = value
              }
              bustModelCache()
              return null
            })
            break
          case 'oauthProviders':
            await respond(cmd.reqId, async () => {
              const auth = await runtimeImport<typeof import('@mastra/code-sdk/auth/index')>(
                '@mastra/code-sdk/auth/index'
              )
              authStorage.reload()
              const infos = []
              for (const p of auth.getOAuthProviders()) {
                let loggedIn = authStorage.isLoggedIn(p.id)
                let expired = loggedIn && isExpiredOAuth(authStorage.get(p.id))
                if (expired) {
                  // getApiKey is patched with the coordinated refresh: a live
                  // refresh token silently renews the session right here; a
                  // dead one leaves the credential expired so the UI can
                  // offer a re-login instead of a false "Logged in".
                  try {
                    await authStorage.getApiKey(p.id)
                  } catch {}
                  authStorage.reload()
                  loggedIn = authStorage.isLoggedIn(p.id)
                  expired = loggedIn && isExpiredOAuth(authStorage.get(p.id))
                }
                infos.push({
                  id: p.id,
                  name: p.name,
                  usesCallbackServer: p.usesCallbackServer,
                  authModes: p.authModes?.map((m) => ({
                    id: m.id,
                    name: m.name,
                    description: m.description
                  })),
                  loggedIn,
                  expired
                })
              }
              return infos
            })
            break
          case 'oauthLogin': {
            const flowId = cmd.reqId
            const flow = {
              abort: new AbortController(),
              resolvePrompt: null as ((value: string) => void) | null
            }
            oauthFlows.set(flowId, flow)
            await respond(flowId, async () => {
              try {
                authStorage.reload()
                // login() persists the credential into auth.json on success.
                await authStorage.login(cmd.provider, {
                  authMode: cmd.authMode,
                  signal: flow.abort.signal,
                  onAuth: (info) =>
                    post({
                      t: 'oauth-status',
                      reqId: flowId,
                      kind: 'auth-url',
                      url: info.url,
                      instructions: info.instructions
                    }),
                  onProgress: (message) =>
                    post({ t: 'oauth-status', reqId: flowId, kind: 'progress', message }),
                  onPrompt: (prompt) =>
                    new Promise<string>((resolve) => {
                      flow.resolvePrompt = resolve
                      post({
                        t: 'oauth-status',
                        reqId: flowId,
                        kind: 'prompt',
                        message: prompt.message,
                        placeholder: prompt.placeholder
                      })
                    })
                })
                bustModelCache()
                return { loggedIn: authStorage.isLoggedIn(cmd.provider) }
              } finally {
                oauthFlows.delete(flowId)
              }
            })
            break
          }
          case 'oauthPrompt': {
            const flow = oauthFlows.get(cmd.reqId)
            if (flow?.resolvePrompt) {
              const resolve = flow.resolvePrompt
              flow.resolvePrompt = null
              resolve(cmd.value)
            }
            break
          }
          case 'oauthCancel':
            oauthFlows.get(cmd.reqId)?.abort.abort()
            break
          case 'oauthLogout':
            await respond(cmd.reqId, async () => {
              authStorage.reload()
              // Bare provider name = the OAuth credential (API keys live
              // under the apikey: prefix and are left untouched).
              authStorage.logout(cmd.provider)
              bustModelCache()
              return null
            })
            break
          case 'mcpStatus':
            // No manager (no servers configured) is a normal state, not an error.
            await respond(cmd.reqId, async () =>
              (mc.mcpManager?.getServerStatuses() ?? []).map(mapMcpStatus)
            )
            break
          case 'mcpAuthenticate':
            await respond(cmd.reqId, async () => {
              const mm = mc.mcpManager
              if (!mm) throw new Error('MCP manager unavailable')
              // Human consent flow: give the SDK 4 minutes (the main-process
              // request timeout is longer so the SDK's resolves-with-error
              // result — not an IPC timeout — is what the UI sees).
              const status = await mm.authenticateServer(cmd.serverName, {
                onAuthorizationUrl: (url) =>
                  post({ t: 'mcp-auth-url', serverName: cmd.serverName, url }),
                timeoutMs: 240_000
              })
              return mapMcpStatus(status)
            })
            break
          case 'mcpCancelAuth':
            await respond(cmd.reqId, async () => {
              const mm = mc.mcpManager
              if (!mm) throw new Error('MCP manager unavailable')
              return { cancelled: await mm.cancelServerAuthentication(cmd.serverName) }
            })
            break
          case 'mcpReconnect':
            await respond(cmd.reqId, async () => {
              const mm = mc.mcpManager
              if (!mm) throw new Error('MCP manager unavailable')
              return mapMcpStatus(await mm.reconnectServer(cmd.serverName))
            })
            break
          case 'mcpSetEnabled':
            await respond(cmd.reqId, async () => {
              const mm = mc.mcpManager
              if (!mm) throw new Error('MCP manager unavailable')
              if (cmd.mode === 'inherit')
                return mapMcpStatus(await mm.inheritServer(cmd.serverName))
              return mapMcpStatus(
                await mm.setServerDisabled(cmd.serverName, cmd.mode === 'disabled', {
                  global: cmd.global === true
                })
              )
            })
            break
          case 'lspDiagnostics':
            await respond(cmd.reqId, () =>
              collectLspDiagnostics(cmd.path, { root: cmd.root, content: cmd.content })
            )
            break
          case 'listToolNames':
            await respond(cmd.reqId, async () => {
              const perms = await runtimeImport<{
                TOOL_CATEGORIES: Record<string, { label: string; description: string }>
                getToolsForCategory: (category: string) => string[]
              }>('@mastra/code-sdk/permissions')
              return Object.entries(perms.TOOL_CATEGORIES).map(([category, meta]) => ({
                category,
                label: meta.label,
                description: meta.description,
                tools: perms.getToolsForCategory(category)
              }))
            })
            break
          case 'scaffoldPlugin':
            await respond(cmd.reqId, async () => {
              const scaffold = await runtimeImport<{
                scaffoldPlugin: (
                  targetDir: string,
                  options?: { id?: string; name?: string; projectRoot?: string }
                ) => string
              }>('@mastra/code-sdk/plugins/scaffold')
              const path = scaffold.scaffoldPlugin(cmd.targetDir, {
                id: cmd.id,
                name: cmd.name,
                projectRoot: cmd.projectRoot ?? boot.cwd
              })
              return { path }
            })
            break
          case 'prune': {
            // Mirrors the CLI's /prune: quiesce every mastracode writer, run
            // storage maintenance, then exit — the storage connection is
            // closed afterwards, so this host cannot keep running. The
            // session manager treats this host as gone once it responds.
            const log: string[] = []
            await respond(cmd.reqId, async () => {
              const ctl = controller as unknown as {
                getMastra?: () => { stopWorkers?: () => Promise<void> } | undefined
                stopIntervals?: () => Promise<void> | void
              }
              const quiesce = await Promise.allSettled([
                mc.mcpManager?.disconnect(),
                ctl.getMastra?.()?.stopWorkers?.(),
                ctl.stopIntervals?.()
              ])
              const stepNames = ['MCP disconnect', 'stop workers', 'stop intervals']
              quiesce.forEach((r, i) => {
                if (r.status === 'rejected')
                  log.push(`Warning: ${stepNames[i]} failed: ${String(r.reason)}`)
              })
              const sm = await runtimeImport<{
                runStorageMaintenance: (opts: {
                  maintenance: unknown
                  vacuum: boolean
                  keepMemory?: boolean
                  log: (line: string) => void
                }) => Promise<unknown>
              }>('@mastra/code-sdk/utils/storage-maintenance')
              await sm.runStorageMaintenance({
                maintenance: mc.storageMaintenance,
                vacuum: cmd.vacuum,
                keepMemory: cmd.keepMemory,
                log: (line) => log.push(line)
              })
              return { log }
            })
            // Give the response message time to flush before exiting.
            setTimeout(() => process.exit(0), 500)
            break
          }
          case 'shutdown':
            // Our language servers are not in this process group and
            // would outlive the host as orphans — reap them (best effort,
            // bounded so shutdown can't hang).
            try {
              await Promise.race([
                Promise.allSettled(
                  [...lspClients.values()].map((p) => p.then((c) => c.shutdown?.()))
                ),
                new Promise((r) => setTimeout(r, 1500))
              ])
            } catch {}
            // Stop any in-process prompt schedules (experimental schedule
            // tools, mastracode 0.44) so their timers can't fire mid-exit.
            try {
              const scheduler = mc.threadScheduler as { stop?: () => void } | undefined
              scheduler?.stop?.()
            } catch {}
            // Leave the cross-process pubsub politely (broker election
            // tolerates unclean exits, but this avoids stale-socket churn).
            // close() lives on the concrete SignalsPubSub, not the base type.
            try {
              const pubsub = mc.signalsPubSub as { close?: () => Promise<void> } | undefined
              await Promise.race([
                Promise.resolve(pubsub?.close?.()),
                new Promise((r) => setTimeout(r, 1000))
              ])
            } catch {}
            process.exit(0)
        }
      } catch (err) {
        post({ t: 'log', level: 'error', msg: `command ${cmd.t} failed: ${String(err)}` })
      }
    })()
  })

  parentPort.start?.()
}

main().catch((err) => {
  post({
    t: 'boot-error',
    error: err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err)
  })
  process.exit(1)
})
