import { LarvaError } from "./errors.ts";
import { isPlainObject } from "./predicates.ts";
import type { EffectiveCanSpawn, PersonaSpec, SwitchMode, ToolPolicy, ToolPolicyDecision } from "./types.ts";

export const SPAWN_TOOLS: ReadonlySet<string> = new Set([
  "larva_subagent",
  "larva_subagent_send",
  "larva_subagent_wait",
  "larva_subagent_status",
  "larva_subagent_activity",
  "larva_subagent_cancel",
]);

export type NativeToolPolicy = {
  activePersona: Pick<PersonaSpec, "tools"> | null;
  isLaunchedChild: boolean;
  switchMode: SwitchMode;
  effectiveCanSpawn: EffectiveCanSpawn;
};

function patternPrefix(pattern: string): string | undefined {
  return pattern.endsWith("*") ? pattern.slice(0, -1) : undefined;
}

function matchesAny(tool: string, patterns: readonly string[]): boolean {
  return patterns.some(pattern => {
    const prefix = patternPrefix(pattern);
    return prefix === undefined ? tool === pattern : tool.startsWith(prefix);
  });
}

function denial(tool: string, context: NativeToolPolicy): LarvaError | undefined {
  const policy = context.activePersona?.tools;
  const childUplink = tool === "larva_parent" && context.isLaunchedChild;
  if (policy && ((!childUplink && policy.allow.length > 0 && !matchesAny(tool, policy.allow))
      || matchesAny(tool, policy.deny))) {
    return new LarvaError("LARVA_TOOL_DENIED", "The active persona's policy does not allow this tool.");
  }
  if (tool === "larva_parent" && !context.isLaunchedChild) {
    return new LarvaError("LARVA_TOOL_DENIED", "The parent tool is available only in Larva-launched child sessions.");
  }
  if (tool === "larva_persona_switch" && (context.isLaunchedChild || context.switchMode === "manual")) {
    return new LarvaError("LARVA_TOOL_DENIED", "Autonomous persona switching is disabled in this session.");
  }
  if (context.effectiveCanSpawn === false && SPAWN_TOOLS.has(tool)) {
    if (!context.isLaunchedChild && context.activePersona === null) {
      return new LarvaError("LARVA_NO_ACTIVE_PERSONA", "Select an active persona before using subagent tools.");
    }
    return new LarvaError("LARVA_SPAWN_NOT_ALLOWED", "Subagent tools are disabled in this session.");
  }
  return undefined;
}

export function composeToolPolicy(baseline: readonly string[], context: NativeToolPolicy): string[] {
  return baseline.filter(tool => denial(tool, context) === undefined);
}

export function evaluateToolInvocation(
  tool: string,
  baseline: readonly string[],
  context: NativeToolPolicy,
): ToolPolicyDecision {
  if (!baseline.includes(tool)) {
    return { action: "deny", error: new LarvaError("LARVA_TOOL_DENIED", "This tool is not in the session baseline.") };
  }
  const error = denial(tool, context);
  return error ? { action: "deny", error } : { action: "allow" };
}

const propertyName = /^[a-zA-Z0-9_.-]{1,64}$/;
const literalKeywords = new Set(["const", "enum", "default", "examples"]);
const schemaMapKeywords = new Set(["$defs", "definitions", "patternProperties", "dependentSchemas", "dependencies"]);
type SchemaPosition = "schema" | "literal" | "properties" | "schema-map";

export function isDeclarableToolSchema(schema: unknown): boolean {
  // Track the current path only: shared, acyclic subschemas are valid.
  const ancestors = new Set<object>();
  const visit = (value: unknown, depth: number, position: SchemaPosition): boolean => {
    if (depth > 64) return false;
    if (value === null || typeof value !== "object") return true;
    if (ancestors.has(value)) return false;
    ancestors.add(value);
    const valid = Object.entries(value).every(([key, child]: [string, unknown]) => {
      if (position === "literal") return visit(child, depth + 1, "literal");
      if (position === "properties" && !propertyName.test(key)) return false;
      // Names in schema maps are not keywords (e.g. a property named "default").
      if (position !== "schema") return visit(child, depth + 1, "schema");
      if (literalKeywords.has(key)) return visit(child, depth + 1, "literal");
      if (key === "properties" && isPlainObject(child)) return visit(child, depth + 1, "properties");
      if (schemaMapKeywords.has(key) && isPlainObject(child)) return visit(child, depth + 1, "schema-map");
      return visit(child, depth + 1, "schema");
    });
    ancestors.delete(value);
    return valid;
  };
  return visit(schema, 0, "schema");
}

export type RegisteredToolDescriptor = { name: string; exposure?: unknown; parameters?: unknown };

/** Eligible requests are in registry order; the target keeps registered baseline names first. */
export function selectExposedTools(
  registered: readonly RegisteredToolDescriptor[],
  baseline: readonly string[],
  context: NativeToolPolicy,
): { eligibleExposed: string[]; activeNames: string[] } {
  const expose = context.activePersona?.tools.expose;
  const candidates = new Set<string>();
  const registeredNames = new Set<string>();
  for (const { name, exposure, parameters } of registered) {
    registeredNames.add(name);
    if (expose?.length && (exposure === "deferred" || exposure === "codemode")
        && matchesAny(name, expose) && isDeclarableToolSchema(parameters)) candidates.add(name);
  }
  const eligibleExposed = composeToolPolicy([...candidates], context);
  const target = new Set([...baseline.filter(name => registeredNames.has(name)), ...eligibleExposed]);
  return { eligibleExposed, activeNames: composeToolPolicy([...target], context) };
}

/** The intersection of two prefix domains is the narrower one, if they overlap. */
function intersectPrefixes(left: string, right: string): string | undefined {
  if (left.startsWith(right)) return left;
  if (right.startsWith(left)) return right;
  return undefined;
}

/** Readiness selection only; promotion must subsequently match the live registry. */
export function selectPendingNamespacesForExpose(namespaces: readonly string[], policy: ToolPolicy): string[] {
  const { expose, allow, deny } = policy;
  if (!expose?.length) return [];
  const whollyDenied = (domain: string) => deny.some(pattern => {
    const prefix = patternPrefix(pattern);
    return prefix !== undefined && domain.startsWith(prefix);
  });
  return namespaces.filter(ns => {
    if (!ns.length) return false;
    const namespacePrefix = `${ns}__`;
    return expose.some(pattern => {
      const prefix = patternPrefix(pattern);
      if (prefix === undefined) {
        return ((pattern.startsWith(namespacePrefix) && pattern.length > namespacePrefix.length)
          || (ns.length > 40 && pattern.startsWith("mcp__")))
          && (!allow.length || matchesAny(pattern, allow)) && !matchesAny(pattern, deny);
      }
      const overlap = intersectPrefixes(prefix, namespacePrefix);
      if (overlap === undefined && !(ns.length > 40 && intersectPrefixes(prefix, "mcp__") !== undefined)) return false;
      const domain = overlap ?? (prefix.length >= namespacePrefix.length ? prefix : namespacePrefix);
      return !whollyDenied(domain) && (!allow.length || allow.some(pattern => {
        const allowedPrefix = patternPrefix(pattern);
        if (allowedPrefix === undefined) return pattern.startsWith(domain) && !matchesAny(pattern, deny);
        const allowedDomain = intersectPrefixes(domain, allowedPrefix);
        return allowedDomain !== undefined && !whollyDenied(allowedDomain);
      }));
    });
  });
}
