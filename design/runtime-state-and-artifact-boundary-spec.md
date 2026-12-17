# Native Pi Runtime-State Inspection Protocol & Artifact Read-Boundary Specification

- **Status**: Pre-reviewed delivery specification (bound to `design/larva-0.9-architecture.md`)
- **Target Release Line**: `pi-larva` `0.9.0`
- **Authority Scope**: Same-process Native Pi runtime-state query/notification contract (`M1`) and overlong output artifact consumption & missing-artifact `read` diagnostic boundary (`M2`), delegated from `design/larva-0.9-architecture.md` §§2.3 and 3.3

---

## 1. Boundary Anchor, Native Execution Substrate, and Hard Non-Goals

### 1.1 Scope & Mission Alignment

Within Larva's dual mission (`PersonaSpec`/`PersonaStore` and isolated `pi` process/context supervision in `design/larva-0.9-architecture.md` §1), same-process Native Pi peer extensions (idle-compaction guards, fleet status bridges, skill routers, and Cito session registrars) require read-only access to Larva's active persona, turn-scoped lease, routing state, and unsettled subagent obligations, while parent models require an explicit, transcript-safe contract for consuming `> 36,000`-code-point `state/artifacts/<uuid>.txt` completions without downstream message-stream rewriting.

This specification defines two minimal, orthogonal mechanisms with **zero** new CLI subcommands, **zero** new model-facing tools, and **zero** runtime npm dependencies:

1. **Same-Process Runtime-State Query & Change Notification (`M1`)**:
   - Synchronous request-reply query event `"larva:get-runtime-state:v1"` registered at extension factory load time and push notification event `"larva:runtime-state-changed:v1"` on `pi.events`;
   - Exact distinct-run `inFlightTotal` accounting across the entire child lifecycle (`spawn` slot reservation $\to$ active execution/pause/cancellation $\to$ `#finalize` output/artifact publication & ownership settlement $\to$ queued terminal `larva-subagent-result` callback $\to$ synchronous `pi.sendMessage` handoff), closing the `#finalize -> #publish` and `/reload` callback-queue gaps without double-counting non-terminal uplinks/alerts or retaining post-delivery `cleanup_unconfirmed` runs;
   - Continuous `/reload` state projection (`readiness: "reloading"`) across outgoing `session_shutdown({ reason: "reload" })` snapshot export and successor factory-load through asynchronous `session_start({ reason: "reload" })` hydration whenever a live Larva responder is attached to `pi.events`.
2. **Artifact Consumption Contract & Nonexistent-Artifact `read` Diagnostic (`M2`)**:
   - Formalizing host `read(path, offset, limit)` and `grep` over terminal `full_output_artifact.path` (while retained on disk under `larva gc` policy, with authorized byte-range fallback for single lines exceeding native `read`'s 50 KiB line cap) across live runs, `/reload`, `/resume`, `/fork`, and `> 25`-epoch `RunOutbox` rotation;
   - Blocking `read` calls in `tool_call` **if and only if** the path (normalized in Pi's `read` coordinate frame) resolves strictly inside `<larvaHome>/state/artifacts/` (canonical or configured) or a legacy `subagent-output-artifacts/` directory and fails filesystem existence with `ENOENT` across Pi's native `read` path fallbacks, returning plain-English guidance conditioned on whether subagents are currently in flight.

### 1.2 Native Execution Substrate & Independent Resource Bounds

- **Execution Substrate & Layer Isolation**: Node.js `>= 22.0.0` ESM bundles (`dist/pi-extension.js`, `dist/cli.mjs`, `dist/mcp-server.mjs`, `dist/child-rpc-preload.mjs`, plus tracked `plugins/codex/dist/*`), zero runtime npm `dependencies`, `src/core/**` pure with zero filesystem/process side effects, and `@earendil-works/pi-tui` imported exclusively by Native Pi UI/extension modules.
- **Independent Projection & Interception Bounds**:
  1. *Default Summary Query & Push Broadcast*: `"larva:get-runtime-state:v1"` (when `includeActiveRuns` is omitted or `false`) and `"larva:runtime-state-changed:v1"` emit a fixed-size summary object (allocating zero per-run detail arrays) in $\mathcal{O}(|\text{active}| + |\text{callbacks}|)$ time over the actual session fleet and callback queue.
  2. *On-Demand `activeRuns` Projection*: When `includeActiveRuns === true`, `activeRuns` returns the complete set of owned non-terminal live runs (`!isTerminal(status) && !cleanup_unconfirmed`) without silent truncation, projecting only fixed scalar fields (`taskId`, `runEpoch`, `personaId`, `status`, `phase`, `startedAtMs`, `updatedAtMs`, `toolCallCount`, optional `model`, optional `thinking`, optional `activeTool` tool name, `liveThinking`)—never task prompts, assistant prose, tool arguments/outputs, or persona `prompt` bodies.
  3. *Artifact `read` Interception*: Non-`"read"` tool calls incur zero path parsing or filesystem I/O beyond existing `authorize(toolName)`. On `"read"`, path classification is pure lexical algebra in `src/core/paths.ts`; filesystem `stat` probes run **only** when the candidate path resolves inside a Larva or legacy subagent artifact directory.

### 1.3 Locked Cross-Surface Invariants & Hard Non-Goals

- **Host Core & Transcript/Payload Non-Mutation**:
  - **Zero `@earendil-works/pi-*` package modifications**: Larva MUST NOT modify, monkey-patch, or bundle-patch `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, or `@earendil-works/pi-tui`.
  - **Zero Cross-Model `thoughtSignature` / `AssistantMessage` Surgery**: `context_with_system` projects only `role: "system"` prompt/tool declarations, and `before_provider_request` remains a read-only fail-closed coherence fence (`design/larva-0.9-architecture.md` §2.2(5)). Larva MUST NOT mutate `AssistantMessage` blocks or provider wire payloads to work around Gemini `thoughtSignature` validation.
- **Cross-Epoch Artifact Readability ($\mathcal{A}_{\text{persisted}}^{(t-1)} \subseteq \mathcal{A}_{\text{read}}^{(t)}$)**:
  - Larva MUST NOT impose in-memory session-ownership ACLs on existing `state/artifacts/*.txt` files. Any artifact file remaining on disk under `larva gc` age/byte retention MUST remain directly accessible via host tools across `/reload`, `/resume`, `/fork`, and `RunOutbox` 25-epoch eviction.
- **No 10th Model Tool & No `larva_subagent_activity` Conflation**:
  - Larva MUST NOT add a model-facing artifact-slicing tool or overload `larva_subagent_activity` (which inspects child `.jsonl` recorded tool calls by `task_id` / `tool_call_id` in UTF-16 code units, distinct from epoch-bound terminal `.txt` completion artifacts).
- **Transitional Bridge & Existing Surface Invariance**:
  - `process[Symbol.for("larva.0.9.native-subagent-supervisor")]` and its reload lifecycle remain intact for transitional consumers.
  - Child launch environment variables (`LARVA_PI_LAUNCHED`, `LARVA_PI_SUBAGENT_DEPTH`), TUI status slots (`"larva"`, `"larva-subagents"`), RPC `"larva-outcome"`, `"larva:resolve-system-prompt:v1"`, and all 9 Native Pi / 7 MCP tool wire schemas remain invariant.

---

## 2. Admitted Finding Ledger (`Bucket 1 [MUST_FIX]`)

| ID | Bucket & Scope | Violated Invariant & Concrete Counterexample | Required Postcondition |
|---|---|---|---|
| `[F-STATE-1]` | `Bucket 1 [MUST_FIX]` `src/core/types.ts`, `src/pi-extension.ts`, `src/runtime/session-context.ts`, `src/runtime/supervisor.ts`, `docs/reference/{INTERFACES,PI_EXTENSION_ASYNC_SUBAGENTS,ARCHITECTURE,PI_AGENT_PERSONA_SWITCH_POLICY}.md` | Peer extensions lack a public runtime-state contract (resorting to `Symbol.for`, env vars, footer emoji scraping, and `<!-- larva-spec -->` regexes); `supervisor.liveCounts()` drops a run to `0` at `#finalize()` before `rpc.output()`, `writeOutputSnapshot()`, `run.cleaned.promise`, and `Fleet.callbacks` deliver `larva-subagent-result`; and `/reload` clears `live` before async snapshot export completes and deletes `handoverKey` in `takeHandover()` before async `session_start` finishes binding, creating idle-compaction and `/reload` blind spots. | Expose load-time-registered `"larva:get-runtime-state:v1"` and push `"larva:runtime-state-changed:v1"` with exact distinct-run `inFlightTotal` accounting (`settling + pendingResultCallbacks`), explicit `lease` vs. `activePersona` separation, committed `effectiveSwitchMode` preservation across consecutive reloads, optional complete `activeRuns`, and continuous `"reloading"` projection wherever a live Larva responder is attached. |
| `[F-ARTIFACT-1]` | `Bucket 1 [MUST_FIX]` `src/core/paths.ts`, `src/surfaces/pi-tools.ts`, `docs/reference/{INTERFACES,PI_EXTENSION_ASYNC_SUBAGENTS,ARCHITECTURE}.md` | Reference docs omit the canonical parent-model consumption contract and native paging limits for `output_state === "artifactized"`, and `read` calls to nonexistent `<larvaHome>/state/artifacts/<uuid>.txt` or legacy `subagent-output-artifacts/<uuid>.txt` fail with generic OS `ENOENT` without distinguishing in-flight runs (yet to publish an artifact) from idle/GC-pruned paths. | Document host `read(path, offset, limit)` / `grep` consumption (plus authorized byte-slice fallback for `> 50 KiB` single lines and disk-retention lifecycle) and block `read` in `tool_call` solely on confirmed `ENOENT` for Larva/legacy artifact targets with `inFlightTotal`-conditioned plain-English guidance. |

---

## 3. Binding Contract (`MUST`) — Shared Mechanisms

Dependency direction is strictly acyclic: `Pi Extension & Tool Surfaces (Section 4) -> Runtime & Store Supervisors -> Core Pure Algebra (src/core/)`.

### 3.1 Mechanism M1 — Gap-Free Runtime-State Projection & Reload Continuity

1. **Canonical Public Payload Types (`src/core/types.ts`)**:
   - `LarvaRuntimeReadiness`: `"initializing" | "ready" | "reloading" | "stopped"`.
   - `RuntimeSubagentSummary`:
     - `taskId: string` (`RunSnapshot.task_id`);
     - `runEpoch: string` (`RunSnapshot.run_epoch`);
     - `personaId: string` (`RunSnapshot.persona_id`);
     - `status: "accepted" | "running" | "awaiting_input" | "cancelling"` (`status === "awaiting_input"` is the sole discriminant for paused child `ask` state);
     - `phase: "starting" | "waiting_for_child" | "stall_suspected" | "awaiting_input" | "cancelling"`;
     - `startedAtMs: number` (finite epoch milliseconds parsed from `started_at`);
     - `updatedAtMs: number` (finite epoch milliseconds parsed from `updated_at`);
     - `toolCallCount: number` (non-negative integer `tool_call_count`);
     - `model?: string` (present when resolved; omitted otherwise);
     - `thinking?: ThinkingLevel` (present when resolved; omitted otherwise);
     - `activeTool?: string` (`active_tool.name` when non-null; omitted otherwise);
     - `liveThinking: boolean` (`Boolean(live_thinking)`).
   - `LarvaRuntimeStateV1`:
     - `schemaVersion: 1`;
     - `readiness: LarvaRuntimeReadiness`;
     - `isLaunchedChild: boolean` (`env.LARVA_PI_LAUNCHED === "1"`);
     - `subagentDepth: number` (finite integer depth: when `isLaunchedChild === true`, integer in `1..100` from `env.LARVA_PI_SUBAGENT_DEPTH`, falling back to `1` on missing/`"0"`/invalid values so `{ isLaunchedChild: true, subagentDepth: 0 }` is unrepresentable; when `isLaunchedChild === false`, integer in `0..100`, falling back to `0`);
     - `activePersona: { id: string; specDigest: string } | null` (**Prompt Opacity**: `prompt` and `tools` MUST NOT appear);
     - `lease: { originPersonaId: string | null } | null` (**Anti-Conflation**: non-null iff a turn-scoped `PersonaLease` is active; `originPersonaId === null` unambiguously represents a temporary borrow originating from `larva:none`, distinct from `lease === null` when persistently active);
     - `switchMode: SwitchMode` (`"manual" | "confirm" | "auto" | "free"`);
     - `modelMapProfile: { name: string; generation: number }`;
     - `routeUncertain: boolean`;
     - `restoreFailed: boolean`;
     - `subagents`:
       - `inFlightTotal: number`;
       - `running: number`;
       - `stalled: number`;
       - `awaitingInput: number`;
       - `cancelling: number`;
       - `settling: number`;
       - `pendingResultCallbacks: number`;
       - `pendingCallbacks: number`;
       - `unconfirmedCleanup: number`;
       - `activeRuns?: ReadonlyArray<RuntimeSubagentSummary>` (present **if and only if** requested with `includeActiveRuns === true`; omitted otherwise).

2. **Total Lifecycle State Table (`readiness` & Reload Continuity)**:
   - **`"ready"`**: published **only after** `session_start` completes session hydration, assigns the live session context, and completes `supervisor.rebind(binding)` (remaining `"ready"` across normal session activity, `session_tree` reconciliation, and degraded route/config/restore warning latches, which are surfaced via `routeUncertain`, `restoreFailed`, and effective `switchMode`).
   - **`"reloading"`**: projected throughout the reload transition whenever a live Larva responder is attached to `pi.events`:
     1. from the entry of `session_shutdown({ reason: "reload" })` (capturing a read-only pre-image of the outgoing session and supervisor **before** clearing the live session reference, so queries during async reload-snapshot export still observe `"reloading"` with live counts);
     2. while an unexpired reload handover record (`HANDOVER_TIMEOUT_MS = 30_000`) is stashed in-process and a newly loaded `larvaExtension(pi)` factory has subscribed at load time prior to `session_start`; and
     3. after `session_start({ reason: "reload" })` claims that handover record while asynchronous persona/config/profile hydration and `supervisor.rebind(binding)` are still in flight.
     The reload snapshot MUST carry the outgoing session's committed **effective** `switchMode` (preserving any `manual` fence imposed by a prior invalid config reload across consecutive reloads) alongside `activePersona`, `lease`, `modelMapProfile`, `routeUncertain`, `restoreFailed`, and live `supervisor` counts scoped to the reloading session key. If the handover record expires unclaimed (`HANDOVER_TIMEOUT_MS`) or `session_start` aborts/replaces the session without adopting it, the transitional reload pre-image clears immediately.
   - **`"initializing"`**: prior to the first `session_start` binding completion (or after an unclaimed reload handover expires, or during a non-reload `session_start` after prior session teardown) when no reload pre-image is active. Projects static `isLaunchedChild`/`subagentDepth`, `activePersona: null`, `lease: null`, default `switchMode` (`"manual"` when `isLaunchedChild`, else `"confirm"`), `{ name: env.LARVA_PI_MODEL_MAP_PROFILE ?? "default", generation: 0 }`, `routeUncertain: false`, `restoreFailed: false`, and zeroed `subagents` counters (`activeRuns: []` when `includeActiveRuns === true`).
   - **`"stopped"`**: emitted as the final `"larva:runtime-state-changed:v1"` push notification on non-reload `session_shutdown` (`quit` / extension disposal) or failed `session_start` teardown when no reload handover is active, with zeroed session and subagent fields.

3. **Exact Distinct-Run Subagent Conservation (`inFlightTotal`) & Session-Key Isolation**:
   - `inFlightTotal` counts **distinct owned child runs** (`run.parent === sessionKey` and `run.sessionEpoch === fleet.sessionEpoch`) that still hold an unsettled execution, output-publication, or terminal-result callback obligation—with **zero gaps** and **zero double-counting**:
     1. *Active execution partition* (mutually exclusive over `Fleet.active` runs matching `sessionKey` where `!isTerminal(s.status) && !s.cleanup_unconfirmed`):
        - `stalled`: `s.status === "running" && s.phase === "stall_suspected"`;
        - `running`: `(s.status === "running" && s.phase !== "stall_suspected") || s.status === "accepted"` (covering synchronous slot reservation at `spawn` admission through active child execution);
        - `awaitingInput`: `s.status === "awaiting_input"`;
        - `cancelling`: `s.status === "cancelling"`.
     2. *Terminal output & pre-callback settlement (`settling`)*:
        - Tracked directly on the supervisor's live session fleet state (so `adoptReloadSource()` preserves exact `settling` across `/reload` without reconstructing from the 25-entry `RunOutbox`; if adopting a legacy supervisor object lacking `settling` inspection, `settling` defaults to `0`).
        - Increments synchronously in `#finalize(run, ...)` when an accepted run bound to `(sessionKey, fleet.sessionEpoch)` transitions to a terminal `status` (leaving partition 1), and remains counted across `await rpc.output()`, `writeOutputSnapshot()`, and `await run.cleaned.promise` even after `settleOwnership()` deletes `run` from `Fleet.active` or marks `cleanup_unconfirmed = true`.
        - Decrements in the **exact synchronous turn** that `#publish()` either enqueues the run's terminal `larva-subagent-result` callback into `Fleet.callbacks` or drops terminal delivery because the session is closing/replaced (`fleet.closing || run.parent === undefined || run.sessionEpoch !== fleet.sessionEpoch`), and clears on session replacement in `rebind` or `shutdown`. Post-reservation pre-acceptance startup failures never emit a terminal callback and MUST leave `inFlightTotal === 0` once rejected/cleaned.
     3. *Queued callbacks (`pendingResultCallbacks` vs. `pendingCallbacks`)*:
        - `pendingResultCallbacks`: count of queued **terminal** `larva-subagent-result` entries in `Fleet.callbacks` whose `key === sessionKey`. Because a run enters `pendingResultCallbacks` only upon exiting `settling` (after leaving `Fleet.active`), each run contributes at most `1` across partitions (1), (2), and `pendingResultCallbacks`.
        - `pendingCallbacks`: total count of all queued entries in `Fleet.callbacks` whose `key === sessionKey` (terminal results, actionable `notify` notices and `ask` questions, and `report` or stall telemetry). Non-terminal uplinks/alerts do not inflate `inFlightTotal` because an active/paused run already contributes `1` in partition (1), and if that run later settles during reload it contributes `1` in `settling` or `pendingResultCallbacks`.
        - Reports and alerts leave the queue at handoff. Native Pi keeps an actionable uplink pending until it has a delivery receipt, its question is resolved, or its session is retired. A delivery receipt confirms normal settlement with the exact selected-branch body visible at Larva's `before_provider_request` hook position, not a final HTTP/provider acknowledgment. Downstream `before_provider_request` handlers that run after Larva and modify, omit, or restore matching message bodies can cause missed or repeated deliveries. Filters that Larva must observe MUST run before Larva's handler. A filtered attempt can reuse the recorded entry on a later turn or same-session reload; it does not spin, add a subtree obligation, or keep `inFlightTotal` positive. Busy middle hops stage uplinks at turn boundaries and defer them across an unanswered outbound `ask`. Only launched children need barrier wake bookkeeping. Native terminal results with branch tracking retain their obligation until `settleCallbacks()` confirms consumption of the result callback or an equivalent wait result on the selected branch.
     4. *Unconfirmed post-terminal cleanup (`unconfirmedCleanup`)*:
        - Count of retained runs in `Fleet.active` owned by the current session epoch with `s.cleanup_unconfirmed === true`.
        - **Excluded from `inFlightTotal`**: once a run has exited `settling` and `pendingResultCallbacks`, background `reconcile` retries for `cleanup_unconfirmed` MUST NOT hold `inFlightTotal > 0`.
     5. *Exact Conservation Formula*:
        - `inFlightTotal = running + stalled + awaitingInput + cancelling + settling + pendingResultCallbacks`.
     6. *`activeRuns` Ordering & Membership* (when `includeActiveRuns === true`):
        - Cloned `RuntimeSubagentSummary` projections for all runs in partition (1) (`!isTerminal(s.status) && !s.cleanup_unconfirmed`, matching `sessionKey`), ordered most-recently-active first (`Fleet.activity` descending, matching `supervisor.status({ scope: "active" })`).

### 3.2 Mechanism M2 — Pure Artifact Path Algebra & Missing-Artifact `read` Guard

1. **Pure Artifact Path Classification (`src/core/paths.ts`)**:
   - Given a raw `read` `path` string, `cwd`, user home (`env.HOME || homedir()`), canonical `larvaHome` (`state.home`), and optional configured `larvaHome` (`resolveLarvaHome(env)` when valid):
     - Return non-match (`null` / `false`) for empty strings or strings containing NUL bytes.
     - Normalize in Pi `1.8` `read`'s exact coordinate frame (`resolveToCwd`): replace Unicode space characters (`[\u00A0\u2000-\u200A\u202F\u205F\u3000]`) with ASCII `" "`, strip at most one leading `@` prefix, expand `~` or `~/` (and `~\` on Windows) against user home, convert `file://` URLs via `fileURLToPath` (returning non-match on malformed `file://` URLs so native `read` handles errors), and resolve relative paths against normalized `cwd`.
     - Classify the resolved path as a **Larva Artifact Target** iff:
       1. `isLexicallyContained(getLarvaHomePaths(canonicalLarvaHome).artifacts, resolved)` is `true`, OR
       2. `configuredLarvaHome` is valid and `isLexicallyContained(getLarvaHomePaths(configuredLarvaHome).artifacts, resolved)` is `true` (covering symlinked `LARVA_HOME` roots before `state/artifacts/` exists on disk), OR
       3. `resolved` contains a `subagent-output-artifacts` parent directory segment with at least one descendant path segment (legacy `0.8.x` hallucinated artifact path).
     - The `artifacts` directory path itself (`.../state/artifacts`) is excluded by strict lexical containment.
     - Purely derive Pi `resolveReadPathAsync`'s distinct fallback string candidates (when different from `resolved`): macOS `AM`/`PM` narrow no-break space (`\u202F`), Unicode `NFD`, curly apostrophe (`'` $\to$ `\u2019`), and `NFD` + curly apostrophe.

2. **Authorization Precedence & Native-Compatible `ENOENT`-Only Interception (`src/surfaces/pi-tools.ts`)**:
   - On every `tool_call` event:
     1. Run `bindings.authorize(event.toolName)` **first** so `LARVA_ROUTE_UNCERTAIN`, `LARVA_TOOL_DENIED`, `LARVA_NO_ACTIVE_PERSONA`, and `LARVA_SPAWN_NOT_ALLOWED` always take precedence.
     2. If `event.toolName !== "read"` or `typeof event.input?.path !== "string"`, return `undefined` immediately.
     3. Evaluate §3.2(1). If the path is not a Larva Artifact Target, return `undefined`.
     4. Probe `stat(resolved)`:
        - **Never block a host-readable target**: if `stat(resolved)` succeeds, OR fails with any error code **other than** `"ENOENT"` (e.g., `"EISDIR"`, `"ENOTDIR"`, `"EACCES"`), OR fails with `"ENOENT"` while any distinct native fallback variant from §3.2(1) exists on disk, return `undefined` so Pi's native `read` executes untouched.
        - **Confirmed `ENOENT` on all native candidates**: return `{ block: true, reason }` in plain English (no raw JSON wrapper):
          - Always state clearly that the subagent output artifact path does not exist on disk (`ENOENT`).
          - When the current session has unsettled subagents (`inFlightTotal > 0`), instruct the caller not to guess or poll artifact paths because `full_output_artifact.path` is written only at terminal settlement (`> 36,000` code points) and delivered via `larva-subagent-result` (use `larva_subagent_status` or `larva_subagent_activity` for live progress, or yield for the push callback).
          - When no subagents are in flight (`inFlightTotal === 0`), state that no subagents are active in this session, so the path was either never produced or has already been pruned by `larva gc` retention (`7 days` / `256 MiB`), and instruct the caller to rely on the recorded `larva-subagent-result` preview/transcript rather than retrying the missing path.

---

## 4. Binding Contract (`MUST`) — Orthogonal Surface & Documentation Contracts

### 4.1 Surface S1 — Native Pi `pi.events` Protocol (`src/pi-extension.ts`)

1. **Query Responder Lifecycle & Host Invalidation Semantics (`"larva:get-runtime-state:v1"`)**:
   - Subscribed synchronously when `larvaExtension(pi)` initializes, and re-subscribed at `session_start` entry if a prior non-reload `session_shutdown` unsubscribed it.
   - Calibrated to Pi `1.8` `ResourceLoader` / `ExtensionRuntime.invalidate()`:
     - On `session_shutdown({ reason: "reload" })`, Larva captures the `"reloading"` pre-image **before** clearing the live session reference, emits `"larva:runtime-state-changed:v1"` with `readiness: "reloading"`, and keeps its responder active until the host runtime invalidates old-bundle subscriptions (or until the successor claims/expires the reload handover on a shared-bus test harness, ensuring zero duplicate replies). As soon as the reloaded bundle's `larvaExtension(pi)` factory executes, its load-time responder immediately serves `readiness: "reloading"` from the stashed handover record through `session_start` binding completion.
     - During host runtime invalidation when zero Larva responder is attached to `pi.events` (the internal host reload load gap, after non-reload `session_shutdown` unsubscribes, or when Larva is not loaded), `"larva:get-runtime-state:v1"` invokes no responder (`reply` is not called; callers treat no-reply as responder unavailable).
     - On non-reload `session_shutdown` (`reason !== "reload"`), Larva emits `"larva:runtime-state-changed:v1"` with `readiness: "stopped"` **before** unsubscribing its query listener.
   - Request validation & fault isolation: ignore malformed requests where `request` is not a non-null object or `typeof request.reply !== "function"`; coerce non-boolean `includeActiveRuns` to `false`; invoke `request.reply(snapshot)` at most once with a fresh defensive clone inside `try/catch` so consumer throws or mutations cannot affect Larva or the host turn.

2. **Change Notification Channel (`"larva:runtime-state-changed:v1"`)**:
   - Emits `pi.events.emit("larva:runtime-state-changed:v1", snapshot)` (always summary-only with `activeRuns` omitted, wrapped in `try/catch`, suppressing consecutive identical summary projections) on:
     1. `session_start` binding completion (`"ready"`) and `session_start` error teardown (`"stopped"` or `"initializing"`);
     2. `session_tree` branch reconciliation;
     3. `SessionContext` state changes (`startup`, `reload`, `reload-config`, `reload-persona`, `reload-profile`, `larva-persona`, `persona-switch`, `persona-restore`, `larva-mode`, `larva-model-map` switch/route_uncertain, `route_uncertain`, `route_reconciled`, `restore_failed`);
     4. `SubagentSupervisor` state transitions (including `spawn`, telemetry updates, `awaiting_input` pause/resume, `#finalize` `settling` entry, `#publish` `pendingResultCallbacks`/`pendingCallbacks` enqueue, `#deliver` callback handoff, `cancel`, and `cleanup_unconfirmed` reconciliation);
     5. `session_shutdown` (`"reloading"` when `reason === "reload"`, `"stopped"` otherwise).

### 4.2 Surface S2 — Complete Reference Documentation Inventory (`docs/reference/`)

1. **`docs/reference/INTERFACES.md`**:
   - Authoritative user/peer reference for `"larva:get-runtime-state:v1"` (`{ includeActiveRuns?: boolean, reply } -> LarvaRuntimeStateV1`, responder availability / no-reply rule, `"reloading"` continuity, `inFlightTotal` distinct-run formula vs. `pendingCallbacks` and `unconfirmedCleanup`, and `lease` representation) and `"larva:runtime-state-changed:v1"` alongside `"larva:resolve-system-prompt:v1"`.
   - Document `full_output_artifact` (`{ path, bytes, sha256, lines }`) consumption via host `read(path, offset, limit)` / `grep` while retained on disk under `larva gc`, native `read` 50 KiB single-line limits (using authorized read-only byte-range inspection when a single line exceeds 50 KiB), cross-session `/resume` & `/fork` access without in-memory ACLs, and the `ENOENT`-only missing-artifact `read` guard.
2. **`docs/reference/PI_EXTENSION_ASYNC_SUBAGENTS.md`**:
   - Cross-link the runtime-state event contract in `INTERFACES.md`, distinguishing the 5-counter TUI status badge from `inFlightTotal` (`settling + pendingResultCallbacks` through host `sendMessage` handoff), and document model-facing `full_output_artifact.path` consumption vs. the human `/larva-subagent` **Output** tab.
3. **`docs/reference/ARCHITECTURE.md`**:
   - Add runtime-state projection ownership under `Store and runtime ownership` and note the disk-retained (`larva gc`) vs. 25-epoch in-memory (`RunOutbox`) boundary for `state/artifacts/`.
4. **`docs/reference/PI_AGENT_PERSONA_SWITCH_POLICY.md`**:
   - Document the invalid-reload `manual` mode fence under `Startup precedence` (preserved across consecutive reloads until a valid reload) and cross-link `lease` projection in `INTERFACES.md` under `Turn-scoped leases`.

### 4.3 Binding Acceptance Oracles (`MUST`)

1. **M1 Runtime-State & Lifecycle Oracles**:
   - *Baseline, Lease & Projected Key-Set Oracle*: Before `session_start`, verify `"larva:get-runtime-state:v1"` returns `readiness === "initializing"` and `inFlightTotal === 0`; after `session_start`, verify `readiness === "ready"`, `activePersona: { id, specDigest }` (no `prompt`/`tools`), `lease: { originPersonaId }` on borrow from a named persona, `lease: { originPersonaId: null }` on borrow from `larva:none`, and `lease: null` after restore; verify `isLaunchedChild: true` with `LARVA_PI_SUBAGENT_DEPTH="0"` normalizes `subagentDepth` to `1`; verify `includeActiveRuns: true` projects the exact `RuntimeSubagentSummary` key set (including `liveThinking`, optional `model`/`thinking`/`activeTool` presence and omission, and absence of `hasPendingInput`), while push `"larva:runtime-state-changed:v1"` payloads omit `activeRuns`.
   - *Distinct-Run Conservation Oracle (`#finalize -> #publish -> #deliver` + Reload Uplink Non-Double-Count)*:
     1. Pause a completing child inside output/artifact publication after `settleOwnership()` removes it from `Fleet.active`; verify `running === 0`, `settling === 1`, and `inFlightTotal === 1`. Complete publication while `fleet.reloading === true`; verify `settling === 0`, `pendingResultCallbacks === 1`, `pendingCallbacks === 1`, and `inFlightTotal === 1`. Complete `rebind` callback handoff and verify `pendingResultCallbacks === 0`, `pendingCallbacks === 0`, and `inFlightTotal === 0` (and emit `"larva:runtime-state-changed:v1"` on drain).
     2. Pause a child via `larva_parent({ mode: "ask" })` (and/or `report`) while `fleet.reloading === true`; verify `awaitingInput === 1`, `pendingCallbacks >= 1`, `pendingResultCallbacks === 0`, and `inFlightTotal === 1` (zero double-counting).
     3. Verify post-reservation pre-acceptance startup failure leaves `inFlightTotal === 0`, and post-delivery `cleanup_unconfirmed === true` yields `unconfirmedCleanup === 1`, `inFlightTotal === 0`, and exclusion from `activeRuns`.
   - *`/reload` Drain, Hydration, Consecutive Invalid-Config & Shutdown Oracles*:
     1. Trigger `session_shutdown({ reason: "reload" })` with an active borrow lease and an in-flight child; verify `"larva:get-runtime-state:v1"` returns `readiness === "reloading"` with preserved `activePersona`, `lease`, and `inFlightTotal === 1` during async reload-snapshot export, after successor factory load prior to `session_start`, and mid-`session_start` after `takeHandover()` before `rebind`, transitioning to `"ready"` only after binding completes (with zero duplicate replies on shared-bus harnesses).
     2. Reload once with invalid `config.json` while session override is `"auto"` (forcing effective `"manual"`), then reload a second time while `config.json` remains invalid; verify `switchMode === "manual"` throughout `"reloading"` and after completion.
     3. Trigger non-reload `session_shutdown` (`quit`); verify a final `"larva:runtime-state-changed:v1"` notification with `readiness === "stopped"` fires before the query listener unsubscribes, after which queries receive no reply until a subsequent `session_start` re-subscribes.
2. **M2 Artifact Boundary Oracles**:
   - *Missing-Artifact Block (`inFlightTotal === 0` vs. `> 0`), `file://`, & Policy Precedence*: Verify `tool_call` for `"read"` (direct and nested `parentToolCallId`) on missing `<larvaHome>/state/artifacts/<uuid>.txt` (canonical path, symlinked `LARVA_HOME` path, `@`-prefixed path, and `file://` URL) and `.../subagent-output-artifacts/<uuid>.txt` returns `{ block: true, reason }` with callback-wait prose when `inFlightTotal > 0` and idle/GC-retention prose when `inFlightTotal === 0`, while policy-denied `"read"` still rejects first with `LARVA_TOOL_DENIED`.
   - *Existing File, Native Fallback & Non-`ENOENT` Pass-Through*: Verify `tool_call` returns `undefined` for (a) an existing artifact after `RunOutbox` eviction and across `/resume`, (b) a legacy `subagent-output-artifacts/child's.txt` spelling when `child’s.txt` (`\u2019`) exists on disk, (c) the `state/artifacts` directory itself or non-`ENOENT` errors, and (d) ordinary missing workspace files outside artifact directories.
3. **Suite & Bundle Cleanliness Gate**:
   - `npm run typecheck`, `npm run build`, `git diff --exit-code plugins/codex/`, and full `npm test` pass with zero skipped tests under hermetic `LARVA_HOME` and `PI_CODING_AGENT_DIR` sandboxes.

---

## 5. Implementation Notes & Hazard Map (`ADVISORY`)

1. **Test Placement**: Extend existing authoritative suites (`tests/unit/paths-and-config.test.ts`, `tests/unit/supervisor.test.ts`, and `tests/integration/pi-extension-surface.test.ts`) rather than creating patch-named test files.
2. **Observer Notification on Callback Drain**: Ensure `SubagentSupervisor.#deliver()` triggers observer notification whenever it drains queued callbacks so `"larva:runtime-state-changed:v1"` reflects the `pendingResultCallbacks -> 0` (`inFlightTotal -> 0`) transition immediately.
3. **Shared-Bus Test Harnesses vs. Host `ExtensionRuntime.invalidate()`**: In production Pi `1.8`, `oldRunner.invalidate()` unsubscribes old-bundle `pi.events` listeners before loading new extension factories onto the shared `ResourceLoader.eventBus`, whereas integration tests may load two extension instances onto one un-invalidated mock `pi.events` bus. Tracking the active reload responder on the in-process reload handover record (detaching any still-attached predecessor listener as soon as a successor factory registers or `HANDOVER_TIMEOUT_MS` expires) keeps both production Pi and shared-bus test harnesses deterministic.
