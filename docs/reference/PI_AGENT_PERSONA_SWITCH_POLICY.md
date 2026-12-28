# Pi persona switching

A persona binds identity, prompt, model, thinking, tool policy, and spawn authority in native Pi. Manual selection is distinct from model-initiated switching. See [Interfaces](INTERFACES.md#native-pi) for commands and startup flags.

## Startup precedence

Native Pi selects the first applicable identity: explicit `--larva-persona <id>`, the latest valid `larva-active-persona-commit` on the selected branch, configured `default_persona`, then `larva:none`. An invalid or unavailable explicit persona exits `2` before prompting. Failure to activate a restored or configured default persona falls back to `larva:none` with a warning. Restore honors user model and thinking overrides made after the commit, not Larva's own borrow, profile, or rollback changes.

`/tree` (including double Escape) reloads the selected persona's prompt and permissions. If the persona ID stays the same, including `larva:none`, Pi keeps the live model and thinking level. You can change models, select an earlier prompt, and resend it without switching back. Navigation alone writes no route change. On `/resume`, a successful physical reply can establish the carried model even when Pi recorded no new `model_change`; a routine reply on the recorded model does not pin an old persona or model-map default.

If the persona changes, Larva applies the destination branch's route, including its user overrides. An actual change produces a `tree-route` notice showing both personas and routes: a warning for a provider or model change, information for thinking alone. Navigation preserves the active model-map profile and unsettled restoration or routing latches.

Switch mode belongs to the whole session. At launch, `--larva-mode` wins over the last valid mode recorded anywhere in the session, then `config.json` and the default `confirm`. `/resume` uses the target session’s records, even those off the selected branch. A flag alone does not write a record and expires on process exit. `/larva-mode` and a successful **Auto-borrow for this session** record a new choice. `/tree`, compaction, persona changes, lease restoration, and `/larva-model-map` leave it unchanged.

`/new` starts from config. `/fork` inherits the source’s current mode even when the selected path predates the choice. Larva records an explicit choice on the fork if needed for resume, never on the parent. If the source follows config, so does the fork. `/reload` preserves explicit choices, including launch flags. Otherwise it picks up the new configured mode.

If the reload handover is missing, expired, or mismatched, Larva warns and switches to `manual`, even if history or config says `free`. Inspect with `/larva-mode --status` and explicitly choose a mode with `/larva-mode <mode>` to recover. Another reload alone does not lift this restriction.

In a Larva-launched child, the launch-bound identity and `manual` mode are authoritative on both spawn and resume. Resume verifies the recommitted identity and route before forwarding the task.

With an intact handover, if `/reload` cannot read or validate `config.json`, Larva preserves the active persona, route, and stored mode override but fences the effective mode to `manual`. The fence survives consecutive invalid reloads, including their handover windows, until a valid reload restores normal precedence.

## Switch modes

| Mode | Model-initiated `larva_persona_switch` |
| --- | --- |
| `manual` | Hidden and rejected if invoked directly. The human can still select a persona in the native parent. |
| `confirm` | Requires interactive TUI confirmation; otherwise returns `LARVA_CONFIRMATION_UNAVAILABLE`. |
| `auto` | Borrows the requested persona for the turn without confirmation. |
| `free` | Commits a persistent switch without confirmation. |

In `confirm`, the choices are **Borrow once** (default), **Deny**, **Auto-borrow for this session**, and **Switch persistently**. Auto-borrow promotes the session to `auto` only after the borrow succeeds. Denial, timeout, Escape, and Ctrl+C leave persona, route, and mode unchanged. A late response after denial has no effect. While approval is pending, `confirmPersonaSwitch` supplies `blocked: { kind: "permission", message }` to Pi's custom overlay. Pi emits OSC 7501 `blocked` instead of `working` until the approval dialog resolves or is cancelled. The message contains only the sanitized from/to transition, never the reason or prompt. Read-only selectors do not set this permission block.

`continue_task: true` must be the only tool call in its assistant turn; a mixed batch fails before confirmation or mutation with `LARVA_BAD_INPUT`. It starts a one-turn continuation. Autonomous continuation chains are capped internally at eight consecutive switches per user turn (`LARVA_SWITCH_CHAIN_LIMIT`). A persistent switch does not restore the prior persona after continuation. The TUI result reports **Already active** for a same-persona no-op, **Borrowed** for a temporary change, and **Switched** for a persistent change. It indicates continuation only when one actually starts.

## Turn-scoped leases

The first temporary borrow captures the original persona and exact native `(model, thinking)` pair. Borrows emit `larva-agent-persona-switch-audit`, not the persistent `larva-active-persona-commit` entry. A committed human selection via `/larva-persona`, `Ctrl+Alt+P`, or **Switch persistently** clears the lease and any restoration or routing latch. An ad-hoc model or thinking change, a failed switch, or a denial does not clear it.

The [runtime-state lease projection](INTERFACES.md#runtime-state-events) distinguishes no lease (`null`) from a borrow originating at `larva:none` (`{ originPersonaId: null }`), independently of the current borrowed persona.

Larva restores the lease at terminal turn settlement, not at an intermediate assistant or tool boundary. With `continue_task: true`, the one-turn continuation runs under the borrowed persona before restoration. At settlement Larva restores:

- `larva:none` and its captured native route if the original identity was unset; a new profile remains selected for future persona activations.
- The original named persona and exact captured route if no profile change committed during the lease.
- The original named persona resolved under the new profile if a profile change committed during the lease.

A failed restoration preserves current runtime state, reports `restore_failed`, and blocks further autonomous switching until manual persona selection.

## Tool admission

The managed prompt describes `larva_persona_switch` as changing the active role and `larva_subagent` as delegating a bounded task without changing roles. Each description appears only when the tool is available; neither is a directive to route a particular task.

Persona `tools.allow` narrows Pi's baseline tools (an empty list keeps the baseline). In Larva-launched children, `larva_parent` bypasses a nonempty allowlist; `tools.deny` still wins, including for `larva_parent`. Root sessions do not register `larva_parent`. Structural switch and spawn restrictions narrow the set further: `larva_subagent_send` shares the same spawn authority as the other subagent tools, while child uplinks through `larva_parent` do not require spawn authority. Both direct calls and nested `ctx.executeTool()` calls must pass persona policy, structural authority, and `route_uncertain` checks. Nested calls may use Pi's callable set even when a tool is not declared to the model at the top level; nesting does not bypass Larva's policy.

Authority changes before Pi snapshots the next turn update the active tool set for that turn. Once snapshotted, late spawn revocations remove disallowed declarations and reject calls immediately; late grants take effect at the next snapshot, subject to Pi's declaration hiding.

### Tool pre-exposure

An active persona can request upfront declaration with `tools.expose`, for example `["mcp__notes__*"]`. It follows the [canonical tool pattern and digest rules](ARCHITECTURE.md#one-canonical-persona); omission and `[]` are the same. Only matching registered `deferred` or `codemode` tools are candidates. Allow, deny (which wins), structural restrictions, and Pi host admission still apply. Hidden tools are not promoted. Missing input schemas are allowed; present schemas must be acyclic and at most `64` levels deep, including literal subtrees. Outside `const`, `enum`, `default`, and `examples`, keys within `properties` maps must match `/^[a-zA-Z0-9_.-]{1,64}$/`.

`exposed = visible \ baseline` distinguishes persona-only additions from baseline tools, including tools a human previously activated. A matching baseline tool stays baseline-owned and remains subject to the receiving persona's policy. Larva preserves unregistered baseline names for reconnection. Persisted and reload state stays `{ baseline, visible }`; no migration is needed. A transient `retiredExposed` set keeps delayed native replay from being mistaken for manual activation after `/reload`, `/tree`, persona switching, or lease restoration. Replayed exposure-only names stay out of the baseline and are dropped unless the current persona exposes them. `larva:none` adds no exposure. Denied switches and failed transitions leave the last committed loadout intact.

`exposePhase` is `open` at session start or replacement, branch changes, committed persona or lease changes, and `agent_settled` (not `agent_end`). `session_start` never waits. When open, with nonempty `expose` and Pi's `getPendingNamespaces` capability, Larva can wait at `before_agent_start`, a completed `turn_end` after a committed persona change with a switch or tool-result continuation, or a completed `agent_before_settle` that returns `continue`. It waits only for plausibly matching, policy-eligible namespaces, sharing one `10,000 ms` budget across them. No matching namespace means no wait. Abort signals are honored when available, and stale waits cannot update replacement state. Only timeout or readiness rejection produces a warning (at most once per boundary, credential-redacted, terminal-safe, and limited to 256 code points).

Larva re-reads the live registry at the boundary, applies the host-admitted loadout, and freezes exposure. While `frozen`, late connections do not add exposure during the same run, including retries and peer continuations, but revocations still take effect. Ordinary terminal turns and mid-turn tool handling do not wait for readiness.

`before_provider_request` aborts a stale projection if the managed prompt changed, a previously declared name is no longer visible, or a previously callable name is no longer allowed. A declaration withdrawal can therefore stop a request even if the tool remains indirectly callable. Pi may hide some visible declarations; they need not match the visible set exactly. `cache_warming_decision` requests `{ action: "stop" }` on a change to visible names, allowed names, or the managed prompt; later Pi hooks can override it. `larva:resolve-system-prompt:v1` uses the committed declarations (or committed visible names before a projection) and never waits or changes active tools.

## Live model-map changes

In an idle TUI, `/larva-model-map` opens the profile selector. `/larva-model-map --status` reports the active profile and generation without changing them; outside the TUI, no argument also means inspection. `/larva-model-map <profile|default>` changes the profile, so `/larva-model-map status` still selects `model-map.status.json`. Lookup uses the exact `models` key first, then the longest matching prefix, then the literal route. Applying a profile changes model and thinking as a pair. If applying fails, the profile generation stays unchanged. A verified rollback reports failure; an unverified rollback raises `LARVA_ROUTE_UNCERTAIN` and requires manual `/model` or `/larva-persona` reconciliation.

The change is deliberately partial across children. Starting children that have not passed the pre-prompt route fence verify the new profile before accepting the prompt. Accepted children, including those paused in `awaiting_input`, keep their verified route until the entire run settles. This includes internal callback continuations and turns started by a `larva_subagent_send` reply. Later spawns and resumes verify the new profile. The command reports `fenced_for_startup`, `in_flight_until_run_settles`, `ended_during_switch`, and `failed` counts.
