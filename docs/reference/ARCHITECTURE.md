# Larva 0.9 architecture

Larva is a persona image store and a Pi process and context supervisor. It manages in-process persona selection and turn-scoped leases in native Pi, and supervises isolated Pi children from native Pi or an external MCP host. The [architecture specification](../../design/larva-0.9-architecture.md) is binding.

## One filesystem root

An unset or empty `LARVA_HOME` means `$HOME/.larva`. A non-empty value must be a normalized absolute path without NUL bytes; invalid input fails with `LARVA_CONFIG_INVALID` rather than silently using the default.

| Path relative to `LARVA_HOME` | Purpose |
| --- | --- |
| `personas/` | One `<id>.md` or `<id>.json` definition per persona |
| `config.json` | Optional closed runtime configuration |
| `model-map.json`, `model-map.<profile>.json` | Optional route maps; named profiles use lowercase alphanumeric and hyphen names, excluding `default` |
| `state/sessions/` | Child Pi `.jsonl` transcripts and exclusive `.jsonl.lock/` leases |
| `state/artifacts/` | Full text for oversized child results |
| `state/capsules/` | Ephemeral child-specific Pi agent configuration |

Managed state directories use mode `0700`; full output artifacts use mode `0600`.

## One canonical persona

A [PersonaSpec](../../contracts/persona_spec.schema.json) contains `id`, `description`, `prompt`, `model`, `thinking`, `can_spawn`, `tools`, and computed `spec_digest`. The input object is closed, all strings must be well-formed UTF-16, and IDs are lowercase ASCII kebab-case. Description and prompt normalize CRLF/CR to LF, trim surrounding whitespace, and must remain nonempty. The model is a literal `<provider>/<model_id>` route; static validation checks syntax, not installation or credentials.

`thinking` defaults to `medium` and accepts `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. `can_spawn` defaults to `false`; it accepts a boolean or an array of 1–100 unique persona IDs. The closed `tools` object defaults to empty `allow` and `deny` arrays and accepts optional `expose` starting in `0.13.0`. All three use the same pattern grammar (`^[^\s*]+\*?$`): an exact whitespace-free name or a nonempty prefix followed by one `*`. Bare `*`, internal wildcards, empty entries, and duplicates within an array are invalid. Overlap between arrays is allowed; `expose` cannot override a denial.

Markdown puts the prompt in the body and the other authored fields in YAML frontmatter. Frontmatter accepts YAML 1.2 Core/JSON values; directives, anchors, aliases, tags outside that schema, merge keys, duplicate map keys, and `spec_digest` are rejected. JSON puts the prompt in a field and may include a digest, which must match the computed value. For any named input, the filename stem must be a valid persona ID; it supplies an omitted Markdown `id`, and any explicit `id` must match it. Standard input requires an explicit `id`; leading `{` after whitespace selects JSON, otherwise Markdown is expected.

Equivalent Markdown and JSON normalize to the same object and `sha256:<64-hex>` digest. The digest covers compact key-sorted UTF-8 JSON of the canonical fields other than the digest, after defaults and lexicographic sorting (UTF-16 code-unit order) of the tool arrays and any spawn allowlist. Omitted and empty `expose` are both omitted from the canonical object, preserving the exact `0.12.0` digest. Nonempty `expose` is sorted and included in the digest. Coexisting `.md` and `.json` for an ID are a conflict, not two variants.

Human `larva persona get` and `larva persona list --full` append `; exposed: <list>` to the tools line only when `expose` is nonempty. Full JSON output retains the canonical `PersonaSpec`; summary output omits `tools` in both formats.

## Native Pi tool declaration

`tools.expose` requests upfront declaration of matching registered `deferred` or `codemode` tools, not execution permission. Persona allow, deny, and structural restrictions still narrow the target, and Pi retains host admission. A candidate schema must pass recursive cycle and depth checks (maximum `64`); property keys must match `/^[a-zA-Z0-9_.-]{1,64}$/` outside literal subtrees.

Larva derives `exposed = visible \ baseline` from host-admitted active tools. It retains the existing `{ baseline, visible }` persistence and reload schema; unregistered baseline names stay in `baseline`, and transient `retiredExposed` keeps delayed native replay from turning old exposure-only tools into manual selections.

The [native Pi switch lifecycle](PI_AGENT_PERSONA_SWITCH_POLICY.md#tool-pre-exposure) defines the `open | frozen` phase, the shared `10,000 ms` pre-snapshot wait, and failure-only sanitized warnings. `before_provider_request` fences stale declarations and callable authority, `cache_warming_decision` requests a stop on name-set or managed-prompt drift, and `larva:resolve-system-prompt:v1` reads the committed view without waiting or activating tools.

## Store and runtime ownership

- The store reads persona files in-process. Persona input and installed definitions are limited to 1 MiB per persona. Exact reads inspect only the target ID's two possible files. Listing ignores dotfiles, sorts valid records by ID, and omits invalid or conflicted definitions while recording bounded diagnostics for `larva doctor`.
- `put` validates all incoming definitions before writing. Each persona commits by atomic rename of a hidden staging file, then removes the other format. A pruned directory import removes unlisted personas only after all incoming commits. A partial I/O failure reports `LARVA_STORE_WRITE_FAILED` with `committed_ids`, `pruned_ids`, and `failed_id`. `rm` checks that all targets exist before unlinking either format. Both writes can repair a dual-format conflict.
- Native Pi owns active identity and model state. See [persona switching](PI_AGENT_PERSONA_SWITCH_POLICY.md) for temporary leases and persistent selection. A single idempotent prompt composer replaces Larva identity and persona blocks across hooks and the peer prompt event.
- The supervisor owns child processes, capsules, transcript leases, deadlines, and terminal output. An accepted run has passed route and prompt checks; it is not a completion receipt. `SubagentSupervisor` also owns validation, per-run deduplication, session binding, and the reload queue for [child usage attribution](PI_EXTENSION_ASYNC_SUBAGENTS.md#usage-attribution). The native extension forwards these usage records to Pi without adding messages to model context. See [asynchronous subagents](PI_EXTENSION_ASYNC_SUBAGENTS.md).

The [runtime-state events](INTERFACES.md#runtime-state-events) combine `SessionContext`'s effective persona, lease and route with the supervisor's session-scoped run and callback counts. The native extension owns responder availability across reload and shutdown; this is a read-only view, not another state store.

`RunOutbox` retains replay metadata for 25 completed epochs, not file access rights. Files under `state/artifacts/` live until disk retention (`larva gc`) removes them. Parents can [read a recorded artifact path](INTERFACES.md#reading-terminal-output-artifacts) even after its epoch leaves the outbox.

## Distribution

The root `pi-larva` package builds independent ESM bundles without shared chunks or runtime npm dependencies. `dist/pi-extension.js` is the Pi-loadable extension and the only bundle that imports Pi TUI. `dist/cli.mjs` and `dist/mcp-server.mjs` are headless, and `dist/child-rpc-preload.mjs` bridges child output. The Codex plugin ships its own MCP server and sibling runtime bundles in `plugins/codex/dist/`.

The `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui` `devDependencies` are pinned to `1.8.0` for reproducible builds, not to restrict installed Pi versions. At runtime, the native extension checks `typeof pi.appendUsage === "function"`; it skips usage recording when that capability is absent and does not gate on a version string.
