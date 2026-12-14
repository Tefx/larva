import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { TranscriptContext, Tool } from "@earendil-works/pi-ai";
import type { PersonaSpec, SwitchMode } from "../core/types.ts";

export const LARVA_RESOLVE_SYSTEM_PROMPT_EVENT = "larva:resolve-system-prompt:v1";
export type SwitchContinuation = { fromPersona: string | null; toPersona: string; reason: string };
export type SystemPromptSnapshot = {
  activePersona: Pick<PersonaSpec, "id" | "spec_digest" | "prompt"> | null;
  launched?: boolean;
  tools?: ReadonlySet<string>;
  switchMode?: SwitchMode;
  continuation?: SwitchContinuation;
};

const switchGuidance = {
  confirm: "Switches require user confirmation in the TUI.",
  auto: "Switches borrow the target persona for the turn, then restore the origin.",
  free: "Switches persist until another persona is selected.",
};
export type ResolveSystemPromptResult =
  | { status: "ok"; systemPrompt: string; messages?: Transcript["messages"] }
  | { status: "unavailable"; reason: string };

// Pi's extension event can still carry host messages that convertToLlm will drop.
type Transcript = { messages: (TranscriptContext["messages"][number] | AgentMessage)[] };
type PromptRequest = { systemPrompt: string; messages?: Transcript["messages"] };
export function replyToSystemPrompt(request: unknown, resolve?: (base: string, declared?: ReadonlySet<string>) => string,
  project?: (context: Transcript) => ReturnType<typeof projectTranscript>): void {
  if (typeof request !== "object" || request === null || !("reply" in request) || typeof request.reply !== "function") return;
  const { reply } = request;
  let replied = false;
  const replyOnce = (result: ResolveSystemPromptResult) => {
    if (replied) return;
    replied = true;
    reply.call(request, result);
  };
  try {
    if (!resolve) replyOnce({ status: "unavailable", reason: "not ready" });
    else if (!("scope" in request) || request.scope !== "main" || !("systemPrompt" in request) || typeof request.systemPrompt !== "string") {
      replyOnce({ status: "unavailable", reason: "invalid request" });
    } else {
      const { systemPrompt, messages } = request as PromptRequest;
      if (messages !== undefined && (!Array.isArray(messages) || messages.some(message =>
          !message || typeof message !== "object" || typeof message.role !== "string"))) {
        replyOnce({ status: "unavailable", reason: "invalid request" });
      } else {
        const projected = messages && project?.({ messages });
        replyOnce({ status: "ok", systemPrompt: resolve(systemPrompt, projected?.declared),
          ...(messages !== undefined && { messages: projected?.messages ?? messages }) });
      }
    }
  } catch {
    try { replyOnce({ status: "unavailable", reason: "request unavailable" }); }
    catch { /* Peers cannot interrupt the session. */ }
  }
}

const LARVA_SECTION = "larva_persona";

/** Project declarations before Pi chooses a wire representation. Never synthesize a grant. */
export function projectTranscript({ messages }: Transcript, visible: ReadonlySet<string> | undefined,
  compose: (declared: ReadonlySet<string>) => string) {
  const lastAddition = new Map<string, Tool>();
  const nativeSections = new Set<string>();
  let sectionAnchor = 0;
  for (const [index, message] of messages.entries()) {
    if (message.role !== "system") continue;
    for (const { name } of message.toolsRemoved ?? []) lastAddition.delete(name);
    for (const tool of message.toolsAdded ?? []) lastAddition.set(tool.name, tool);
    for (const [name, value] of Object.entries(message.sections ?? {})) {
      if (name === LARVA_SECTION) continue;
      if (value === null) nativeSections.delete(name);
      else if (!nativeSections.has(name)) { nativeSections.add(name); sectionAnchor = index; }
    }
  }
  const toolsRemoved = [...lastAddition.keys()].filter(name => !visible?.has(name)).map(name => ({ name }));
  for (const { name } of toolsRemoved) lastAddition.delete(name);
  // A late grant or hidden declaration is not a tool in this request.
  const declared = new Set(lastAddition.keys());
  const managed = compose(declared);
  // Walk backwards so even duplicate additions sharing one object retain only the final occurrence.
  let changed = false;
  const projected = messages.slice();
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== "system") continue;
    const entries = Object.entries(message.sections ?? {});
    const sections = entries.filter(([name]) => name !== LARVA_SECTION)
      .map(([name, value]) => [name, typeof value === "string" ? stripPersonaPrompt(value) : value] as const);
    if (managed && index === sectionAnchor) sections.push([LARVA_SECTION, managed]);
    const sectionsChanged = sections.length !== entries.length || sections.some(([name, value], i) =>
      entries[i][0] !== name || entries[i][1] !== value);
    const content = typeof message.content === "string" ? stripPersonaPrompt(message.content) : message.content.map(part => {
      const text = stripPersonaPrompt(part.text);
      return text === part.text ? part : { ...part, text };
    });
    const added = message.toolsAdded?.slice().reverse().filter(tool => {
      if (lastAddition.get(tool.name) !== tool) return false;
      lastAddition.delete(tool.name);
      return true;
    }).reverse();
    const toolsChanged = added?.length !== message.toolsAdded?.length;
    const contentChanged = typeof content === "string" ? content !== message.content
      : content.some((part, i) => part !== message.content[i]);
    if (!sectionsChanged && !toolsChanged && !contentChanged) continue;
    changed = true;
    const next = { ...message, content, ...(sectionsChanged && { sections: Object.fromEntries(sections) }) };
    if (toolsChanged) {
      if (added?.length) next.toolsAdded = added;
      else delete next.toolsAdded;
    }
    projected[index] = next;
  }
  if (managed && messages[0]?.role !== "system") {
    projected.unshift({ role: "system", content: "", timestamp: 0,
      ...(sectionAnchor === 0 && { sections: { [LARVA_SECTION]: managed } }) });
    changed = true;
  }
  if (toolsRemoved.length) {
    projected.push({ role: "system", content: "", toolsRemoved, timestamp: messages.at(-1)?.timestamp ?? 0 });
    changed = true;
  }
  return { managed, declared, messages: changed ? projected : undefined };
}

type Block = "identity-policy" | "active-persona" | "persona-switch-continuation";
const blocks = /^<!-- larva:(identity-policy|active-persona|persona-switch-continuation):begin -->\n[\s\S]*?\n<!-- larva:\1:end -->$/gm;

function stripPersonaPrompt(base: string): string {
  let cursor = 0;
  const foreign: string[] = [];
  for (const match of base.matchAll(blocks)) {
    let begin = match.index;
    let end = begin + match[0].length;
    // Remove a join separator, preserving whitespace in the native prompt.
    if (begin >= cursor + 2 && base.startsWith("\n\n", begin - 2)) begin -= 2;
    else if (begin === cursor && !foreign.length && base.startsWith("\n\n", end)) end += 2;
    if (begin > cursor) foreign.push(base.slice(cursor, begin));
    cursor = end;
  }
  return foreign.length ? foreign.join("") + base.slice(cursor) : base.slice(cursor);
}

function renderBlock(block: Block, body: string): string {
  // Only standalone canonical delimiter lines are structural. Indent literal examples.
  const text = body.replace(/^<!-- larva:(?:identity-policy|active-persona|persona-switch-continuation):(?:begin|end) -->$/gm, " $&");
  return `<!-- larva:${block}:begin -->\n${text}\n<!-- larva:${block}:end -->`;
}

export function composeSystemPrompt({ activePersona, launched, tools, switchMode = "manual", continuation }: SystemPromptSnapshot, basePrompt: string): string {
  const base = stripPersonaPrompt(basePrompt);
  if (activePersona === null) return base;
  const guidance = [
    !launched && switchMode !== "manual" && tools?.has("larva_persona_switch")
      ? `larva_persona_switch changes your active role (${switchMode} mode). ${switchGuidance[switchMode]} To continue immediately, call it alone with continue_task: true.` : "",
    tools?.has("larva_subagent") ? "larva_subagent delegates a bounded task without changing your active role." : "",
  ].filter(Boolean).join(" ");
  return [
    ...(base ? [base] : []),
    renderBlock("identity-policy", "Active Larva persona is the primary identity. Pi's generic coding-assistant wording describes the runtime harness and tools only."),
    renderBlock("active-persona", `<!-- larva-spec: ${activePersona.id}@${activePersona.spec_digest} -->\n${activePersona.prompt}${guidance ? `\n\n${guidance}` : ""}`),
    ...(continuation ? [renderBlock("persona-switch-continuation",
      `Switched from ${continuation.fromPersona ?? "larva:none"} to ${continuation.toPersona}. Reason: ${continuation.reason}${/[.!?]$/.test(continuation.reason) ? "" : "."} Treat the persona switch as a hard boundary: the new persona's instructions and tool boundaries now govern. Continue the existing task within those boundaries.`)] : []),
  ].join("\n\n");
}
