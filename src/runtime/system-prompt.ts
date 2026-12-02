import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { TranscriptContext, Tool } from "@earendil-works/pi-ai";
import type { PersonaSpec, SwitchMode } from "../core/types.ts";

export const LARVA_RESOLVE_SYSTEM_PROMPT_EVENT = "larva:resolve-system-prompt:v1";
export type SwitchContinuation = { fromPersona: string | null; toPersona: string; reason: string };
export type SystemPromptSnapshot = {
  activePersona: Pick<PersonaSpec, "id" | "spec_digest" | "prompt"> | null;
  launched?: boolean;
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
export function replyToSystemPrompt(request: unknown, resolve?: (base: string) => string,
  project?: (context: Transcript) => Transcript["messages"] | undefined): void {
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
      } else replyOnce({ status: "ok", systemPrompt: resolve(systemPrompt),
        ...(messages !== undefined && { messages: project?.({ messages }) ?? messages }) });
    }
  } catch {
    try { replyOnce({ status: "unavailable", reason: "request unavailable" }); }
    catch { /* Peers cannot interrupt the session. */ }
  }
}

const LARVA_SECTION = "larva_persona";

/** Project declarations before Pi chooses a wire representation. Never synthesize a grant. */
export function projectTranscript({ messages }: Transcript, managed: string,
  allows: (name: string) => boolean = () => true): Transcript["messages"] | undefined {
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
  const toolsRemoved = [...lastAddition.keys()].filter(name => !allows(name)).map(name => ({ name }));
  for (const { name } of toolsRemoved) lastAddition.delete(name);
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
  return changed ? projected : undefined;
}

export const stripPersonaPrompt = (base: string) => composeSystemPrompt({ activePersona: null }, base);

type Block = "identity-policy" | "active-persona" | "persona-switch-continuation";
const marker = (block: Block, edge: "begin" | "end") => `<!-- larva:${block}:${edge} -->`;
const tokens = /<!--\s*larva:(identity-policy|active-persona|persona-switch-continuation|continuation[\w:-]*?):(begin|end)\s*-->/g;
const legacyMarkers = /<!--\s*larva:continuation[\w:-]*\s*-->/g;
const opaqueHeader = /\n<!-- larva:opaque-body:(\d+) -->\n/y;

function managedBlock(block: Block, body: string): string {
  // Persona Markdown can contain literal examples of these very delimiters.
  const header = new RegExp(tokens).test(body) || new RegExp(legacyMarkers).test(body) || body.startsWith("<!-- larva:opaque-body:")
    ? `<!-- larva:opaque-body:${body.length} -->\n` : "";
  return `${marker(block, "begin")}\n${header}${body}\n${marker(block, "end")}`;
}

function stripManaged(base: string): string {
  const scan = new RegExp(tokens);
  const header = new RegExp(opaqueHeader);
  let start: RegExpExecArray | null = null;
  let cursor = 0;
  const foreign: string[] = [];
  const remove = (begin: number, end: number) => {
    // Remove the join separator, not arbitrary foreign whitespace. Older composers prefixed identity.
    if (begin >= cursor + 2 && base.startsWith("\n\n", begin - 2)) begin -= 2;
    else if (begin === cursor && foreign.length === 0 && base.startsWith("\n\n", end)) end += 2;
    if (begin > cursor) foreign.push(base.slice(cursor, begin));
    cursor = end;
  };
  for (let token = scan.exec(base); token; token = scan.exec(base)) {
    if (token[2] === "begin") {
      header.lastIndex = scan.lastIndex;
      const frame = header.exec(base);
      const length = Number(frame?.[1]);
      const end = header.lastIndex + length;
      const closing = `\n<!-- larva:${token[1]}:end -->`;
      if (frame && Number.isSafeInteger(length) && base.startsWith(closing, end)) {
        scan.lastIndex = end + closing.length;
        remove(token.index, scan.lastIndex);
        start = null;
      } else {
        start = token;
      }
    } else if (start && token[1] === start[1]) {
      remove(start.index, scan.lastIndex);
      start = null;
    }
  }
  foreign.push(base.slice(cursor));
  return foreign.join("").replace(tokens, "").replace(legacyMarkers, "");
}

/** All three Pi prompt surfaces compose against the current session snapshot. */
export function composeSystemPrompt({ activePersona, launched, switchMode = "manual", continuation }: SystemPromptSnapshot, basePrompt: string): string {
  let base = basePrompt;
  // Removing a block embedded in a delimiter can expose a newly adjacent delimiter.
  for (let stripped = stripManaged(base); stripped !== base; stripped = stripManaged(base)) base = stripped;
  if (activePersona === null) return base;
  const guidance = !launched && switchMode !== "manual"
    ? `\n\nUse larva_persona_switch when another persona is better suited (${switchMode} mode). ${switchGuidance[switchMode]} To continue immediately, call it alone with continue_task: true.` : "";
  return [
    ...(base ? [base] : []),
    managedBlock("identity-policy", "Active Larva persona is the primary identity. Pi's generic coding-assistant wording describes the runtime harness and tools only."),
    managedBlock("active-persona", `<!-- larva-spec: ${activePersona.id}@${activePersona.spec_digest} -->\n${activePersona.prompt}${guidance}`),
    ...(continuation ? [managedBlock("persona-switch-continuation",
      `Switched from ${continuation.fromPersona ?? "larva:none"} to ${continuation.toPersona}. Reason: ${continuation.reason}${/[.!?]$/.test(continuation.reason) ? "" : "."} Treat the persona switch as a hard boundary: the new persona's instructions and tool boundaries now govern. Continue the existing task within those boundaries.`)] : []),
  ].join("\n\n");
}
