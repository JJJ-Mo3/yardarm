# Yardarm — agent instructions

Yardarm is a standalone Electron desktop UI for the Mastra Code (mastracode) CLI coding agent.
No accounts or login — everything runs locally against mastracode's own config files.

## Architecture

- `src/main/` — Electron main process. Entry: `src/main/index.ts`.
  - `src/main/agent-host/agent-host.ts` — one `utilityProcess` is forked per active subchat; it
    imports the bundled mastracode SDK and speaks the JSON protocol defined in
    `src/shared/ipc-types.ts`. These two files are the SDK boundary — they are what changes when
    the vendored mastracode version changes.
  - `src/main/agent-host/` also holds the token-compression subsystem: `prompt-compression.ts`
    (pure, prefix-stable prompt transforms + verbosity steering), `compression-processor.ts`
    (the `inputProcessors` wrapper), and `retrieval-store.ts` (bounded originals store backing
    the auto-approved `retrieve_full_output` extra tool).
  - `src/main/lib/agent/` — session manager, SDK-event → UI-message translation, storage clamp.
  - `src/main/lib/db/` — better-sqlite3 + drizzle; schema in `db/schema.ts`. The app DB
    (`yardarm.db`) lives in Electron userData, separate from mastracode's config.
  - `src/main/lib/git/` — worktree lifecycle (`worktree.ts`), git ops, gh CLI integration.
  - `src/main/lib/mastra-config/` — readers/writers for mastracode's shared JSON config files.
  - `src/main/lib/trpc/` — tRPC over IPC. `trpc.ts` exports `router`/`publicProcedure`
    (superjson transformer); one router file per domain in `trpc/routers/`, registered in
    `routers/index.ts`. Inputs are validated with zod.
- `src/preload/index.ts` — sandboxed; `trpc-electron` is bundled in (it cannot `require()`
  external modules).
- `src/renderer/src/` — React 19 UI. Feature folders under `features/<domain>/` (agents,
  analytics, boot, changes, factory, file-viewer, guide, onboarding, preview,
  project-settings, schedules, settings, sidebar, terminal, wiki, workflows).
  Shared shadcn-style primitives in `components/ui/`; `lib/utils.ts` has `cn()` and `timeAgo()`.
- `src/shared/` — types shared across processes (`ipc-types.ts`, `ui-message.ts`,
  `mastra-settings.ts`). Path aliases: `@shared` (all processes), `@` (renderer only).

## Build & verify

- `pnpm dev` — run the app in dev mode.
- `pnpm typecheck` — two projects: `tsconfig.node.json` (main/preload/shared) and
  `tsconfig.web.json` (renderer). Must pass before committing.
- `pnpm lint`, `pnpm format:check`, `pnpm test` — ESLint, Prettier, Vitest.
- `pnpm check:commands` — verifies slash-command coverage against the canonical list.
- `pnpm package` — stages the agent runtime into `vendor/`, builds, and produces
  `dist/mac-arm64/Yardarm.app`. Repo convention: after packaging-affecting changes, boot-check
  the packaged binary (launch it, confirm it is still alive after ~10s with an empty error log)
  before committing.

## Code conventions

- Style is Prettier-enforced: no semicolons, single quotes, no trailing commas, print width 100.
- Exported functions have explicit return types; React components return `React.JSX.Element`.
- Nontrivial files start with a `/** ... */` header comment describing their purpose.
- Interactive controls (buttons, selects, switches, tabs) get a descriptive tooltip via the
  `Tip` wrapper from `src/renderer/src/components/ui/tooltip.tsx` — never a bare `title=`
  attribute. Wrap possibly-disabled controls in `<span className="inline-flex">` inside the Tip
  (disabled elements don't fire Radix tooltips). `title=` is acceptable only on non-interactive
  truncated text and `<option>` elements.
- Empty catch blocks (`catch {}`) are intentional for best-effort operations.
- mastracode config writes go through the queued atomic read-modify-write pattern in
  `src/main/lib/mastra-config/settings-json.ts` and must preserve unknown keys — the files are
  shared with the CLI.
- Messages are persisted through `clampMessageForStorage`
  (`src/main/lib/agent/message-clamp.ts`) so SQLite rows can't grow unboundedly.

## Gotchas

- `vendor/` is gitignored; `scripts/build-agent-runtime.mjs` stages a self-contained mastracode
  runtime there for packaging (npm-staged because electron-builder's pnpm walker mis-pairs
  multi-version `@ai-sdk/*` packages). mastracode deliberately lives in devDependencies.
- Bumping the bundled runtime: edit the exact `mastracode` + `@mastra/code-sdk` pins in
  package.json → `pnpm install` → `pnpm typecheck` (the SDK boundary lives in
  `src/main/agent-host/agent-host.ts`) → verify the deep-import subpaths used by
  `runtimeImport` still resolve → verify full sandbox mode still works: it swaps the
  soft-private `Workspace._sandbox` field and builds an isolated `LocalSandbox` via
  `ws.sandbox.constructor` (`src/main/agent-host/sandbox-isolation.ts`), so check that field,
  the `nativeSandbox` option names, and static `detectIsolation()` against the new SDK →
  re-verify `src/main/lib/mastra-config/mcp-oauth-mirror.ts` against the SDK's
  `getOAuthStoragePath`/`getStorageKeyFingerprint` (dist/mcp/manager.js) — the cross-worktree
  sign-in mirror reimplements that unversioned fingerprint, and its vitest known-vector test is
  the tripwire → re-verify the IDE diagnostics collector (`collectLspDiagnostics` in
  agent-host.ts): it reads the LSP client's soft-private `diagnostics` map under both raw and
  percent-encoded `file://` keys because servers normalize URIs and the SDK's raw-key lookups
  miss publishes for paths with spaces (every worktree under "Application Support"), and
  TS/JS, web, YAML, Python, ERB, Go, Rust and Ruby diagnostics bypass the SDK's LSPManager
  entirely: `getLspClient` constructs the SDK's `LSPClient` class (deep import
  `@mastra/code-sdk/lsp/client`) around the servers in the `LSP_SERVERS` table — the bundled
  typescript-language-server (staged into the runtime by build-agent-runtime.mjs), the
  downloadable pack servers (vscode-langservers-extracted, yaml-language-server, pyright,
  @herb-tools/language-server — resolved from `<userData>/lsp-servers/<pack>/<version>` via
  `lsp-pack-resolve.ts`, repo node_modules fallback in dev; all node servers run via
  `process.execPath` + `ELECTRON_RUN_AS_NODE`) plus external
  toolchain binaries (gopls / rust-analyzer / ruby-lsp, resolved from PATH + well-known
  install dirs by `findExecutable`) — so check that class's constructor/initialize
  signatures, the
  `{ process, initialization }` spawn-result shape, and the soft-private `connection` field
  against the new SDK — after initialize, `getLspClient` re-registers the client's
  `workspace/configuration` handler to answer per-section from the server's settings, because
  the SDK's stock `{}` answers drop the validate flags and crash the html server's embedded
  JS mode →
  re-verify `SEED_PROVIDER_ENV_VARS` (`src/shared/provider-key-env.ts`) and the catalog's
  `apiKeyEnvVar` names against the new SDK's provider registry →
  `pnpm package` restages `vendor/` → packaged boot-check + a real agent turn.
  Dev typecheck alone does not prove the packaged runtime (npm-staged vs pnpm dev trees).
- Agent LSP tools (string_replace_lsp / lsp_inspect) are opt-in since mastracode 0.36: the
  SDK's workspace factory reads settings.json `lsp` and skips LSP entirely when falsy.
  `seedLspEnabled()` (settings-json.ts, called from `src/main/index.ts` before preflight)
  seeds `lsp: true` when the key is absent; an explicit user `false` is respected.
- Built-in explore/plan/execute subagents are OFF by default since SDK 1.16: the SDK exports a
  `builtinSubagents` array that must be passed explicitly in the `subagents` option to enable
  them (a provided array fully REPLACES the defaults). Yardarm mirrors the CLI's
  `preferences.subagentsEnabled` opt-in via `HostBootConfig.nativeSubagents` and the host
  spreads `[...sdk.builtinSubagents]` when it is set; custom definitions from
  `.mastracode/agents` always win (when any exist, built-ins are not passed).
- The knowledge base (knowledge agent tools + the /knowledge inspector) is opt-in since
  mastracode 0.49 via settings.json `signals.experimentalKnowledge` (default off; "Experimental
  Knowledge" in the CLI's /settings). Yardarm surfaces it in Settings → Preferences →
  Experimental (`setKnowledgeEnabled` in settings-json.ts); no auto-seeding — upstream default
  is deliberately off. When off, `mc.knowledgeInspector` is undefined and
  `knowledgeInspectorUnavailableReason` says why.
- Two "knowledge" systems, two "schedules" systems, workflow definitions vs workflows — keep
  the naming straight. **Knowledge notes** are Yardarm's user-authored notes (`knowledge_notes`
  table, Project Settings → Knowledge, `src/shared/knowledge-notes.ts`, pinned bodies +
  titles-only index with the auto-approved `knowledge_note_lookup` extra tool; notes with
  trigger keywords also inject at send time — `matchTriggeredNotes` applied in `sendMessage`,
  skipped for marker sends); the **agent knowledge base** is the SDK's experimental
  agent-captured memory above. **Scheduled runs** are Yardarm's app-managed recurring runs
  (`schedules` table, `src/main/lib/schedules/scheduler.ts`, /schedules dialog, survive
  restarts) and fire either a prompt or a workflow; the SDK's experimental `schedule_*` tools
  live inside one agent process and die with it. **Workflow definitions** are the SDK-stored
  step sequences (shared with the CLI, managed via the host `workflows*` commands and the
  Project Settings → Workflow definitions tab); **workflows** are Yardarm's app-managed
  run-books over them (`workflows` table, `trpc/routers/workflows.ts`, /workflows dialog) —
  metadata, input forms, transcript markers, scheduling. UI copy and docs must preserve all
  these distinctions.
- Three env-injection surfaces on spawned processes: `buildProviderKeyEnv()` (provider API
  keys), per-project env vars from project settings (`projectEnvRecord` in
  `src/main/lib/db/project-settings.ts`, spread into both the agent-host spawn and pty
  creation — after provider keys, never overriding PATH or YARDARM_BOOT), and the
  `YARDARM_BOOT` payload itself. Project env edits restart the project's active agents.
- Remote messaging integrations (Slack Socket Mode / Discord Gateway bots,
  `src/main/lib/integrations/`): the manager singleton is started fire-and-forget from
  `src/main/index.ts` (`startIntegrations()` after `startScheduler()`, stopper in before-quit) —
  connect failures surface as status, never into startup. Bot tokens are stored write-only in
  app_settings via Electron `safeStorage` (`enc:`+base64 ciphertext, `plain:` fallback;
  `integrations/secrets.ts`) — the renderer only ever sees is-set booleans. Conversation→chat
  bindings live in the `integration_bindings` table (cascade-deleted with their chat); the
  non-secret config (enabled + access mode: user-ID allowlist or opt-in allow-all, default
  allowlist/deny) is one `integrations.config` app_settings JSON blob. Approvals are only resolved by explicit `approve`/`deny` commands —
  plain text answers ask_user suspensions or queues a prompt, never approves.
- `session.model.switch(modelId)` takes a positional string since SDK 1.18 (was an object) and
  is per-thread (persists to thread metadata) — concurrent chats on different models stay
  independent.
- `wrap-ansi` is pinned as a direct devDependency (`^7.0.0`): without it, hoisting puts the
  ESM-only v8 at the root and mastracode's yargs/cliui dependency crashes postinstall with
  `mixin.wrap is not a function`.
- Agent-made commits carry a `Co-Authored-By` trailer by unconditional SDK prompt guidance;
  the default identity is `mastra-platform[bot]` unless `createMastraCode({ coAuthor })` is
  passed (the CLI passes `{ name: 'mastracode' }`; Yardarm passes the app_settings
  `commitCoAuthor` identity set in Settings → Preferences → Commit attribution).
- LSP pack pins live in `src/shared/lsp-packs.ts` and must match the exact devDependencies
  pins (vitest tripwire in `src/shared/lsp-packs.test.ts`); `scripts/build-lsp-packs.mjs`
  builds the per-pack release zips; the 4 pack packages must never be re-added to
  build-agent-runtime.mjs's deps list.
- Renderer-supplied paths and refs are untrusted: filesystem roots must pass `assertKnownRoot`
  (`src/main/lib/known-roots.ts` — project folders and chat worktrees only), relative paths go
  through `resolveInside`, and git revisions through `assertSafeRef`
  (`src/main/lib/git/safe-ref.ts`) so a ref can never be parsed as an option.
- Worktree setup commands (`.yardarm/worktree.json`) are trust-gated: the file lives in the repo,
  so `createChatWithSubchat` runs them only when their hash matches the project's approved
  `trustedSetupHash` (`setup-hash.ts`, `isSetupTrusted`). Saving from Project Settings approves;
  interactive chat creation prompts (`chats.approveSetup`); scheduled, wiki and remote-created
  chats never approve and skip them.
- Writes to config files shared with the CLI must read with `readJsonForUpdate` (a parse error
  rejects the write instead of replacing the file with `{}`) and land through
  `queuedForFile` + `writeJsonAtomic` (`src/main/lib/mastra-config/atomic-json.ts`).
- Electron grants permission requests by default; `installPermissionPolicy`
  (`src/main/windows/window-manager.ts`) allowlists the app window and denies the preview
  partition everything. A new webview partition needs an entry there.
- Reply text shown outside the transcript (remote messages, sidebar snippets, exports) goes
  through `stripAgentMarkers` (`src/shared/agent-markers.ts`).
- `.yardarm/worktree.json` holds three lists — `setup-worktree`, `copy-files`, `teardown-worktree`
  (`src/main/lib/git/worktree-config.ts`) — under ONE approval hash; the hash of commands alone
  is unchanged when the other two are empty, so old approvals stay valid (pinned-vector test).
- Each chat has a deterministic port block derived from its id (`src/shared/chat-port.ts`,
  `YARDARM_PORT` / `YARDARM_PORT_RANGE_END` in its terminals and agent host); no DB column.
- Cross-chat search is an FTS5 table (`message_search`, migration v27) indexed from JS in
  `src/main/lib/db/message-search.ts` — user/assistant text only, markers stripped — with a
  delete trigger and a lazy chunked backfill on first search. User input goes through
  `buildFtsQuery` (`src/shared/message-search.ts`); never pass raw FTS syntax.
- Hidden helper chats: besides the wiki and Ask chats, side questions (`/btw`) use a hidden chat
  linked by `chats.side_of_chat_id` (cascade-deleted); `/compare` groups chats by
  `chats.compare_group_id`. A host booted without a thread id resumes the working directory's
  most recent thread, so every subchat with no thread of its own boots with
  `HostBootConfig.freshThread` (host calls `session.thread.create()`); without it a `/btw`
  helper — same folder as its chat — attached to the main chat's thread, mirrored its run and
  queued behind it. `ownThreadId` repairs helpers bound that way by older versions.
- "Send now" delivers a user message into a RUNNING turn via the host `steer` command
  (`Session.sendMessage` while active). It must stay blocked while an approval or suspension is
  pending — the SDK releases approval gates on that path. Re-verify on runtime bumps.
- Preview capture/element picking (`src/main/windows/preview-capture.ts`) runs a fixed script in
  an isolated world of the verified localhost preview guest only; everything it returns is
  zod-validated and length-capped. Never add a webview preload or grant the partition anything.
- `yardarm://new?project=&prompt=` deep links (`src/shared/deep-link.ts`) only prefill the
  new-chat dialog; a link must never create, send, or change anything by itself.
- Plan approval starts a goal by default: the plan card adds `startGoal: { maxRuns }` to the
  submit_plan approval resume, and `respondSuspension` strips it (`splitPlanGoal`,
  `src/shared/plan-goal.ts`) and sets the plan as the thread's objective BEFORE resuming — the
  SDK must never see that field. `planApprovalStartsGoal` stays at the SDK default (true) so the
  plan-mode prompt asks for goal-ready plans. The same module holds the `ESTIMATED TURNS:`
  guidance (always injected, prefix-reconciled like the confidence guidance) and its parser;
  the estimate only ever raises the prefilled limit, never lowers it. A goal the judge marked
  done is cleared by the next user send (`clearFinishedGoal` in the session manager), and the
  goal strip shows `goalDisplayParts` (title + markdown body), never the raw objective.
  `submit_plan` stays available in build mode, so the agent can re-submit the plan it is
  carrying out; three things prevent that from re-prompting every turn and restarting the goal:
  the host records the approved plan as `session.state.activePlan` (CLI parity — the build
  prompt then says "Approved Plan … implement it"), `PLAN_APPROVED_GUIDANCE` tells the agent not
  to, and the session manager auto-approves a re-submission of the same plan file while its
  goal is active (`maybeAutoApproveResubmittedPlan`) without touching the goal — but ONLY when
  the session is not in plan mode and the plan text is unchanged (`planFingerprint`); a revised
  plan, or any plan requested in plan mode, always reaches the user. A user send in plan mode
  also pauses an active plan goal (`pausePlanGoalWhilePlanning`) so its judge does not grade the
  planning turn against the old plan.
- Stale plan-mode instructions: on plan approval the SDK switches the session to build mode but
  resumes the suspended run with the system prompt it started with, so the model keeps reading
  "# Plan Mode — READ-ONLY" and `Current mode: plan` for the rest of that run — many turns when
  the plan runs as a goal — and a literal-minded model refuses to act. The first
  `inputProcessors` entry (`modePromptProcessor`, `src/main/agent-host/mode-prompt-fix.ts`)
  rewrites the outgoing system prompt whenever the session is not in plan mode: the plan section
  becomes the SDK's own build prompt (`@mastra/code-sdk/agents/prompts/build`, with the
  approved-plan block), the mode line is corrected, and plan-only tool guidance is removed. It
  matches the SDK's prompt text, so re-verify the markers on runtime bumps.
- Image guard: every outgoing prompt passes `guardPromptImages`
  (`src/main/agent-host/image-guard.ts`, the first `inputProcessors` entry) so an image over the
  conservative thresholds (4000 px a side, 2000 px with >20 images, ~3 MB — well under provider
  hard limits) is downscaled instead of failing the whole request. It must handle every prompt
  part shape: plain `data` (bytes / base64 / data URL) AND the newer tagged
  `data: { type: 'data', data }` with a bare `image` media type — missing the tagged form is
  why the first version never fired. Hosts have no image codec, so resizing is a host→main request
  (`resize-image` / `resizeImageResult`, `src/main/lib/agent/image-resize.ts`, nativeImage);
  undecodable images are replaced by a text note. Only the outgoing prompt changes. The
  prompt-level guard only sees the MAIN agent's requests, so a second, network-level guard
  (`src/main/agent-host/image-fetch-guard.ts`, wrapping `globalThis.fetch` at host load) fixes
  oversized inline images in every outgoing JSON body — Observational Memory's observer and
  reflector, the goal judge, subagents, titles — finding images by base64 signature rather than
  provider field names.
- Attachments are also saved to disk: `agent.send` / `agent.sendNow` write every attachment
  (native files plus the text files the renderer inlined, passed as `textFiles`) to
  `<chat cwd>/.yardarm/attachments/<hash>-<name>` (`src/main/lib/agent/attachment-store.ts`,
  excluded via `.git/info/exclude`) and append a note naming the paths to the prompt, while
  pinning `displayText` so the transcript is unchanged. An attachment otherwise lives only in its
  message and is lost to the agent once memory compacts it or work moves to a subagent.
- Tasks auto-continue (`decideAutoContinue`, `src/shared/auto-continue.ts`) stops at once on a
  round with no tool calls and no task change, tolerates up to three working rounds that leave
  the task list unchanged, and stands down entirely while a goal is active (the judge owns
  continuation).
- Native modules (better-sqlite3, node-pty) are `asarUnpack`ed — see `electron-builder.yml`.
- Each chat can run in its own git worktree under Electron userData
  (`worktrees/<projectId>/<chatId>`, branch prefix `yardarm/`); rollback checkpoints are stored
  as `refs/yardarm/checkpoints/*`. Repos without commits get a bootstrap "Initial commit".
- pnpm 10 reads the native build-script allowlist from `pnpm-workspace.yaml`
  (`onlyBuiltDependencies`), not package.json.
- Agent instructions: this file (`AGENTS.md`) is the single source of truth. `CLAUDE.md` and
  `.mastracode/agent-instructions.md` are one-line pointers — keep them that way, because
  mastracode ingests all three and duplicated content would be injected multiple times.

## Commits

- Short imperative subject line, no type prefixes (see `git log` for examples).
- Never add `Co-Authored-By` or "Generated with" trailers.
