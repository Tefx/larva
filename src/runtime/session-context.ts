import { isLarvaError, LarvaError, toErrorEnvelope, type ErrorInfo } from "../core/errors.ts";
import { isValidProfileName, resolveModelRoute } from "../core/model-map.ts";
import { isPlainObject, isRecord, isThinkingLevel, isValidPersonaId } from "../core/predicates.ts";
import type {
  LarvaConfig, ModelMapDoc, ModelMapEntry, PersonaLease, PersonaSpec, PersonaSwitchToolInput, SwitchMode, ThinkingLevel,
} from "../core/types.ts";
import type { PersonaStore } from "../store/persona-store.ts";
import {
  assertSoloCall, confirmSwitch, larva_persona_switch, PERSONA_SWITCH_AUDIT, PersonaLeaseState,
  type Continuation, type PersonaSwitchContext, type PersonaSwitchOutcome,
} from "./persona-lease.ts";
import { composeSystemPrompt, projectTranscript, replyToSystemPrompt, type SwitchContinuation } from "./system-prompt.ts";

const PERSONA_COMMIT = "larva-active-persona-commit";
const MODE_OVERRIDE = "larva-agent-persona-switch-mode";
const ROUTE_ATTRIBUTION = "larva-native-route-attribution";

type Awaitable<T> = T | Promise<T>;
export type NativeRoute = { model: ModelMapEntry | null; thinking: ThinkingLevel; reasoning?: boolean };
export type TreeRouteChange = {
  from_persona_id: string | null; to_persona_id: string | null; from_route: NativeRoute; to_route: NativeRoute;
};
type StartupOverrides = { model?: boolean; thinking?: boolean };
type RouteTarget = Partial<NativeRoute> & { preserveThinking?: ThinkingLevel };
export type ModelMapProfile = { name: string; generation: number; map?: ModelMapDoc };
export type ChildProfileReport = Record<
  "fenced_for_startup" | "in_flight_until_run_settles" | "ended_during_switch" | "failed", number
>;
export type ModelMapOutcome =
  | { status: "inspect"; profile: string; generation: number }
  | { status: "switched"; profile: string; generation: number; children?: ChildProfileReport; child_notification_error?: ErrorInfo }
  | { status: "failed" | "route_uncertain"; profile: string; generation: number; error: ErrorInfo };
export type TurnSettlement =
  | { status: "settled" }
  | { status: "continue"; continuation: Continuation }
  | { status: "restore_failed" | "route_uncertain"; error: ErrorInfo };

export type SessionAdapter = {
  /** Return the actual Pi state, including any native model or thinking changes. */
  readRoute: () => NativeRoute;
  /** Reject or return false if Pi cannot apply the exact model (including a null model). */
  setModel: (model: ModelMapEntry | null) => Awaitable<boolean>;
  setThinking: (thinking: ThinkingLevel) => Awaitable<void>;
  /** Atomic append: a throw means no entry was committed. */
  appendEntry: (customType: string, data: Record<string, unknown>) => void;
  /** Adapt to Pi's UI notification or structured RPC status surface. */
  report: (event: { action: string; data: unknown }) => void;
  readHistory?: () => readonly unknown[];
  readBranch?: () => readonly unknown[];
};

type SessionOptions = {
  personas: Pick<PersonaStore, "get" | "list">;
  /** Use core loadModelMap with the host's contained reader. Missing default is literal routing. */
  loadProfile: (name: string) => Promise<ModelMapDoc | undefined>;
  adapter: SessionAdapter;
  flags?: { persona?: string; mode?: string; native?: StartupOverrides };
  env?: Partial<Pick<NodeJS.ProcessEnv, "LARVA_PI_LAUNCHED" | "LARVA_PI_INITIAL_PERSONA_ID" | "LARVA_PI_MODEL_MAP_PROFILE">>;
};

type ReloadError = Pick<LarvaError, "code" | "message" | "details" | "exitCode">;
// A failed restore can remain latched after a separately unverified route is reconciled.
type SessionFault = { kind: "restore_failed"; error: LarvaError }
  | { kind: "route_uncertain"; error: LarvaError; restoreFailed?: LarvaError };

type ModeOverride = SwitchMode | "lost-reload";
type ForkMode = { fork: "explicit" | "config"; mode: SwitchMode };

export type SessionReloadSnapshot = {
  schema_version: 1;
  activePersona: PersonaSpec | null;
  config?: LarvaConfig;
  flags?: SessionOptions["flags"];
  modeOverride?: ModeOverride;
  effectiveSwitchMode: SwitchMode;
  lease: PersonaLease | null;
  autonomousChain: number;
  profile: ModelMapProfile & { error?: ReloadError };
  startupWarning?: ErrorInfo;
  restoreFailed?: ReloadError;
  routeUncertain?: ReloadError;
};

type SessionProjectionSource = Pick<SessionReloadSnapshot, "activePersona" | "lease" | "profile">;
function sessionProjection({ activePersona, lease, profile }: SessionProjectionSource, switchMode: SwitchMode,
  routeUncertain: boolean, restoreFailed: boolean) {
  return { activePersona: activePersona && { id: activePersona.id, specDigest: activePersona.spec_digest },
    lease: lease && { originPersonaId: lease.origin_persona_id }, modelMapProfile: { name: profile.name, generation: profile.generation },
    switchMode, routeUncertain, restoreFailed };
}

export function reloadSessionProjection(snapshot: SessionReloadSnapshot, child: boolean) {
  // A handover exported before effectiveSwitchMode existed can only supply the previous precedence inputs.
  const mode = child || snapshot.modeOverride === "lost-reload" ? "manual"
    : snapshot.effectiveSwitchMode ?? snapshot.modeOverride ?? snapshot.config?.switch_mode ?? "confirm";
  return sessionProjection(snapshot, mode, !!snapshot.routeUncertain, !!snapshot.restoreFailed);
}

function snapshotError(error: LarvaError | undefined): ReloadError | undefined {
  return error && { code: error.code, message: error.message, details: error.details, exitCode: error.exitCode };
}

function reloadError(error: ReloadError | undefined): LarvaError | undefined {
  return error && new LarvaError(error.code, error.message, error.details, error.exitCode);
}

function isSwitchMode(value: unknown): value is SwitchMode {
  return value === "manual" || value === "confirm" || value === "auto" || value === "free";
}

export function entryData(entry: unknown, customType: string): Record<string, unknown> | undefined {
  if (isRecord(entry) && entry.type === "custom" && entry.customType === customType && isPlainObject(entry.data)) return entry.data;
}

function recordedMode(history: readonly unknown[]): SwitchMode | undefined {
  for (let i = history.length - 1; i >= 0; i--) {
    const mode = entryData(history[i], MODE_OVERRIDE)?.mode;
    if (isSwitchMode(mode)) return mode;
  }
}

function nativeModel(provider: unknown, modelId: unknown): ModelMapEntry | undefined {
  const token = (value: unknown): value is string => typeof value === "string" && /^[^\s\0]+$/.test(value);
  if (token(provider) && token(modelId)) return { provider, model_id: modelId };
}

function routeEntry(entry: unknown): RouteTarget | undefined {
  if (!isRecord(entry)) return;
  if (entry.type === "model_change") {
    const model = nativeModel(entry.provider, entry.modelId);
    if (model) return { model };
  }
  if (entry.type === "thinking_level_change" && isThinkingLevel(entry.thinkingLevel)) return { thinking: entry.thinkingLevel };
}

function responseModel(entry: unknown): ModelMapEntry | undefined {
  if (!isRecord(entry) || entry.type !== "message" || !isRecord(entry.message)) return;
  const { role, stopReason, api, provider, model } = entry.message;
  if (role === "assistant" && stopReason !== "error" && stopReason !== "aborted" && api !== "pi-virtual") {
    return nativeModel(provider, model);
  }
}

export function personaCommit(entry: unknown) {
  const data = entryData(entry, PERSONA_COMMIT);
  if (data?.schema_version === 1 && Object.keys(data).length === 4 &&
    (data.source === "user" || data.source === "tool" || data.source === "startup") &&
    (data.persona_id === null ? data.spec_digest === null : isValidPersonaId(data.persona_id) &&
      typeof data.spec_digest === "string" && /^sha256:[0-9a-f]{64}$/.test(data.spec_digest))) return data;
}

function routeAttributions(entries: readonly unknown[]): Map<string, RouteTarget> {
  const result = new Map<string, RouteTarget>();
  for (const entry of entries) {
    const data = entryData(entry, ROUTE_ATTRIBUTION);
    if (!data || !Array.isArray(data.entry_ids)) continue;
    const before = isRecord(data.before) ? data.before : {};
    const model = before.model === null ? null : isRecord(before.model) ? nativeModel(before.model.provider, before.model.model_id) : undefined;
    const thinking = isThinkingLevel(before.thinking) ? before.thinking : undefined;
    for (const id of data.entry_ids) if (typeof id === "string") result.set(id, { model, thinking });
  }
  return result;
}

function userRouteOverrides(branch: readonly unknown[], history: readonly unknown[], after: number,
  persona: PersonaSpec | null, startupRoute?: NativeRoute, explicit?: StartupOverrides): RouteTarget {
  const attributed = routeAttributions(history);
  const overrides: RouteTarget = {};
  const origin: RouteTarget = {};
  const latestAttributed: RouteTarget = {};
  // After tree navigation Pi can record a physical selection only in the reply.
  // Compare against recorded history, not today's persona or model map.
  const startupModel = !explicit?.model && startupRoute?.model;
  let effectiveModel: NativeRoute["model"] | undefined;
  if (startupModel) for (let i = after; i >= 0 && !effectiveModel; i--) {
    effectiveModel = routeEntry(branch[i])?.model ?? responseModel(branch[i]);
  }
  let pending: RouteTarget[] = [];
  let declarationAt: number | undefined;
  const flush = () => {
    for (const route of pending) Object.assign(overrides, route);
    pending = [];
    declarationAt = undefined;
  };
  for (const entry of branch.slice(after + 1)) {
    const route = routeEntry(entry);
    if (route && isRecord(entry)) {
      const before = typeof entry.id === "string" ? attributed.get(entry.id) : undefined;
      if (route.model !== undefined) {
        effectiveModel = route.model;
        latestAttributed.model = before ? route.model : undefined;
        if (origin.model === undefined && before?.model !== undefined) origin.model = before.model;
      }
      if (route.thinking !== undefined) {
        latestAttributed.thinking = before ? route.thinking : undefined;
        origin.thinking ??= before?.thinking;
      }
      if (!before) pending.push(route);
      continue;
    }
    const response = startupModel && responseModel(entry);
    if (response && sameModel(startupModel, response) && effectiveModel && !sameModel(effectiveModel, response)
        && (latestAttributed.model === undefined || !sameModel(latestAttributed.model, response))) {
      pending.push({ model: response });
      effectiveModel = response;
      latestAttributed.model = undefined;
    }
    if (entryData(entry, "larva-tool-declarations")) {
      declarationAt = pending.length;
      continue;
    }
    const audit = entryData(entry, PERSONA_SWITCH_AUDIT);
    // 0.8.x appends a tool-declarations record as part of persona commit, then
    // logs the borrow. Captured-origin restore applies persona thinking before
    // that record and restores the captured model/thinking afterwards.
    const legacy = audit?.lease;
    if (isRecord(legacy) && legacy.scope === "turn" && isValidPersonaId(legacy.borrowedPersonaId)
        && (legacy.originPersonaId === null || isValidPersonaId(legacy.originPersonaId))
        && ((audit?.source === "tool" && audit.committed === true) || (audit?.source === "runtime" && audit.event === "restore"))) {
      const restoring = audit.event === "restore";
      const noRestore = restoring && legacy.originPersonaId === null;
      if (!noRestore) {
        if (restoring && legacy.originPiModelCaptured === true && declarationAt !== undefined) {
          pending.length = declarationAt;
          if (pending.at(-1)?.thinking !== undefined) pending.pop();
        } else {
          const modelIndex = pending.findLastIndex(change => change.model !== undefined);
          if (modelIndex !== -1) pending.length = modelIndex;
          else if (pending.at(-1)?.thinking !== undefined) pending.pop();
        }
      }
    }
    flush();
  }
  flush();
  if (persona) return overrides;
  // With no active persona Pi owns startup CLI precedence. Only repair a
  // component Pi actually replayed from a Larva transition, e.g. an interrupted
  // borrow from larva:none. Tree has no CLI route to preserve.
  const target = startupRoute ? {} : overrides;
  if (!explicit?.model && latestAttributed.model !== undefined && (!startupRoute || sameModel(startupRoute.model, latestAttributed.model))) {
    target.model = overrides.model === undefined ? origin.model : overrides.model;
  }
  if (!explicit?.thinking && latestAttributed.thinking !== undefined && (!startupRoute || startupRoute.thinking === latestAttributed.thinking)) {
    target.thinking = overrides.thinking ?? origin.thinking;
  }
  return target;
}

export function sameModel(a: NativeRoute["model"], b: NativeRoute["model"]): boolean {
  return a?.provider === b?.provider && a?.model_id === b?.model_id;
}

function modelUnavailable(): LarvaError {
  return new LarvaError("LARVA_MODEL_UNAVAILABLE", "Pi could not apply and verify the requested model and thinking level.");
}

function assertNotCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new LarvaError("LARVA_BAD_INPUT", "Persona switch was cancelled.", { denial: "cancelled" });
}

/** One live context per Pi session and module epoch. */
export class SessionContext {
  readonly #options: Omit<SessionOptions, "adapter">;
  readonly #adapter: SessionAdapter;
  readonly #child: boolean;
  #lease = new PersonaLeaseState();
  #persona: PersonaSpec | null = null;
  #profile: ModelMapProfile & { error?: LarvaError } = { name: "default", generation: 0 };
  #config?: LarvaConfig;
  #reloadConfigInvalid = false;
  #modeOverride?: ModeOverride;
  #startupWarning?: ErrorInfo;
  #continuation?: SwitchContinuation;
  #fault?: SessionFault;
  get #restoreFailed(): LarvaError | undefined {
    return this.#fault?.kind === "restore_failed" ? this.#fault.error : this.#fault?.restoreFailed;
  }
  get #routeUncertain(): LarvaError | undefined {
    return this.#fault?.kind === "route_uncertain" ? this.#fault.error : undefined;
  }
  #request?: { controller: AbortController; settled: Promise<void> };
  #queue: Promise<unknown> = Promise.resolve();
  #transition = false;
  #detached = false;

  constructor({ adapter, ...options }: SessionOptions) {
    this.#options = options;
    this.#adapter = adapter;
    this.#child = options.env?.LARVA_PI_LAUNCHED === "1";
  }

  /** Adopt committed values without reading history, resolving a persona, or writing to Pi. */
  static fromReloadSnapshot(snapshot: SessionReloadSnapshot, options: Omit<SessionOptions, "flags">,
    config: LarvaConfig | undefined): SessionContext {
    if (snapshot.schema_version !== 1) throw new LarvaError("LARVA_BAD_INPUT", "Unsupported session reload snapshot version.");
    const saved = structuredClone(snapshot);
    const session = new SessionContext({ ...options, flags: saved.flags });
    session.#persona = saved.activePersona;
    session.#config = saved.config;
    session.#admitReloadConfig(config);
    session.#modeOverride = saved.modeOverride;
    session.#lease = new PersonaLeaseState(saved.lease, saved.autonomousChain);
    session.#profile = { ...saved.profile, error: reloadError(saved.profile.error) };
    session.#startupWarning = saved.startupWarning;
    const restoreFailed = reloadError(saved.restoreFailed), routeUncertain = reloadError(saved.routeUncertain);
    if (routeUncertain) session.#fault = { kind: "route_uncertain", error: routeUncertain, restoreFailed };
    else if (restoreFailed) session.#fault = { kind: "restore_failed", error: restoreFailed };
    return session;
  }

  get activePersona(): PersonaSpec | null { return this.#persona; }
  get runtimeState() {
    return sessionProjection({ activePersona: this.#persona, lease: this.#lease.origin, profile: this.#profile },
      this.switchMode, this.routeUncertain, this.restoreFailed);
  }
  get config(): LarvaConfig | undefined { return this.#config; }
  /** A successful load may pin literal routing without a map document. */
  get committedModelMap(): Readonly<ModelMapProfile> | undefined {
    return this.#config && !this.#profile.error ? this.#profile : undefined;
  }
  get badge(): string {
    const id = this.#persona?.id ?? "none";
    const error = this.#routeUncertain ?? this.#restoreFailed ?? this.#startupWarning;
    if (error) return `🎭 ⚠️ ${id} (${error.code})`;
    if (this.#modeOverride === "lost-reload") return `🎭 ⚠️ ${id} (manual: /larva-mode)`;
    const origin = this.#lease.origin;
    return `🎭 ${id}${origin ? ` ↩ ${origin.origin_persona_id ?? "none"}` : ""}`;
  }
  get switchMode(): SwitchMode {
    return this.#child || this.#reloadConfigInvalid || this.#modeOverride === "lost-reload"
      ? "manual" : this.#modeOverride ?? this.#config?.switch_mode ?? "confirm";
  }
  get forkMode(): ForkMode {
    return { fork: this.#modeOverride !== undefined || this.#reloadConfigInvalid ? "explicit" : "config", mode: this.switchMode };
  }
  get restoreFailed(): boolean { return this.#restoreFailed !== undefined; }
  get routeUncertain(): boolean { return this.#routeUncertain !== undefined; }

  #assertAttached(): void {
    if (this.#detached) throw new LarvaError("LARVA_SESSION_BUSY", "The session context is detached.");
  }

  async #exclusive<T>(work: () => Promise<T> | T): Promise<T> {
    this.#assertAttached();
    const next = this.#queue.then(async () => {
      this.#transition = true;
      try { return await work(); } finally { this.#transition = false; }
    });
    this.#queue = next.catch(() => undefined);
    return next;
  }

  #report(action: string, data: unknown): void {
    try { this.#adapter.report({ action, data }); } catch { /* An observer cannot undo a commit. */ }
  }

  #audit(data: Record<string, unknown>): void {
    try { this.#adapter.appendEntry(PERSONA_SWITCH_AUDIT, data); }
    catch { this.#report(PERSONA_SWITCH_AUDIT, data); }
  }

  #persistPersona(persona: PersonaSpec | null, source: "startup" | "user" | "tool"): void {
    this.#adapter.appendEntry(PERSONA_COMMIT, {
      schema_version: 1, persona_id: persona?.id ?? null, spec_digest: persona?.spec_digest ?? null, source,
    });
  }

  #persistMode(mode: SwitchMode, source: "slash-command" | "auto-borrow" | "fork"): void {
    this.#adapter.appendEntry(MODE_OVERRIDE, { mode, source });
    this.#modeOverride = mode;
  }

  #preempt(routeVerified = true): void {
    this.#lease.clearLease();
    this.endContinuationTurn();
    this.#fault = !routeVerified && this.#fault?.kind === "route_uncertain"
      ? { kind: "route_uncertain", error: this.#fault.error } : undefined;
    this.#startupWarning = undefined;
    this.#request?.controller.abort();
  }

  #routeFor(persona: PersonaSpec, profile = this.#profile): NativeRoute {
    if (profile.error) throw profile.error;
    return { model: resolveModelRoute(persona.model, profile.map), thinking: persona.thinking };
  }

  #readRoute(): NativeRoute {
    const { model, thinking } = this.#adapter.readRoute();
    return { model: model && { ...model }, thinking };
  }

  #routeMatches({ model, thinking }: RouteTarget, allowClamp = false): boolean {
    const current = this.#adapter.readRoute();
    return (model === undefined || sameModel(current.model, model)) && (thinking === undefined || current.thinking === thinking ||
      (allowClamp && thinking === "medium" && current.reasoning === false && current.thinking === "off"));
  }

  async #writeRoute<T>(component: "model" | "thinking", target: RouteTarget, write: () => Awaitable<T>): Promise<T> {
    const readBranch = this.#adapter.readBranch;
    if (!readBranch) return write();
    const previous = readBranch().at(-1);
    const before = this.#readRoute();
    try {
      const result = write();
      // Pi writes explicit thinking changes synchronously. Capture before yielding to peer handlers.
      if (result instanceof Promise) return await result;
      return result;
    } finally {
      const entries = readBranch();
      const index = previous === undefined ? -1 : entries.findLastIndex(entry => entry === previous ||
        isRecord(entry) && isRecord(previous) && typeof entry.id === "string" && entry.id === previous.id);
      if (index !== -1 || previous === undefined) {
        // Model selection writes its route entry followed, if clamped/reset, by its thinking entry.
        const start = entries.findIndex((entry, i) => {
          if (i <= index) return false;
          const route = routeEntry(entry);
          return component === "model" ? route?.model !== undefined && sameModel(route.model, target.model ?? null)
            : route?.thinking !== undefined && route.thinking === target.thinking;
        });
        const written = start < 0 ? [] : [entries[start]];
        if (start >= 0 && component === "model" && routeEntry(entries[start + 1])?.thinking !== undefined) written.push(entries[start + 1]);
        const entry_ids = written.flatMap(entry => isRecord(entry) && typeof entry.id === "string" ? [entry.id] : []);
        if (entry_ids.length) this.#adapter.appendEntry(ROUTE_ATTRIBUTION, { entry_ids, before });
      }
    }
  }

  async #applyRoute(target: RouteTarget, operation: "activate" | "restore" | "rollback"): Promise<void> {
    const { model, thinking, preserveThinking } = target;
    try {
      // Pi's model setter is also the native availability/auth check. A model
      // already selected in Pi isn't evidence that a new activation can use it.
      if (model !== undefined && ((operation === "activate" && model !== null) || !sameModel(this.#adapter.readRoute().model, model))
          && !await this.#writeRoute("model", { model }, () => this.#adapter.setModel(model))) throw modelUnavailable();
    } catch {
      if (operation === "rollback" && thinking !== undefined) {
        // A rejected model rollback should not prevent best-effort thinking restoration.
        try { await this.#writeRoute("thinking", { thinking }, () => this.#adapter.setThinking(thinking)); } catch { /* Report the unverified pair. */ }
      }
      throw modelUnavailable();
    }
    try {
      const desiredThinking = thinking ?? preserveThinking;
      if (desiredThinking !== undefined && (thinking !== undefined || this.#routeMatches({ model }))
          && this.#adapter.readRoute().thinking !== desiredThinking) {
        try { await this.#writeRoute("thinking", { thinking: desiredThinking }, () => this.#adapter.setThinking(desiredThinking)); }
        catch (error) { if (thinking !== undefined) throw error; }
      }
      if (!this.#routeMatches(target, operation !== "rollback")) throw modelUnavailable();
    } catch { throw modelUnavailable(); }
  }

  async #moveRoute(target: RouteTarget, before: NativeRoute, options?: { commit?: () => void; restoreExact?: boolean }): Promise<void> {
    try {
      await this.#applyRoute(target, options?.restoreExact ? "restore" : "activate");
      options?.commit?.();
    } catch (error) {
      try { await this.#applyRoute(before, "rollback"); }
      catch {
        const uncertain = new LarvaError("LARVA_ROUTE_UNCERTAIN", "Could not verify Pi route rollback; reconcile with /model or /larva-persona.");
        this.#fault = { kind: "route_uncertain", error: uncertain, restoreFailed: this.#restoreFailed };
        this.#report("route_uncertain", toErrorEnvelope(uncertain).error);
        throw uncertain;
      }
      throw error;
    }
  }

  /** Restore identity and route from the branch; only session start establishes switch authority. */
  async initialize(config: LarvaConfig, branch: readonly unknown[] = [],
    source: "startup" | "tree" | "lost-reload" | ForkMode = "startup"): Promise<void> {
    return this.#exclusive(async () => {
      this.endContinuationTurn();
      const flagPersona = source === "startup" || this.#child ? this.#options.flags?.persona?.trim() : undefined;
      const explicit = this.#child ? this.#options.env?.LARVA_PI_INITIAL_PERSONA_ID ?? flagPersona : flagPersona;
      if (this.#child && (!explicit || (flagPersona !== undefined && flagPersona !== explicit))) {
        throw new LarvaError("LARVA_BAD_INPUT", "Child launch requires a matching launch-bound persona.", undefined, 2);
      }
      const flagMode = !this.#child && source === "startup" ? this.#options.flags?.mode : undefined;
      if (flagMode !== undefined && !isSwitchMode(flagMode)) {
        throw new LarvaError("LARVA_BAD_INPUT", "Invalid --larva-mode value.", undefined, 2);
      }
      this.#request?.controller.abort();
      this.#lease.beginUserTurn();
      if (source === "tree" && (this.#restoreFailed || this.#routeUncertain)) {
        return; // Branch navigation is not explicit recovery of an unverified route.
      }
      const history = this.#adapter.readHistory?.() ?? branch;
      if (!this.#child && source !== "tree") {
        if (source === "lost-reload") this.#modeOverride = source;
        else if (source === "startup") this.#modeOverride = flagMode ?? recordedMode(history);
        else if (source.fork === "config") config = { ...config, switch_mode: source.mode };
        // A fork copies only a path, which can predate the source's latest choice.
        else if (recordedMode(history) !== source.mode) this.#persistMode(source.mode, "fork");
        else this.#modeOverride = source.mode;
      }
      const commitIndex = this.#child || explicit !== undefined ? -1 : branch.findLastIndex(entry => !!personaCommit(entry));
      const stored = personaCommit(branch[commitIndex]);
      const id = explicit ?? (commitIndex === -1 ? config.default_persona : stored?.persona_id);
      if (!this.#config) {
        const name = this.#child ? this.#options.env?.LARVA_PI_MODEL_MAP_PROFILE ?? "default" : "default";
        this.#profile = { name, generation: 0 };
        try { this.#profile.map = await this.#options.loadProfile(name); }
        catch (error) {
          this.#profile.error = isLarvaError(error) ? error : new LarvaError("LARVA_INTERNAL_ERROR", toErrorEnvelope(error).error.message);
        }
      }
      const previousPersonaId = this.#persona?.id ?? null;
      let persona: PersonaSpec | null = null;
      let warning: ErrorInfo | undefined;
      let before: NativeRoute | undefined;
      try {
        if (id !== null && !isValidPersonaId(id)) {
          throw new LarvaError("LARVA_BAD_INPUT", "Invalid startup persona selection.");
        }
        if (id !== null) persona = await this.#options.personas.get(id);
        const commit = () => {
          if (this.#child || explicit !== undefined || (commitIndex === -1 && persona)) this.#persistPersona(persona, "startup");
        };
        if (!this.#child && this.#profile.error) throw this.#profile.error;
        if (this.#child || (source === "tree" && (persona?.id ?? null) === previousPersonaId)) {
          // Pi keeps the live selection when moving the leaf, including a resend.
          commit();
        } else {
          before = this.#readRoute();
          const native = source === "startup" ? this.#options.flags?.native : undefined;
          const overrides = explicit === undefined && (!persona || commitIndex !== -1)
            ? userRouteOverrides(branch, history, commitIndex, persona, source === "tree" ? undefined : before, native) : {};
          if (persona || overrides.model !== undefined || overrides.thinking) {
            const target: RouteTarget = { ...(persona && this.#routeFor(persona)), ...overrides };
            // Preserve thinking if the new model permits it, even if Pi resets it.
            if (!persona && overrides.model && !overrides.thinking) target.preserveThinking = before.thinking;
            await this.#moveRoute(target, before, { commit, restoreExact: !persona || overrides.model !== undefined });
          }
        }
      } catch (error) {
        const info = toErrorEnvelope(error).error;
        if (explicit !== undefined || this.#child) {
          throw new LarvaError(isLarvaError(error) ? error.code : "LARVA_INTERNAL_ERROR", info.message, undefined, 2);
        }
        warning = { code: info.code, message: "Could not activate the startup persona; using larva:none." };
        persona = null;
      }
      // Preserve a new rollback-uncertain latch when startup degraded after a failed transition.
      this.#lease.clearLease();
      if (warning?.code !== "LARVA_ROUTE_UNCERTAIN") this.#fault = undefined;
      this.#config = config;
      this.#startupWarning = warning;
      this.#persona = persona;
      this.#report("startup", { persona_id: persona?.id ?? null, switch_mode: this.switchMode, warning });
      if (source === "tree" && before && !warning) {
        const after = this.#readRoute();
        if (!sameModel(before.model, after.model) || before.thinking !== after.thinking) {
          this.#report("tree-route", { from_persona_id: previousPersonaId, to_persona_id: persona?.id ?? null,
            from_route: before, to_route: after } satisfies TreeRouteChange);
        }
      }
    });
  }

  /** Close transition admission, cancel confirmation, and drain accepted work before invalidating the adapter. */
  async detach(): Promise<void> {
    this.#detached = true;
    const request = this.#request;
    request?.controller.abort();
    await Promise.all([this.#queue, request?.settled]);
    this.#lease.takeContinuation();
    this.endContinuationTurn();
  }

  async exportReloadSnapshot(): Promise<SessionReloadSnapshot> {
    await this.detach();
    return structuredClone({
      schema_version: 1,
      activePersona: this.#persona,
      config: this.#config,
      flags: this.#options.flags,
      modeOverride: this.#modeOverride,
      effectiveSwitchMode: this.switchMode,
      lease: this.#lease.origin,
      autonomousChain: this.#lease.autonomousChain,
      profile: { ...this.#profile, error: snapshotError(this.#profile.error) },
      startupWarning: this.#startupWarning,
      restoreFailed: snapshotError(this.#restoreFailed),
      routeUncertain: snapshotError(this.#routeUncertain),
    } satisfies SessionReloadSnapshot);
  }

  #admitReloadConfig(config: LarvaConfig | undefined): void {
    this.#reloadConfigInvalid = config === undefined;
    if (config !== undefined) this.#config = structuredClone(config);
  }

  /** Reopen disk authority after hydration; preserve native overrides when the declared route did not change. */
  async refreshReloadAuthority(config: LarvaConfig | undefined): Promise<void> {
    if (!config) return;
    await this.#exclusive(async () => {
      const { name, generation } = this.#profile;
      const previous = this.#persona;
      let persona: PersonaSpec | null = previous;
      try {
        if (previous) persona = await this.#options.personas.get(previous.id);
      } catch (error) {
        persona = null;
        this.#startupWarning = { ...toErrorEnvelope(error).error, message: "The active Persona is unavailable after reload; using larva:none." };
        this.#report("reload-persona", { warning: this.#startupWarning });
      }
      this.#persona = persona;
      try {
        const map = await this.#options.loadProfile(name);
        if (!map && name !== "default") throw new LarvaError("LARVA_MODEL_MAP_INVALID", "The active model-map profile is missing.");
        const next = { name, map, generation: generation + Number(JSON.stringify(map) !== JSON.stringify(this.#profile.map)) };
        if (persona && !this.#child && !this.#routeUncertain && !this.#restoreFailed) {
          const target = this.#routeFor(persona, next);
          const old = previous && !this.#profile.error ? this.#routeFor(previous) : null;
          if (!old || !sameModel(target.model, old.model) || target.thinking !== old.thinking) {
            await this.#moveRoute(target, this.#readRoute());
          }
        }
        if (this.#profile.error && persona) this.#startupWarning = undefined;
        this.#profile = next;
      } catch (error) {
        const failure = isLarvaError(error) ? error : new LarvaError("LARVA_INTERNAL_ERROR", toErrorEnvelope(error).error.message);
        this.#profile = { ...this.#profile, error: failure };
        this.#persona = null;
        this.#startupWarning = toErrorEnvelope(failure).error;
        this.#report("reload-profile", { warning: this.#startupWarning });
      }
    });
  }

  composeSystemPrompt(base: string, tools?: ReadonlySet<string>): string {
    return composeSystemPrompt({ activePersona: this.#persona, launched: this.#child, tools,
      switchMode: this.restoreFailed ? "manual" : this.switchMode, continuation: this.#continuation }, base);
  }

  /** Bind this handler to larva:resolve-system-prompt:v1; no prompt data in unavailable replies. */
  resolveSystemPrompt(request: unknown, visible?: ReadonlySet<string>): void {
    const compose = (base: string, tools = visible) => this.composeSystemPrompt(base, tools);
    replyToSystemPrompt(request, this.#detached || this.#transition || !this.#config || this.#routeUncertain
      ? undefined : compose, context => projectTranscript(context, visible, tools => compose("", tools)));
  }

  async personaCandidates(query = "", surface: "mention" | "command" = "mention") {
    const results = await this.#options.personas.list({ query, limit: 50 });
    return results.map(({ id, description }) => ({ value: surface === "mention" ? `@persona:${id}` : id, label: id, description }));
  }

  async setMode(mode?: string): Promise<SwitchMode> {
    if (mode === undefined) return this.#inspectMode();
    return this.#exclusive(() => {
      try {
        if (!isSwitchMode(mode) || (this.#child && mode !== "manual")) {
          throw new LarvaError("LARVA_BAD_INPUT", "Invalid switch mode for this session.");
        }
        this.#persistMode(mode, "slash-command");
        this.#request?.controller.abort();
        return this.#inspectMode();
      } catch (error) {
        this.#report("larva-mode", toErrorEnvelope(error));
        throw error;
      }
    });
  }

  #inspectMode(): SwitchMode {
    const mode = this.switchMode;
    this.#report("larva-mode", { mode });
    return mode;
  }

  async selectPersona(id: string | null, canCommit = () => true): Promise<void> {
    const check = () => {
      if (!canCommit()) throw new LarvaError("LARVA_SESSION_BUSY", "Wait for the active turn to finish before changing personas.");
    };
    await this.#exclusive(async () => {
      try {
        check();
        const persona = id === null ? null : await this.#options.personas.get(id.trim());
        check();
        const commit = () => { check(); this.#persistPersona(persona, "user"); };
        if (persona) await this.#moveRoute(this.#routeFor(persona), this.#readRoute(), { commit });
        else commit();
        this.#persona = persona;
        this.#preempt(persona !== null);
        this.#report("larva-persona", { persona_id: persona?.id ?? null });
      } catch (error) {
        this.#report("larva-persona", toErrorEnvelope(error));
        throw error;
      }
    });
  }

  /** Call only for a successfully committed explicit /model selection, never thinking or programmatic route events. */
  async reconcileManualModel(verify = () => true): Promise<void> {
    await this.#exclusive(() => {
      if (!this.#routeUncertain || !verify()) return;
      const restoreFailed = this.#restoreFailed;
      this.#fault = restoreFailed ? { kind: "restore_failed", error: restoreFailed } : undefined;
      this.#report("route_reconciled", { source: "model" });
    });
  }

  async modelMap(profile?: string, config = this.#config): Promise<ModelMapOutcome> {
    const report = (outcome: ModelMapOutcome) => { this.#report("larva-model-map", outcome); return outcome; };
    const current = () => ({ profile: this.#profile.name, generation: this.#profile.generation });
    if (profile === undefined) return report({ status: "inspect", ...current() });
    return this.#exclusive(async () => {
      try {
        if (this.#routeUncertain) throw this.#routeUncertain;
        if (profile !== "default" && !isValidProfileName(profile)) {
          throw new LarvaError("LARVA_MODEL_MAP_INVALID", "Invalid model-map profile name.");
        }
        const map = await this.#options.loadProfile(profile);
        if (!map && profile !== "default") throw new LarvaError("LARVA_MODEL_MAP_INVALID", "Named model-map profile does not exist.");
        const next = { name: profile, map, generation: this.#profile.generation + 1 };
        if (this.#persona) await this.#moveRoute(this.#routeFor(this.#persona, next), this.#readRoute());
        if (this.#profile.error) this.#startupWarning = undefined;
        this.#profile = next;
        // Reloading a model map is not a switch-mode authorization event.
        if (config) this.#config = { ...config, switch_mode: this.#config?.switch_mode ?? "confirm" };
      } catch (error) {
        return report({ status: this.#routeUncertain ? "route_uncertain" : "failed", ...current(), error: toErrorEnvelope(error).error });
      }
      return report({ status: "switched", ...current() });
    });
  }

  larva_persona_switch(input: unknown, ctx: PersonaSwitchContext): Promise<PersonaSwitchOutcome> {
    return larva_persona_switch(input, ctx, request => this.#switchPersona(request, ctx));
  }

  #assertCanSwitch(changing: boolean): void {
    if (this.#restoreFailed) throw this.#restoreFailed;
    if (this.#routeUncertain) throw this.#routeUncertain;
    this.#lease.assertAllowed(this.switchMode, changing);
  }

  async #switchPersona(input: PersonaSwitchToolInput, ctx: PersonaSwitchContext): Promise<PersonaSwitchOutcome> {
    this.#assertAttached();
    const from = this.#persona?.id ?? null;
    const mode = this.switchMode;
    const audit = { source: "tool", mode, from_persona_id: from, to_persona_id: input.persona_id,
      reason: input.reason, continue_task: input.continue_task };
    let denial: "deny" | "timeout" | "dismissed" | "cancelled" | undefined;
    const controller = new AbortController();
    const { promise: settled, resolve: settle } = Promise.withResolvers<void>();
    try {
      this.#assertCanSwitch(from !== input.persona_id);
      assertNotCancelled(ctx.signal);
      if (this.#request || this.#transition) throw new LarvaError("LARVA_SESSION_BUSY", "Another persona transition is pending.");
      if (from === input.persona_id) return { ok: true, persona_id: from, persistent: !this.#lease.origin };
      const signal = ctx.signal ? AbortSignal.any([ctx.signal, controller.signal]) : controller.signal;
      this.#request = { controller, settled };
      const choice = mode === "confirm" ? await confirmSwitch(ctx, input, this.#config?.confirm_timeout_ms ?? 900_000, signal) : undefined;
      if (choice === "deny" || choice === "timeout" || choice === "dismissed" || choice === "cancelled") {
        denial = choice;
        throw new LarvaError("LARVA_BAD_INPUT", `Persona switch confirmation: ${choice}.`, { denial: choice });
      }
      return await this.#exclusive(async () => {
        this.#assertCanSwitch(true);
        assertNotCancelled(signal);
        const persona = await this.#options.personas.get(input.persona_id);
        assertNotCancelled(signal);
        assertSoloCall(input.continue_task, ctx);
        const persistent = mode === "free" || choice === "switch_persistently";
        const previous = this.#readRoute();
        const origin = persistent || this.#lease.origin ? null : {
          origin_persona_id: from, origin_model: previous.model, origin_thinking: previous.thinking,
          origin_profile_generation: this.#profile.generation,
        };
        const commit = () => {
          assertNotCancelled(signal);
          assertSoloCall(input.continue_task, ctx);
          if (persistent) this.#persistPersona(persona, choice === "switch_persistently" ? "user" : "tool");
          else if (choice === "auto_borrow") this.#persistMode("auto", "auto-borrow");
        };
        await this.#moveRoute(this.#routeFor(persona), previous, { commit });
        this.#persona = persona;
        if (persistent) this.#preempt();
        this.#lease.recordSwitch(input, origin, from);
        this.#audit({ ...audit, status: "committed", persistent });
        this.#report("persona-switch", { persona_id: persona.id, persistent, switch_mode: this.switchMode });
        return { ok: true, persona_id: persona.id, persistent, ...(input.continue_task ? { terminate: true } : {}) };
      });
    } catch (error) {
      this.#audit({ ...audit, status: denial ?? "failed", error_code: toErrorEnvelope(error).error.code });
      throw error;
    } finally {
      if (this.#request?.controller === controller) this.#request = undefined;
      settle();
    }
  }

  async #restoreLease(): Promise<TurnSettlement> {
    if (this.#routeUncertain) return { status: "route_uncertain", error: toErrorEnvelope(this.#routeUncertain).error };
    if (this.#restoreFailed) return { status: "restore_failed", error: toErrorEnvelope(this.#restoreFailed).error };
    const origin = this.#lease.origin;
    if (!origin) return { status: "settled" };
    const audit = { source: "runtime", event: "restore", from_persona_id: this.#persona?.id ?? null,
      to_persona_id: origin.origin_persona_id, reason: "Restore the turn-scoped borrow origin." };
    try {
      const persona = origin.origin_persona_id === null ? null : await this.#options.personas.get(origin.origin_persona_id);
      const rebased = persona && origin.origin_profile_generation !== this.#profile.generation;
      const target = rebased ? this.#routeFor(persona) : { model: origin.origin_model, thinking: origin.origin_thinking };
      await this.#moveRoute(target, this.#readRoute(), { restoreExact: !rebased });
      this.#persona = persona;
      this.#lease.clearLease();
      this.#audit({ ...audit, status: "restored" });
      this.#report("persona-restore", { persona_id: persona?.id ?? null });
      return { status: "settled" };
    } catch (cause) {
      const restoreFailed = new LarvaError("LARVA_RESTORE_FAILED", "Persona lease restoration failed; select a persona explicitly to recover.");
      this.#fault = this.#fault?.kind === "route_uncertain" ? { ...this.#fault, restoreFailed } : { kind: "restore_failed", error: restoreFailed };
      const error = toErrorEnvelope(restoreFailed).error;
      this.#audit({ ...audit, status: "restore_failed", error_code: error.code, cause_code: toErrorEnvelope(cause).error.code });
      this.#report("restore_failed", error);
      return { status: "restore_failed", error };
    }
  }

  /** Prompt context lasts one model turn, independently of the borrow lease. */
  endContinuationTurn(): void { this.#continuation = undefined; }

  /** Consume a pending continuation without restoring a lease still in use by Pi's queue. */
  async continueTurn(): Promise<TurnSettlement> {
    return this.#settleBoundary(true, false);
  }

  async settleTurn({ allowContinuation = true } = {}): Promise<TurnSettlement> {
    return this.#settleBoundary(allowContinuation, true);
  }

  async #settleBoundary(allowContinuation: boolean, restore: boolean): Promise<TurnSettlement> {
    return this.#exclusive(() => {
      if (restore) this.#request?.controller.abort();
      const pending = this.#lease.takeContinuation();
      const continuation = allowContinuation && !this.#routeUncertain ? pending : null;
      if (continuation) {
        this.#continuation = { fromPersona: continuation.fromPersona, toPersona: continuation.persona_id, reason: continuation.reason };
        return { status: "continue", continuation: { persona_id: continuation.persona_id, reason: continuation.reason } };
      }
      if (!restore) return { status: "settled" };
      this.endContinuationTurn();
      this.#lease.beginUserTurn();
      return this.#restoreLease();
    });
  }

  /** Do not call for a Larva-generated continuation: its chain count and lease carry forward. */
  async beginUserTurn(): Promise<void> {
    await this.#exclusive(() => {
      this.#request?.controller.abort();
      this.#lease.beginUserTurn();
      this.endContinuationTurn();
    });
  }
}
