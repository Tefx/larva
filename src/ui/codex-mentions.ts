import { readFileSync } from "node:fs";
import { isValidPersonaId } from "../core/predicates.ts";
import type { SearchMentionsToolInput, SearchMentionsToolOutput } from "../core/types.ts";
import type { PersonaStore } from "../store/persona-store.ts";

declare const __LARVA_CODEX_SKILL__: string;

export const CODEX_PERSONA_URI_TEMPLATE = "larva://personas/{persona_id}";

export function personaResourceUri(id: string): string {
  return `larva://personas/${encodeURIComponent(id)}`;
}

export function parsePersonaResourceUri(uri: string): string | undefined {
  const prefix = "larva://personas/";
  const id = uri.startsWith(prefix) ? uri.slice(prefix.length) : undefined;
  return isValidPersonaId(id) ? id : undefined;
}

export async function buildSearchMentionsOutput(
  personas: PersonaStore, input: SearchMentionsToolInput,
): Promise<SearchMentionsToolOutput> {
  const text = input.query.trim().toLowerCase();
  const query = /^@(?:larva(?: subagents)?|persona)$/.test(text) ? "" : text.replace(/^(?:@?(?:larva|persona):|@)/, "");
  const items = (await personas.list({ query, limit: input.preload ? 200 : 30 })).map(persona => {
    const title = `@larva:${persona.id}`;
    return {
      type: "resource_link" as const,
      uri: personaResourceUri(persona.id),
      name: persona.id,
      title,
      searchTerms: [persona.id, title, persona.description, persona.model],
      description: persona.description,
      mimeType: "text/markdown" as const,
    };
  });
  return { items };
}

// esbuild embeds the Markdown; the source module reads it once at import time.
export const CODEX_INITIALIZE_INSTRUCTIONS = typeof __LARVA_CODEX_SKILL__ === "string"
  ? __LARVA_CODEX_SKILL__
  : readFileSync(new URL("../../plugins/codex/skills/larva-subagent/SKILL.md", import.meta.url), "utf8");
