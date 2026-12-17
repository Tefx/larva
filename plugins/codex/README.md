# Larva Subagents for Codex

Larva Subagents 0.11.0 runs Persona-bound Pi child sessions from Codex. Use Codex's native tools for ordinary work. Type `@larva:` in the composer to select an exact persona, or use `@larva` to ask Codex to discover one.

Install **Larva Subagents** from the Larva marketplace. The plugin runs the bundled MCP server with Node and uses an installed Pi CLI; it does not require a global `pi-larva` installation. Configure the persona store with `LARVA_HOME` and, if needed, point `LARVA_PI_CLI_SCRIPT` at the Pi CLI. For a source checkout, run `npm ci` and `npm run build` before installing the local plugin.

Open **Larva Subagents** from the thread to inspect active, recent, or recorded sessions. Spawn and wait cards follow the original run, even if its session is later resumed. Closing a view does not cancel a child. See [the skill](skills/larva-subagent/SKILL.md) for workspace selection and delegation rules.

In Codex, inspect progress reports and actionable **Notice** entries in the Timeline or in `RunSnapshot.interactions` returned by status or wait. The Timeline shows the sender direction, timestamp, and redacted message preview. These are the latest 25 interactions per run, not a complete transcript or a push channel.

Launched Pi children can use `larva_parent` to `report` progress silently, `notify` the immediate parent without pausing, or `ask` for a reply. This is a child tool, not a Codex tool. Native Pi can wake its parent model on a notice, question, or result; MCP does not wake Codex. Only a confirmed `ask` parks the child and appears as **Pending input**; `notify` does not make wait return early. Use `larva_subagent_send` to reply to a paused child.

Both hosts default the soft stall warning to half the hard silence deadline (30 minutes of 60). Bounded child `bash` and subagent `wait` calls can defer an inherited soft warning without extending the hard deadline.
