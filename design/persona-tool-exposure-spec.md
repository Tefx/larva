# Persona Tool Pre-Exposure (`PersonaSpec.tools.expose`) Specification

- **Status**: Pre-reviewed & converged delivery specification (bound to `design/larva-0.9-architecture.md`)
- **Target Release Line**: `pi-larva` `0.13.0` (`MINOR` compatible feature extension)
- **Authority Scope**: Domain-agnostic per-persona upfront tool-declaration contract (`PersonaSpec.tools.expose`) and its Native Pi `1.11+` runtime semantics, extending `design/larva-0.9-architecture.md` §§2.1, 2.2, 2.3, and 3.1

---

## 1. Problem Statement, Boundary Anchor, and Hard Non-Goals

### 1.1 Problem & Architectural Goal

In hosts that support indirect/deferred tool exposure (such as Pi `1.11+` `exposure: "deferred" | "codemode"`), globally deferring specialized MCP servers keeps unrelated personas free of unused tool schemas. However, personas that rely heavily on structured top-level tool calls from one of those deferred servers currently discover them mid-conversation via `tool_search`. On provider serializers that fold mid-conversation tool additions back into the request-level top-level `tools` list (such as Google Vertex and OpenAI Chat Completions / OpenRouter non-Responses paths), adding tools after substantial context accumulation rewrites the request prefix and invalidates the cached prompt prefix.

This specification adds a **domain-agnostic, host-portable declarative verb** — `PersonaSpec.tools.expose` — allowing a persona to request upfront top-level declaration of matching indirect tools **before the initial provider request snapshot** without changing global host MCP exposure or granting execution permissions beyond existing policy.

### 1.2 Native Execution Substrate & $\mathcal{O}(1)$ Independent Degeneracy Axes

- **Execution Substrate**: Single-stack TypeScript ESM package (`Node >= 22.0.0`), zero runtime npm `dependencies`, pure `src/core/**` with zero side-effect I/O, and `@earendil-works/pi-tui` isolated to Pi UI/extension modules. Runtime integration uses capability detection (`typeof api.getPendingNamespaces === "function"`) via a narrow structural extension type in `src/pi-extension.ts` so `npm run typecheck` succeeds cleanly against the pinned `1.8.0` `devDependencies` without lockfile churn or Pi version-string rejection.
- **Independent $\mathcal{O}(1)$ Bounds**:
  1. *Pattern & Schema Validation Bounds*: `tools.expose` reuses the closed `toolPatterns` grammar (`^[^\s*]+\*?$`, deduplicated, non-empty strings; bare `"*"` is rejected). Recursive provider schema declarability validation (`isDeclarableToolSchema`) bounds recursion depth (`<= 64`), rejects cyclic objects across the entire schema tree (including literal value subtrees), and validates property keys under any nested `properties` map against `/^[a-zA-Z0-9_.-]{1,64}$/`.
  2. *Pending-Namespace Readiness Budget*: A single shared bounded wall-clock wait budget of **`10,000 ms`** (`DEFAULT_EXPOSE_WAIT_MS`, aligned with Pi's `DEFAULT_STARTUP_WAIT_MS`) per eligible pre-snapshot boundary, scoped exclusively to plausibly matching, policy-eligible pending namespaces. Zero wait when `tools.expose` is empty or no eligible pending namespace exists.
  3. *Diagnostic Bounds*: Failure-only readiness notices (timeout or rejected readiness promise, never benign zero-match or absent servers) are emitted at most once per wait boundary, sanitized via `redactCredentials` + `terminalText`, and clipped to `<= 256` code points.

### 1.3 Locked Invariants & Explicit Non-Goals

- **Monotonic Policy Non-Widening**: `tools.expose` requests top-level *declaration* only; it MUST NEVER grant execution authority, bypass `tools.allow`, `tools.deny`, structural Larva capability rules (`larva_parent`, `larva_persona_switch`, `SPAWN_TOOLS`), Pi host admission (`--tools`, `--no-tools`, `--exclude-tools`), or `exposure === "hidden"`.
- **Zero-Breakage `spec_digest` Backward Compatibility ($\mathcal{A}_{\text{persisted}}^{(t-1)} \subseteq \mathcal{A}_{\text{load}}^{(t)}$)**: Existing personas without `tools.expose` (or with `tools.expose: []`) MUST canonicalize identically to `0.12.0` and retain byte-for-byte identical `spec_digest` values, preserving persisted `.json` digest checks and prompt caches of unchanged personas.
- **Zero Persisted/Reload State Schema Migration ($\dim = 2$)**: `ReloadRecord` (`schema_version: 1`) and persisted `larva-tool-baseline` entries retain their existing `{ baseline, visible }` shape without adding a third persisted array.
- **Explicit Non-Goals**:
  - *No new `config.json` timeout knob*: Wait timeout is fixed at `10,000 ms` (internal constant) to avoid premature configuration-surface expansion.
  - *No MCP-specific or repo-specific coupling in Larva*: `PersonaSpec.tools.expose` matches generic tool-name patterns and knows nothing about `vectl`, `tela`, or specific MCP servers.
  - *No instant `Esc` cancellation guarantee during Turn-1 `before_agent_start`*: In Pi `1.11`, `before_agent_start` executes before the agent loop creates a per-run `AbortSignal`; Escape marks abort for `agent_start`. Larva MUST honor any supplied `signal` when available and invalidate stale waits on session/branch/persona replacement, without promising sub-millisecond Escape interruption during Turn-1 preflight on Pi `1.11`.
  - *No non-overridable cache-warmer veto in Pi `1.11`*: On declaration drift, Larva requests `{ action: "stop" }` from `cache_warming_decision`; a later third-party extension overriding that decision or independent replay cancellation is outside Pi `1.11`'s public extension API.
  - *No guarantee of cache-neutral mid-session persona switches*: Switching personas in a root session legitimately rewrites the managed `larva_persona` prompt section and tool loadout; `tools.expose` eliminates avoidable *mid-run* tool-discovery invalidations, not transitions required by persona changes.
  - *No rewriting of Pi's native `sections.mcp_servers` prompt section*: Larva does not monkey-patch or string-rewrite built-in Pi MCP extension prompt sections.

---

## 2. Mechanism vs. Policy Partition

Dependency direction is strictly acyclic:

`External Harness / Persona Policy (§4) -> Native Pi & CLI Surfaces (§3.2, §3.3) -> Pure Core Algebra (§3.1)`

- **Shared Mechanism (`pi-larva`)**: Schema admission, canonical digesting, pure candidate selection + schema declarability + policy intersection, pure plausible pending-namespace matching, `baseline` vs. derived `exposed` provenance separation, 2-state `exposePhase` (`"open" | "frozen"`) bounded pre-snapshot readiness wait, and name-set declaration coherence fencing.
- **Orthogonal Policy (External Persona Authoring / `agent-harness`)**: Deciding which personas declare `tools.expose`, which personas rely on `codemode`, and whether specific personas add `tools.deny: ["tool_search"]`.

---

## 3. Binding Contract (`MUST`) — Shared Mechanism (`pi-larva`)

### 3.1 Core Spec, Canonical Digest, and Pure Tool-Policy Algebra (`src/core/**`)

1. **Schema & Parser Admission (`contracts/persona_spec.schema.json`, `src/core/types.ts`, `src/core/persona.ts`)**:
   - Extend `ToolPolicy` with optional `expose?: string[]`.
   - Under `contracts/persona_spec.schema.json` `properties.tools.properties`, add `"expose": { "$ref": "#/$defs/toolPatterns" }` while keeping `"additionalProperties": false`.
   - Both Markdown frontmatter and JSON parsers (`parsePersonaInput`) MUST whitelist `"expose"` in `closedObject(tools, "tools", ["allow", "deny", "expose"])` and validate it with `uniqueStrings(..., toolPattern)` (exact names or non-empty prefix with trailing `*`, rejecting bare `"*"`, duplicates, whitespace, empty strings, and internal wildcards).
   - Static overlap between `expose`, `allow`, and `deny` is admitted (matching existing `allow`/`deny` overlap semantics) and resolved monotonically at policy composition time, enabling idiomatic carve-outs such as `expose: ["mcp__vectl__*"]` combined with `deny: ["mcp__vectl__vectl_claim"]`.

2. **Canonical Representation & Digest Stability (`src/core/digest.ts`)**:
   - `canonicalizePersona()` MUST sort `tools.expose` lexically (UTF-16 code-unit order, matching `allow` and `deny`).
   - When `tools.expose` is omitted or empty (`[]`), `canonicalizePersona()` MUST omit the `"expose"` key from the canonical `tools` object (`{ allow: [...], deny: [...] }`).
   - When `tools.expose` is non-empty, `canonicalizePersona()` MUST include `"expose": [...]` in canonical key order (`allow`, `deny`, `expose`), preserving the unconditional identity `spec_digest === "sha256:" + sha256(JSON.stringify(canonical))` and exact Markdown/JSON round-trip bijection.

3. **Pure Candidate Promotion, Declarability Guard, and Policy Intersection (`src/core/tool-policy.ts`)**:
   - **Recursive Schema Declarability (`isDeclarableToolSchema`)**: Before promoting any indirect tool (`exposure === "deferred" || exposure === "codemode"`) to top-level declaration, validate its input `parameters` / JSON schema recursively:
     - Absent/undefined schema is treated as declarable (`true`).
     - Reject any cyclic object reference or nesting depth `> 64` across the **entire** value tree (including literal value subtrees `const`, `enum`, `default`, `examples`) so unserializable schemas cannot throw inside Pi's `toToolDeclaration`.
     - Inside non-literal schema subtrees, every property key under any `properties` plain-object map MUST match `/^[a-zA-Z0-9_.-]{1,64}$/`.
     - Literal value keywords (`const`, `enum`, `default`, `examples`) are exempt from property-name checks (they still undergo cycle/depth serializability checks).
   - **Pure Promotion Selection (`selectExposedTools`)**: Given registered tool descriptors `{ name, exposure?, parameters? }[]`, active `ToolPolicy`, and existing `composeToolPolicy` inputs (role, parent-notify flag, switch-policy rules):
     1. Select candidate indirect tools where `exposure === "deferred" || exposure === "codemode"` (strictly excluding `"direct"`, `"hidden"`, and unknown non-indirect values), `matchesAny(name, policy.expose)`, and `isDeclarableToolSchema(parameters)` is `true`.
     2. Filter candidates through `composeToolPolicy(candidateNames, ...)` to produce the policy-eligible promotion candidates `eligibleExposed`.
     3. Effective target top-level active list is `composeToolPolicy(registered(baselineNames) ∪ eligibleExposed, ...)` preserving deterministic ordering, while never mutating or pruning valid unregistered names out of `baseline`.

4. **Pure Plausible Pending-Namespace Matcher (`selectPendingNamespacesForExpose`)**:
   - Pi's `pi.getPendingNamespaces()` advertises connecting namespaces (e.g., `"mcp__vectl"`) whose canonical registered tools normally carry names prefixed with `"<namespace>__"`, except that very long MCP server names (`> 40` chars, up to Pi's 51-char limit) may have canonical tool names hash-shortened by `@earendil-works/pi-mcp` without truncating the advertised namespace string.
   - Fail closed on empty `policy.expose` or empty `ns` (`ns.length === 0`).
   - For a non-empty pending namespace `ns`, select `ns` for waiting **if and only if** at least one pattern `e` in `policy.expose` can yield a **policy-eligible** tool under `ns`:
     - *Exact `expose` pattern `e`*: `e` matches `<ns>__<non-empty>` (or conservative long-namespace fallback when `ns.length > 40` and `e.startsWith("mcp__")`), AND `(policy.allow.length === 0 || matchesAny(e, policy.allow))`, AND `!matchesAny(e, policy.deny)` (evaluating `allow` and `deny` against the **same** concrete candidate `e`).
     - *Prefix `expose` pattern `<ep>*`*: `<ep>*` overlaps `<ns>__*` (i.e., `ep.startsWith(`${ns}__`) || `${ns}__`.startsWith(ep)`, or conservative long-namespace fallback when `ns.length > 40` and `(ep.startsWith("mcp__") || "mcp__".startsWith(ep))`), AND the intersected prefix `domain = ep.length >= `${ns}__`.length ? ep : `${ns}__`` is NOT wholly covered by any prefix pattern in `policy.deny` (no `<dp>*` in `policy.deny` with `domain.startsWith(dp)`), AND if `policy.allow` is non-empty, at least one pattern in `policy.allow` overlaps `domain*` and is not itself negated by `policy.deny` (for exact `allow` pattern `a`, `a.startsWith(domain) && !matchesAny(a, policy.deny)`; for prefix `allow` pattern `<ap>*`, `(ap.startsWith(domain) || domain.startsWith(ap))` and the narrower overlap is not wholly covered by a `policy.deny` prefix).
   - Pending namespace selection determines **only which readiness promises to await**; it NEVER grants exposure on its own. After settlement, activation MUST re-read the live tool registry and match canonical registered tool names.

### 3.2 Native Pi Extension Runtime State Machine (`src/pi-extension.ts`)

1. **Derived Two-Rail Provenance (`baseline` vs. `exposed = visible \ baseline`)**:
   - Keep persisted/reload state minimal at $\dim = 2$: `{ baseline, visible }` in `FleetBinding`, `ReloadRecord` (`schema_version: 1`), and `larva-tool-baseline` (maintaining backward compatibility with both `TOOL_BASELINE` and `LEGACY_TOOL_BASELINE` entries).
   - Reserve the term **`exposed`** strictly for host-admitted, persona-only additions: `exposed = visible \ baseline` (disjoint from `baseline`, subset of host-admitted `pi.getActiveTools()`).
   - Maintain a transient in-memory `retiredExposed: Set<string>` seeded from `previousVisible \ previousBaseline` on `/reload` hydration, `/tree` branch switch, persona switch, and lease restore (and pruned whenever a name is confirmed inactive or re-admitted via a genuine manual activation).
   - **Provenance & Overlap Rules**:
     - `syncTools` / `refreshTools` MUST compute genuine new manual activations strictly from `active \ (baseline ∪ previousExposed ∪ retiredExposed)`. It MUST NEVER absorb `previousExposed` or `retiredExposed` names into `baseline` and MUST NEVER persist `exposed`-only names into `larva-tool-baseline`.
     - If tool `T` is already in `baseline` and also matches `persona.tools.expose`, `T` stays owned by `baseline` and survives switching away from that persona **subject to the receiving persona's policy and host admission gates**.
     - If tool `T` is active solely in `exposed`, observing `T` in `pi.getActiveTools()` does NOT move `T` into `baseline`.
     - Delayed native replay guard (`/reload`, `/tree`, cold session replay): if Pi replays a previously active `T ∈ retiredExposed` when its MCP server finishes connecting *after* reconciliation, `syncTools` recognizes `T ∈ retiredExposed` (not a manual choice), drops `T` via `setActiveTools()` unless the current persona exposes it, and never folds `T` into `baseline`.
     - Valid unregistered `baseline` names MUST NOT be pruned from `state.baseline` merely because their server has not yet registered; filter `registered.has(name)` only when building the active target list passed to `pi.setActiveTools()`.
     - Switching to `larva:none`, switching personas, borrowing/restoring a `PersonaLease`, or switching branches via `/tree` always rederives `exposed` freshly from the selected branch's effective persona (`larva:none` yields `exposed = ∅`). Denied, cancelled, rolled-back switches and failed lease restores MUST NOT publish a half-switched loadout.

2. **Unified 2-State Pre-Snapshot Wait & In-Run Freeze (`exposePhase: "open" | "frozen"`)**:
   - **Never block `session_start`**: `session_start` remains strictly non-blocking so sibling extensions (including `builtin:mcp`) register pending namespaces without ordering deadlocks.
   - **2-State Lifecycle (`exposePhase`)**:
     - `"open"` on: `session_start`, `session_tree`, session replacement (`/new`, `/resume`, `/fork`), `agent_settled` (NOT `agent_end`, so Pi retries and `agent_before_settle` peer continuations remain frozen across the same logical run), and committed persona transitions (switch, lease borrow, lease restore).
     - Transitions to `"frozen"` immediately after a declared pre-snapshot wait boundary completes its `refreshTools()` — **never** inside mid-turn `tool_call` or synchronous `SessionAdapter.report` calls (preventing premature freeze during multi-tool turns like `[larva_persona_switch(continue_task: false), read(...)]`).
   - **Declared Wait Boundaries** (active only when `exposePhase === "open"`, active persona has non-empty `tools.expose`, and `typeof api.getPendingNamespaces === "function"`):
     1. `before_agent_start`: await eligible pending namespaces before `refreshTools()`, then flip `exposePhase = "frozen"`.
     2. `turn_end` when `event.outcome === "completed"` AND an observable continuation into the next assistant turn is imminent (either committed `larva_persona_switch` continuation `continuation?.status === "continue"` OR `event.toolResults.length > 0` after a committed persona change in that turn), AND `agent_before_settle` when `event.outcome === "completed"` and `result.status === "continue"`: await eligible pending namespaces before `refreshTools()`, then flip `exposePhase = "frozen"`. Ordinary terminal turns perform **zero** waiting. (Note: `PersonaLease` restoration runs in `agent_settled`, which re-opens `exposePhase` for the next run's `before_agent_start`.)
   - **Bounded Wait, Epoch Invalidation & Failure-Only Diagnostics**:
     - Snapshot `api.getPendingNamespaces()`, filter via `selectPendingNamespacesForExpose`, and race `Promise.allSettled(matching.map(n => n.ready))` against one shared `10,000 ms` timer, any available `signal`, and a monotonic `exposeWaitEpoch` incremented on session/branch/reload/persona changes (stale completions are discarded without mutating state).
     - After settlement or timeout, re-read `pi.getAllTools()`, compute target active list via `selectExposedTools`, invoke `pi.setActiveTools(target)` when changed, and confirm host-admitted effective `state.visible` from `pi.getActiveTools()`.
     - Emit a bounded sanitized `reportPiOutcome` warning (via `redactCredentials` + `terminalText`, `<= 256` code points, at most once per wait boundary) **only** on actual wait timeout or rejected readiness promise. Absent pending namespaces or clean zero-match resolution are silent fail-open.
   - **In-Run Freeze Enforcement**:
     - While `exposePhase === "frozen"`, subsequent `refreshTools()` calls MUST NOT promote newly late-arriving indirect tools into `exposed` (preventing a post-timeout late server connection from causing a Turn-N `toolsAdded` prefix rewrite).
     - Revocations (policy tightening, tool disappearance, persona switch, lease restore) MUST still take effect immediately even while frozen.

3. **Declaration Coherence Fence, Cache Warming, and Read-Only Prompt Resolver**:
   - Store `visible: ReadonlySet<string>` alongside existing `declared` and `tools` (`allowedTools` = visible $\cup$ policy-allowed indirect) on `projection`:
     - `before_provider_request`: verify `[...prior.declared].every(name => visible.has(name))` **and** `[...prior.tools].every(name => allowed.has(name))` (plus `prior.managed`), so withdrawing an `exposed` declaration aborts stale requests even when the tool remains indirectly callable, without false aborts under Pi's `hiddenDeclarations` (`prior.declared ⊆ state.visible`) or late callable-only indirect registrations whose declaration set is unchanged.
     - `cache_warming_decision`: return `{ action: "stop" }` if `visible` set membership, `allowedTools` set membership, or `managed` prompt changed (stating honestly that Larva requests `stop` within Pi `1.11`'s last-override-wins hook semantics).
   - `larva:resolve-system-prompt:v1` MUST remain strictly read-only and side-effect-free (zero waits, zero `setActiveTools()`), reading the committed view (`projection?.declared ?? state.visible`) rather than mutating or re-deriving live state.
   - `tool_call` execution gating remains independent and authoritative for both direct and nested (`codemode`) invocations.

### 3.3 Cross-Surface Parity (`CLI`, `Package`, `Docs`, `Codex Dist`)

- **CLI (`src/surfaces/cli-commands.ts`)**: `fullPersona` human-readable output (`larva persona get`, `larva persona list --full`) MUST append `; exposed: <list>` to the existing `Tools allowed: ...; denied: ...` line (`cli-commands.ts:99`) when `tools.expose` is non-empty, leaving output byte-for-byte unchanged when absent/empty; `--json` emits canonical `PersonaSpec` automatically.
- **No changes required** to `PersonaSummary` (`larva_personas`, `mcp-tools`, TUI persona selector, `doctor`), which intentionally omit `tools`.
- **Package & Build Parity**: Bump `package.json` version `0.12.0 -> 0.13.0` (and `package-lock.json` package version entry as appropriate while preserving `devDependencies` pin `1.8.0` via structural extension typing in `src/pi-extension.ts`), run `npm run build`, and verify `git diff --exit-code plugins/codex/` on the committed tree.
- **Documentation Sync**: Update `design/larva-0.9-architecture.md`, `docs/reference/ARCHITECTURE.md`, `docs/reference/PI_AGENT_PERSONA_SWITCH_POLICY.md`, and `docs/reference/PI_EXTENSION_ASYNC_SUBAGENTS.md` to document `tools.expose`, canonical-omit digest behavior, composition precedence, and `exposePhase` readiness/freeze rules.

---

## 4. Orthogonal Policy Guidance (`ADVISORY` — External Consumer `agent-harness`)

*Out of scope for `pi-larva` implementation; submitted for independent review and decision by the `agent-harness` maintainer:*

1. **Rollout Ordering Prerequisite**: Because `contracts/persona_spec.schema.json` enforces `additionalProperties: false`, `pi-larva 0.13.0` MUST be deployed across all hosts validating personas **before** any `agent-harness` persona file adds `tools.expose`.
2. **High-frequency nested-schema MCP personas** (e.g., `vectl-planner`):
   - Declare `tools.expose: ["mcp__vectl__*"]` in the persona spec (existing `tools.deny` carve-outs remain intact and automatically filter exposed declarations);
   - Remove mid-run `tool_search("vectl")` prompt instructions;
   - *Trade-off note on `tools.deny: ["tool_search"]`*: Evaluating `tools.deny: ["tool_search"]` eliminates accidental mid-run discovery cache busts, but also removes `tool_search` fallback discovery if a cold `tools.expose` wait hits the `10s` timeout + in-run freeze (leaving `codemode` as fallback if permitted) and disables `tool_search` for all other non-exposed deferred servers on that persona.
3. **Low-frequency read-only MCP personas** (e.g., `pathway-auditor`, `gate-reviewer`):
   - Leave `tools.expose` unset to avoid Turn-1 schema-token overhead on runs that never touch MCP;
   - Route occasional MCP reads through `codemode` (evaluating `tools.deny: ["tool_search"]` under the same fallback trade-off above).
4. **Global `~/.pi/agent/mcp.json`**: Keep `vectl` at `exposure: "deferred"` so unrelated personas remain unaffected.

---

## 5. Verification & Unstubbed Tracer Contract (`MUST`)

All verification MUST remain hermetic (temporary `LARVA_HOME` and Pi agent dirs, zero mutations to host `~/.larva` or `~/.pi/agent/settings.json`):

1. **Core Pure Unit Suite**:
   - Schema admission & rejection (`contracts/persona_spec.schema.json` via Ajv + `parsePersonaInput` MD/JSON bijection, explicitly rejecting bare `"*"`, internal wildcards, duplicates);
   - `spec_digest` backward compatibility (existing personas without `expose` or with `expose: []` produce exact legacy SHA-256 digests; non-empty `expose` sorts deterministically and hashes canonically);
   - `isDeclarableToolSchema` (accepts valid nested properties and arbitrary keys under `const`/`enum`/`default`/`examples`; rejects nested `$vectorSearch`, `StartTime<`, over-64-char keys, cyclic objects including cyclic `default`/`examples`, and depth `> 64`);
   - `selectExposedTools` monotonic intersection (`allow`, `deny`, structural rules, `hidden` exclusion);
   - `selectPendingNamespacesForExpose` (exact match, prefix match, long-namespace `> 40` conservative fallback, empty `ns` fail-closed, `allow`/`deny` same-tool intersection pruning, empty `expose` zero-wait).
2. **Pi Extension State-Machine Integration Suite**:
   - Delayed pending namespace completing within budget -> tool appears in Turn-1 declaration snapshot;
   - Delayed pending namespace exceeding budget -> Turn 1 proceeds fail-open with single sanitized warning, late arrival on Turn 2+ (including retries / `agent_before_settle` continuations before `agent_settled`) stays **frozen**, then promotes on the next fresh run;
   - Benign zero-match or absent pending namespace emits **zero** warnings;
   - Undeclarable schema (`$vectorSearch`) or cyclic literal schema skipped safely while valid sibling tools from the same namespace promote;
   - Host `--exclude-tools` / unactivatable tool respected (never force-activated);
   - Derived two-rail provenance (`exposed = visible \ baseline`, plus `retiredExposed`) across: Persona A -> Persona B switch, `larva:none`, `PersonaLease` borrow & `agent_settled` restore, `/tree` branch switch, `/reload` handover with delayed pending-restore of retired exposure, unregistered manual `baseline` preservation, and manual `tool_search` overlap;
   - `larva_persona_switch(..., continue_task: true)` mid-run continuation and multi-tool `[larva_persona_switch(continue_task: false), read(...)]` turn resolve target persona's `tools.expose` before the next request snapshot without premature mid-turn freeze;
   - `before_provider_request` (`prior.declared ⊆ visible`) and `cache_warming_decision` (`visible` + `allowedTools`) catch `exposed` withdrawal even when the tool remains indirectly callable, without false aborts under `hiddenDeclarations` or late callable-only additions; `larva:resolve-system-prompt:v1` stays read-only on committed view.
3. **Unstubbed Native Pi `1.11` Live RPC Smoke Tracer (`Consumer(Producer(x))`)**:
   - Spawn real installed `pi` RPC with a minimal hermetic local delayed-startup deferred tool fixture and a persona declaring `tools.expose`, asserting on the **actual outbound declaration set** (not solely `getActiveTools()`) that the matching tool is declared on Turn 1 with zero mid-run `toolsAdded` deltas across Turn 1 -> Turn 2, and removed cleanly after switching to a persona without `tools.expose`.
4. **Repository Gates**: `npm run typecheck`, `npm test`, `npm run build`, and `git diff --exit-code plugins/codex/`.
