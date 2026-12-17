# Subagent Actionable Callback vs. Observational Telemetry & Proportional Stall Watchdog Specification

- **Status**: Settled delivery specification (bound to `design/larva-0.9-architecture.md`)
- **Target Release**: `pi-larva` `0.9.1`
- **Authority Scope**: Native Pi parent notification split (`M1`: actionable model callbacks vs. non-blocking TUI/transcript telemetry) and proportional silence-watchdog & bounded active-tool horizon contract (`M2`), delegated from `design/larva-0.9-architecture.md` §§2.1(3), 2.3(3), 3.3, and 3.5(1)

---

## 1. Boundary Anchor, Production Evidence, and Hard Non-Goals

### 1.1 Production Root Causes & Mission Alignment

Within Larva's dual mission (`PersonaSpec`/`PersonaStore` and isolated `pi` process/context supervision in `design/larva-0.9-architecture.md` §1), 48-hour multi-wave orchestration telemetry (`1,891` parent turns, `126` child sessions on `pi-larva@0.9.0`) exposed two coupled semantic conflations (`Law II` Anti-Conflation):

1. **Conflating Non-Blocking Progress Telemetry (`mode: "report"`) with Blocking Child Suspension (`mode: "ask"`) and Terminal Results**:
   - Routing `larva-subagent-uplink` (`mode: "report"`) through `pi.sendMessage(..., { deliverAs: "steer", triggerTurn: true })` and `childSettlementBarrier` wake triggers forced `121` non-blocking progress reports to interrupt active parent turns or wake an idle `~200K`-token parent session (`> 6.4%` of all parent LLM turns) while permanently appending `121` `custom_message` entries into parent LLM context (`22` compactions).
2. **Conflating Default Stall Alert Thresholds, Active Bounded Foreground Tool Horizons, and Parent LLM Context Injection**:
   - Hardcoding `config.subagent.stall_alert_ms` to `600_000` (`10 min`) when omitted from `config.json` pinned `resolveWatchdogTimeouts` at `10 min` even when callers explicitly passed `no_progress_timeout_ms: 3_600_000..5_400_000` (`60–90 min`) and child runs executed foreground `bash(timeout=...)` test/coverage suites (`22–38 min`) with redirected log output—generating `39` false `larva-subagent-alert` steers permanently persisted as `custom_message` entries in parent LLM context.

### 1.2 Native Execution Substrate & Hard Non-Goals

- **Execution Substrate**: Node.js `>= 22.0.0` ESM bundles (`dist/pi-extension.js`, `dist/cli.mjs`, `dist/mcp-server.mjs`, `dist/child-rpc-preload.mjs`, plus tracked `plugins/codex/dist/*`), zero runtime npm `dependencies`, `src/core/**` pure with zero I/O, and `@earendil-works/pi-tui` imported exclusively by Native Pi UI/extension modules.
- **Locked Invariants & Hard Non-Goals**:
  - **Zero New Public Tools, CLI Commands, or Config Keys**: All 9 Native Pi / 7 MCP tool input schemas and `config.json` allowed keys remain unchanged.
  - **Zero OS Process-Tree CPU Polling Sub-Engines**: Never spawn periodic `/bin/ps` subprocesses to infer child progress or extend the hard `no_progress_timeout_ms` cancellation ceiling (preventing both macOS XNU reaped-child `ru_utime` blind spots and `while(true)` busy-spin escapes).
  - **Cross-Epoch Transcript Replay Continuity ($\mathcal{A}_{\text{persisted}}^{(t-1)} \subseteq \mathcal{A}_{\text{load}}^{(t)}$)**: Historical `0.9.0` `.jsonl` transcripts containing `custom_message` entries for `larva-subagent-uplink` (`mode: "report"`) and `larva-subagent-alert` MUST continue rendering via `pi.registerMessageRenderer` on `/resume` and `/fork`.

---

## 2. Admitted Finding Ledger (`Bucket 1 [MUST_FIX]` & `Bucket 2 [SIMPLIFY_SURFACE]`)

| ID | Bucket & Scope | Violated Invariant & Concrete Counterexample | Required Postcondition |
|---|---|---|---|
| `[F-UPLINK-1]` | `Bucket 1 [MUST_FIX]` `src/pi-extension.ts`, `src/runtime/settlement-barrier.ts`, `src/runtime/supervisor.ts`, `src/runtime/child-rpc-client.ts` | `larva-subagent-uplink` (`mode: "report"`) and `larva-subagent-alert` share `pi.sendMessage({ deliverAs: "steer" })` and `childSettlementBarrier` `nonterminalWake` with blocking `mode: "ask"` and terminal `larva-subagent-result`, waking idle root/middle-hop models, steering active turns on `report`, and permanently polluting parent LLM context with non-actionable telemetry. | Partition parent notifications into **Actionable Callbacks** (`larva-subagent-result` and `larva-subagent-uplink` with `mode === "ask"` $\to$ `pi.sendMessage` with `deliverAs: "steer", triggerTurn: true` + `childSettlementBarrier` wake, deleting dead `alert`/`report` branches from `formatSubagentMessage` via $\Pi_{\downarrow}$) vs. **Observational Telemetry** (`larva-subagent-uplink` with `mode === "report"` and `larva-subagent-alert` $\to$ `pi.appendEntry` `custom` entry, zero `pi.sendMessage`, zero LLM context tokens, zero turn wake, while `larva_child_uplink` still counts as child progress). |
| `[F-UI-ENTRY-1]` | `Bucket 1 [MUST_FIX]` `src/ui/pi-message-views.ts` | Moving `report` uplinks and `stall_suspected` alerts from `pi.sendMessage` (`custom_message`) to `pi.appendEntry` (`custom`) produces invisible transcript entries unless paired with `pi.registerEntryRenderer`, while Pi's `CustomEntryComponent` omits `outputPad` from renderer options (using user/default `outputPad` on host). | Register `pi.registerEntryRenderer` (guarded by capability presence) for `larva-subagent-uplink` and `larva-subagent-alert` sharing one `L0 / L1` card projection over `entry.data` (resolving unspecified entry `outputPad` via `pi.getSettings()?.outputPad ?? 1` clamped to viewport width), while retaining `pi.registerMessageRenderer` for `result`, `ask`, and `0.9.0` transcript replay compatibility. |
| `[F-WATCHDOG-1]` | `Bucket 1 [MUST_FIX]` `src/core/types.ts`, `src/core/config.ts` | `parseLarvaConfig` injects `stall_alert_ms: 600_000` (`10 min`) even when `subagent.stall_alert_ms` is absent from `config.json`, causing `resolveWatchdogTimeouts` (`Math.min(config.stall_alert_ms, Math.floor(timeout / 2))`) to ignore large `no_progress_timeout_ms` windows (`3_600_000..5_400_000` $\to$ still `600_000`). | Represent omitted `config.json` `subagent.stall_alert_ms` as `undefined` (`stall_alert_ms?: number`); when both `input.stall_alert_ms` and `config.stall_alert_ms` are `undefined`, resolve `stall_alert_ms = Math.floor(no_progress_timeout_ms / 2)` (`30 min` at default `60 min` timeout, `45 min` at `90 min` timeout, `60s` at `120s` minimum); when `config.stall_alert_ms` is explicitly set in `config.json`, preserve `Math.min(config.stall_alert_ms, Math.floor(no_progress_timeout_ms / 2))`. |
| `[F-WATCHDOG-2]` | `Bucket 1 [MUST_FIX]` `src/runtime/supervisor.ts`, `src/child-rpc-preload.ts` | When a child executes a foreground tool declaring an explicit bounded timeout (`bash` with `args.timeout` seconds or `larva_subagent_wait` with `args.timeout_ms` milliseconds) whose output is redirected (`> suite.log 2>&1`), inherited `stall_alert_ms` (`30 min` under `60 min` `no_progress_timeout_ms`) still fires a false `stall_suspected` alert during a healthy `38 min` `bash(timeout: 2400)` run, and oversized `tool_execution_start` projection drops numeric `timeout` arguments. | Preserve finite numeric `args.timeout` / `args.timeout_ms` in preload `tool_execution_start` summaries; when `input.stall_alert_ms` is omitted and `stall_alert_ms > 0`, defer `run.stall` across active tool calls carrying a finite positive timeout (`bash.timeout * 1000` or `larva_subagent_wait.timeout_ms`) to `max(stall_alert_ms, remainingToolBudgetMs + 15_000)` **strictly whenever** that deferred delay remains `< no_progress_timeout_ms`, never extending the hard `no_progress_timeout_ms` cancellation deadline. |
| `[F-DOC-REL-1]` | `Bucket 2 [SIMPLIFY_SURFACE]` `design/{larva-0.9-architecture,pi-1.8-and-tui-hierarchy-spec,runtime-state-and-artifact-boundary-spec}.md`, `docs/reference/{PI_EXTENSION_ASYNC_SUBAGENTS,INTERFACES}.md`, `docs/guides/USAGE.md`, `README.md`, `plugins/codex/README.md`, `package.json`, `package-lock.json`, `plugins/codex/`, `tests/unit/codex-ui-and-plugin.test.ts` | Architecture/reference docs still state `report` uplinks and `alert` entries are `steer` messages and `subagent.stall_alert_ms` defaults to `600,000 ms`, `README.md` / `plugins/codex/README.md` / `package.json` / `package-lock.json` sit at `0.9.0`, and `codex-ui-and-plugin.test.ts` hardcodes `"0.9.0"`. | Synchronize canonical design, README, and reference/usage docs, bump `pi-larva` (`package.json` + `package-lock.json`) to `0.9.1`, assert Codex plugin version parity dynamically against `package.json`, rebuild `dist/*` and `plugins/codex/*` with zero drift, verify full test suite, and publish `v0.9.1`. |

---

## 3. Binding Contract (`MUST`) — Shared Mechanisms

Dependency direction remains strictly acyclic: `Surfaces & TUI Views (Section 4) -> Runtime Supervisor & Barrier (Section 3) -> Core Pure Algebra (src/core/)`.

### 3.1 Mechanism M1 — Disjoint Actionable Callback vs. Observational Telemetry Protocol

1. **Exhaustive Event Partition**:
   - **Actionable Callbacks** (require parent LLM decision or integration):
     1. `customType === "larva-subagent-result"` (terminal child outcome: `success | failed | cancelled`);
     2. `customType === "larva-subagent-uplink"` with `details.mode === "ask"` (confirmed warm suspension with `pending_input` and `status` and `phase` set to `"awaiting_input"`);
     3. `customType === "larva-subagent-uplink"` with `details.mode === "notify"` (actionable notice without suspending the sender, requesting input, or unblocking a wait).
   - **Observational Telemetry** (child remains `status: "running"`; zero parent LLM action required):
     1. `customType === "larva-subagent-uplink"` with `details.mode === "report"` (mid-run progress report);
     2. `customType === "larva-subagent-alert"` (soft silence episode indicator `phase: "stall_suspected"`).

2. **Multi-Hop `childSettlementBarrier` & Progress Heartbeat Contract**:
   - Only `larva-subagent-result` registers a subtree completion reservation in `childSettlementBarrier`.
   - When a callback is delivered to a parent that is itself a launched child (`LARVA_PI_LAUNCHED === "1"`):
     - `larva-subagent-result` marks its reservation `"queued"` and triggers `wake()` if the middle-hop child is parked idle at `agent_settled`.
     - `larva-subagent-uplink` with `mode === "ask"` or `"notify"` can wake a middle hop parked idle at `agent_settled`. Neither mode adds a subtree completion reservation. If the parent is itself suspended on an unanswered `ask`, defer actionable uplinks until that parent resumes.
     - `larva-subagent-uplink` with `mode === "report"` and `larva-subagent-alert` **MUST NOT** invoke barrier wake paths (`nonterminalWake` / `wake()` / `triggerTurn()`), and `childSettlementBarrier`'s transcript consumption scan (`custom_message` entries) remains restricted to actionable `custom_message` deliveries.
   - Receiving a valid `larva_child_uplink` (`mode === "report"` or `"notify"`) frame from a running child counts as recognized child RPC progress (`progress()`), resetting the child's silence timers, recording the bounded interaction independently of parent append outcome, and relaying `larva_descendant_progress` up multi-hop chains without double-counting the parent's own `entry_appended`.

3. **Reload Queue, Rolling `0.9.0 -> 0.9.1` Handover & Runtime-State Conservation**:
   - `SubagentSupervisor` retains one ordered reload-safe `Fleet.callbacks` queue across `beginReload()` $\to$ `adoptReloadSource()` $\to$ `rebind()` for both Actionable Callbacks (`result`, `ask`, `notify`) and `report` uplinks emitted during reload. Notice delivery stays scoped to the original parent session across a successful same-session handover; it does not carry over to a replacement session. Eligible bursts can share one continuation without collapsing the distinct notice entries. `larva-subagent-alert` continues emitting only when the bound parent session is live and not reloading (`!fleet.reloading`), at most once per silence episode.
   - On a live `0.9.0 -> 0.9.1` same-session `/reload`, already-running children adopted from `0.9.0` retain their armed `0.9.0` run closure and watchdog timers while the newly bound `0.9.1` Native Pi `NativeBinding` immediately routes incoming `report` uplinks and `larva-subagent-alert` callbacks to `pi.appendEntry` (zero parent wake or LLM context injection); newly spawned `0.9.1` runs apply full `0.9.1` barrier and watchdog rules.
   - `LarvaRuntimeStateV1.subagents.inFlightTotal` conservation (`running + stalled + awaitingInput + cancelling + settling + pendingResultCallbacks`, with `pendingCallbacks` reflecting total `Fleet.callbacks` queue depth) remains exact (`1` per unsettled owned run, zero double-counting).

### 3.2 Mechanism M2 — Proportional `stall_alert_ms` & Active Bounded Tool Horizon

1. **Pure Watchdog Timeout Resolution (`src/core/types.ts`, `src/core/config.ts`)**:
   - `SubagentConfig.stall_alert_ms` is optional (`number | undefined`): omitted when `LARVA_HOME/config.json` does not specify `subagent.stall_alert_ms`, and validated as `0` or integer in `60_000..86_400_000` when present (`LARVA_CONFIG_INVALID` otherwise).
   - Given `input: { no_progress_timeout_ms?: number, stall_alert_ms?: number }` and `config: { stall_alert_ms?: number }`:
     - `no_progress_timeout_ms = input.no_progress_timeout_ms ?? 3_600_000` (integer in `120_000..86_400_000`, else `LARVA_BAD_INPUT`).
     - If `input.stall_alert_ms !== undefined`: validate `0` or integer in `60_000..86_400_000` with `input.stall_alert_ms < no_progress_timeout_ms` (`LARVA_BAD_INPUT` otherwise), and return `stall_alert_ms = input.stall_alert_ms`.
     - Else if `config.stall_alert_ms !== undefined`: return `stall_alert_ms = Math.min(config.stall_alert_ms, Math.floor(no_progress_timeout_ms / 2))`.
     - Else: return `stall_alert_ms = Math.floor(no_progress_timeout_ms / 2)`.

2. **Bounded Active-Tool Timeout Lease (`src/runtime/supervisor.ts`, `src/child-rpc-preload.ts`)**:
   - On `tool_execution_start` (including oversized `> 1 MiB` preload summary projections, which preserve finite positive numeric `timeout` and `timeout_ms` entries in `args` regardless of argument key position), record one monotonic expiry `deadlineMs = nowMs() + budgetMs` per `toolCallId` when:
     - `toolName === "bash"` and `args.timeout` is a finite positive number (`budgetMs = args.timeout * 1_000`), OR
     - `toolName === "larva_subagent_wait"` and `args.timeout_ms` is a finite positive number (`budgetMs = args.timeout_ms`).
   - Subsequent `tool_execution_update` events reset silence (`progress()`) using the tool's remaining lease `remainingBudgetMs = max(0, deadlineMs - nowMs())` without extending `deadlineMs`. Clear `toolCallId`'s recorded lease on `tool_execution_end` and whenever live tool state clears (`turn_end`, `agent_settled`, `awaiting_input`, cancellation/finalization).
   - When arming `run.stall` inside `progress()` (`times.stall_alert_ms > 0`):
     - If `input.stall_alert_ms !== undefined` (explicit per-run caller threshold), arm `run.stall` at `times.stall_alert_ms` unconditionally.
     - Otherwise (`input.stall_alert_ms === undefined`), filter active tool leases to **eligible** candidates whose `remainingBudgetMs + 15_000 < times.no_progress_timeout_ms`: if at least one eligible candidate exists, arm `run.stall` at `max(times.stall_alert_ms, maxEligibleCandidate)`; if no active tool lease is eligible (including when all declared budgets meet or exceed `times.no_progress_timeout_ms`), arm `run.stall` at `times.stall_alert_ms` so soft stall visibility always precedes hard cancellation.
   - **Hard Deadline Invariance**: `run.watchdog` (`times.no_progress_timeout_ms`) remains independent and is **never** extended by declared tool timeouts; firing `no_progress_timeout_ms` immediately initiates child abort and teardown.

---

## 4. Binding Contract (`MUST`) — Orthogonal Native Pi Surface & Documentation Contracts

### 4.1 Surface S1 — Native Pi Delivery & Dual Message/Entry Card Registration

1. **Extension Delivery Routing (`src/pi-extension.ts`)**:
   - For **Actionable Callbacks** (terminal result, `ask`, or `notify`): format `content` with `formatSubagentMessage`, preserving the untrusted child-data fence. Deliver through the native actionable `custom_message` path: schedule idle continuation or batch at the next eligible turn boundary rather than interrupting an active tool. A parked middle hop can use the child barrier wake.
   - For **Observational Telemetry** (stall alert or `report`):
     - On `larva-subagent-alert` when `ctx.mode === "tui" && !ctx.isIdle()`, emit `ctx.ui.notify("Larva subagent stall suspected: <persona_id>", "warning")`;
     - Record and display via `pi.appendEntry(customType, details)` (**never** `pi.sendMessage`), producing a `type: "custom"` session entry (`entry_appended`, persisted on the selected session branch under Pi's native `SessionManager` persistence policy) with zero LLM context injection, zero mid-turn steer interruption, and zero idle turn wake.

2. **TUI Card Renderers (`src/ui/pi-message-views.ts`)**:
   - Register `pi.registerMessageRenderer` for `larva-subagent-result`, `larva-subagent-uplink`, and `larva-subagent-alert` (serving live `result`/`ask`/`notify` `CustomMessageComponent` cards and replayed `0.9.0` transcripts on the selected transcript branch).
   - When `typeof pi.registerEntryRenderer === "function"`, register `pi.registerEntryRenderer` for `larva-subagent-uplink` and `larva-subagent-alert` reading `entry.data` and rendering the identical shared `L0 / L1` card (`Larva subagent report · <persona_id> #<short>` and `Larva subagent stall suspected · <persona_id> #<short>`, resolving unspecified `options.outputPad` via `pi.getSettings?.()?.outputPad ?? 1` clamped to `Math.floor((width - 1) / 2)` so TUI `CustomEntryComponent` padding matches `CustomMessageComponent`; native `/tree` retains Pi's standard `CustomEntry` filter behavior without custom tree hooks).

### 4.2 Surface S2 — Reference Documentation & `0.9.1` Release Parity

1. Update `design/larva-0.9-architecture.md`, `design/pi-1.8-and-tui-hierarchy-spec.md`, `design/runtime-state-and-artifact-boundary-spec.md`, `docs/reference/PI_EXTENSION_ASYNC_SUBAGENTS.md`, `docs/reference/INTERFACES.md`, `docs/guides/USAGE.md`, `README.md`, and `plugins/codex/README.md` to document:
   - Actionable `ask` / `notify` / `result` `custom_message` callbacks vs. silent `report` / `alert` `custom` session entries (`pi.appendEntry` plus TUI card on the selected transcript branch, excluded from model context). `notify` is non-blocking despite being actionable. External MCP has no Pi callback routing: Codex sees a **Notice** only through the existing bounded `RunSnapshot.interactions` on reads, without push, pending input, or an early wait return;
   - Proportional default `stall_alert_ms` (`Math.floor(no_progress_timeout_ms / 2)` when unset in `config.json`, `30 min` at default `60 min` hard timeout) and bounded active `bash(timeout)` / `larva_subagent_wait(timeout_ms)` deferral (`+ 15s` grace when `< no_progress_timeout_ms`).
2. Bump `package.json` and `package-lock.json` version to `"0.9.1"`, update `tests/unit/codex-ui-and-plugin.test.ts` to assert Codex plugin version parity dynamically against `package.json`, run `npm run build` so `dist/*`, `plugins/codex/dist/*`, and `plugins/codex/.codex-plugin/plugin.json` match `"0.9.1"` with clean `git status`, verify full `npm test` under hermetic `LARVA_HOME` and `PI_CODING_AGENT_DIR`, commit, tag `v0.9.1`, push `main` + `v0.9.1`, and publish GitHub Release `v0.9.1`.

### 4.3 Binding Acceptance Oracles (`MUST`)

1. **M1 End-to-End Real-Pi Oracle (`report` vs. `ask` vs. `result`)**:
   - In a real Native Pi RPC session (`tests/e2e/pi-subagents.test.ts`), spawn a child that emits `larva_parent({ mode: "report", message })` while the root parent is idle: verify (a) an `entry_appended` event (`entry.type === "custom"`, `entry.customType === "larva-subagent-uplink"`, `entry.data.mode === "report"`) is emitted, (b) **zero** parent LLM provider request is triggered by the `report`, (c) `get_messages` (LLM context) contains **zero** `mode: "report"` messages while `larva_subagent_status` exposes the redacted `report` in `runs[0].interactions`, and (d) a subsequent `larva_parent({ mode: "ask" })` and terminal `larva-subagent-result` **do** wake the parent via `custom_message` and appear in `get_messages`.
   - In a multi-hop child parked at `childSettlementBarrier` waiting on a grandchild reservation (`tests/unit/preload-and-pi-bin.test.ts`), verify delivering `report` or `larva-subagent-alert` causes **zero** `triggerTurn` wakes, whereas delivering `ask` or terminal `larva-subagent-result` wakes the parked middle-hop child once.
2. **M2 Proportional Watchdog & Bounded Tool Timeout Oracles**:
   - Verify `parseLarvaConfig({})` leaves `subagent.stall_alert_ms === undefined`, `resolveWatchdogTimeouts({}, config)` yields `{ no_progress_timeout_ms: 3_600_000, stall_alert_ms: 1_800_000 }`, `resolveWatchdogTimeouts({ no_progress_timeout_ms: 5_400_000 }, config)` yields `stall_alert_ms: 2_700_000`, and explicit `config.json` `{ subagent: { stall_alert_ms: 600_000 } }` preserves `600_000` (clamped to `timeout / 2` when `timeout < 1_200_000`).
   - Verify a running child with omitted `input.stall_alert_ms`, `no_progress_timeout_ms: 3_600_000` (`stall_alert_ms: 1_800_000`), and active `tool_execution_start` for `bash({ command: "pytest > out.log 2>&1", timeout: 2400 })` does **not** enter `stall_suspected` at `30 min` (`1_800_000 ms`) and finishes cleanly at `38 min` with zero alerts; if still silent at `40m15s` (`2_415_000 ms`), transitions to `stall_suspected`; if `bash(timeout: 3600)` meets/exceeds `no_progress_timeout_ms`, soft alert still fires at `30 min`; and if `input.stall_alert_ms: 60_000` is explicitly passed, soft alert fires at `60_000 ms` regardless of `bash.timeout` (emitting `entry_appended` for `larva-subagent-alert` in real Pi RPC with zero `custom_message` context entries and zero extra LLM turns).
3. **S1 TUI Entry & Message Card Parity Oracle**:
   - Verify both `CustomEntryComponent` (`registerEntryRenderer` for `report` and `alert`) and `CustomMessageComponent` (`registerMessageRenderer` for `result`, `ask`, and legacy `0.9.0` `report`/`alert` replay) render width-safe `L0 / L1` cards across `outerWidth = 92`, `outerWidth = 12`, and inner `w = 1`.

---

## 5. Implementation Notes & Hazard Map (`ADVISORY`)

1. **Test Placement**: Extend existing authoritative test suites (`tests/unit/core-routing-policy.test.ts`, `tests/unit/preload-and-pi-bin.test.ts`, `tests/unit/supervisor.test.ts`, `tests/integration/pi-extension-surface.test.ts`, `tests/e2e/pi-subagents.test.ts`); do not add patch-named test files.
2. **Controllable Monotonic Clock**: Inject an optional monotonic clock (`nowMs?: () => number`, defaulting to `() => performance.now()`) on `SubagentSupervisor` or enable `performance` alongside `setTimeout` in `t.mock.timers.enable({ apis: ["setTimeout", "performance"] })` so mid-tool `tool_execution_update` elapsed-time tests advance deterministically without wall-clock sleeps.
