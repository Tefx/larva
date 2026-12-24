import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { Ajv2020 } from "ajv/dist/2020.js";
import { transformSync } from "esbuild";
import { ALL_LARVA_ERROR_CODES, exitCodeForError, isLarvaError, LarvaError, toErrorEnvelope, toSuccessEnvelope } from "../../src/core/errors.ts";
import { isCanonicalSessionPathSyntax } from "../../src/core/paths.ts";
import { parsePersonaInput } from "../../src/core/persona.ts";
import { clipCodePoints, isPlainObject, isThinkingLevel, isValidPersonaId } from "../../src/core/predicates.ts";
import { isCredentialKey, redactCredentials } from "../../src/core/redact.ts";
import type {
  ActivityCallDetail, ActivityCallItem, ActivityQuery, ActivityReadQuery, CommitProfileArgs, ParentToolInput, PersonaSpec, RunTextSliceQuery,
  SubagentPanelOutput, SubagentPanelToolInput, SubagentSendToolInput, ThinkingLevel,
} from "../../src/core/types.ts";
import { admitToolInput, commonToolSchemas, parentToolSchema, personaSwitchSchema, searchMentionsSchema, subagentPanelSchema } from "../../src/surfaces/tool-schemas.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const schema: object = JSON.parse(readFileSync(join(root, "contracts/persona_spec.schema.json"), "utf8"));
const validate = new Ajv2020({ strict: true }).compile(schema);
const required = { id: "software-engineer", description: "Implements services.", prompt: "Own the outcome.", model: "provider/project/model" };

function accept(doc: unknown) {
  assert.equal(validate(doc), true, JSON.stringify(validate.errors));
}

function reject(doc: unknown) {
  assert.equal(validate(doc), false, `accepted invalid persona: ${JSON.stringify(doc)}`);
}

test("Draft 2020-12 admits minimal and canonical personas at all seven thinking levels", () => {
  accept(required);
  const thinkingLevels = {
    off: true, minimal: true, low: true, medium: true, high: true, xhigh: true, max: true,
  } satisfies Record<ThinkingLevel, true>;
  assert.deepEqual(Object.keys(thinkingLevels), ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
  for (const thinking of Object.keys(thinkingLevels) as ThinkingLevel[]) {
    const canonical: PersonaSpec = {
      ...required,
      thinking,
      can_spawn: ["leaf-agent"],
      tools: { allow: ["read", "mcp_*"], deny: ["write", "read"] },
      spec_digest: `sha256:${"a0".repeat(32)}`,
    };
    assert.ok(isThinkingLevel(thinking));
    accept(canonical);
  }
  for (const invalid of [undefined, 0, "MAX", "medium ", "ultra"]) assert.equal(isThinkingLevel(invalid), false);
  accept({ ...required, can_spawn: true, tools: {} });
  accept({ ...required, can_spawn: false, tools: { deny: [] } });
  for (const policy of [{}, { allow: ["read"] }, { deny: ["read"] }, { allow: ["read"], deny: ["read"] }]) {
    for (const expose of [[], ["read", "mcp__example__*"]]) accept({ ...required, tools: { ...policy, expose } });
  }
  accept({ ...required, can_spawn: Array.from({ length: 100 }, (_, i) => `agent-${i}`) });
});

test("persona admission rejects retired fields, unknown fields, and missing required values", () => {
  for (const [key, value] of Object.entries({ capabilities: {}, model_params: {}, compaction_prompt: "compact", spec_version: "0.1.0", extra: true })) {
    reject({ ...required, [key]: value });
  }
  for (const key of Object.keys(required)) {
    reject(Object.fromEntries(Object.entries(required).filter(([k]) => k !== key)));
  }
  reject([]);
  reject(null);
  for (const [key, value] of [
    ["id", "Mixed-Case"], ["id", "bad--id"], ["id", "good-id\n"],
    ["description", ""], ["description", " \r\n\t"], ["prompt", ""], ["prompt", "\t"],
    ["thinking", "ultra"], ["can_spawn", []], ["can_spawn", ["leaf", "leaf"]], ["can_spawn", ["BAD"]],
    ["can_spawn", Array.from({ length: 101 }, (_, i) => `agent-${i}`)],
  ]) reject({ ...required, [String(key)]: value });
});

test("persona admission rejects malformed model routes, tool patterns, and digests", () => {
  for (const model of ["", "provider", "/model", "provider/", "with space/model", "provider/model\n", "provider/ model", null]) {
    reject({ ...required, model });
  }
  for (const field of ["allow", "deny", "expose"]) {
    for (const patterns of [[""], ["*"], ["read**"], ["read*more"], ["read tool"], ["read\n"], ["*read"],
      ["read", "read"], ["read\uD800"], [1], "read", null]) {
      reject({ ...required, tools: { [field]: patterns } });
    }
  }
  reject({ ...required, tools: { expose: ["read"], unknown: [] } });
  for (const spec_digest of ["", "sha256:abcd", `sha256:${"A".repeat(64)}`, `md5:${"a".repeat(64)}`, `sha256:${"a".repeat(64)}\n`]) {
    reject({ ...required, spec_digest });
  }
});

test("core shape and persona predicates distinguish plain records and bound IDs", () => {
  for (const plain of [{}, JSON.parse('{"__proto__":{"id":"alice"}}'), Object.create(null)]) {
    assert.ok(isPlainObject(plain));
  }
  for (const other of [null, [], new Date(), Object.create({ id: "alice" }), new (class Persona {})()]) {
    assert.equal(isPlainObject(other), false);
  }
  const maxId = "a".repeat(128);
  const oversized = `${maxId}a`;
  for (const id of ["alice-123", maxId]) assert.ok(isValidPersonaId(id));
  for (const id of [undefined, "", "Alice", "alice--bob", "alice\n", oversized]) {
    assert.equal(isValidPersonaId(id), false);
  }
});

test("Ajv and the Persona parser agree on the ID limit for both identity and spawn targets", () => {
  const exact = "a".repeat(128), oversized = `${exact}a`;
  for (const [field, good, bad] of [["id", exact, oversized], ["can_spawn", [exact], [oversized]]] as const) {
    const accepted = { ...required, [field]: good };
    const rejected = { ...required, [field]: bad };
    accept(accepted);
    assert.deepEqual(parsePersonaInput(JSON.stringify(accepted))[field], good);
    assert.throws(() => parsePersonaInput(JSON.stringify(rejected)), { code: "LARVA_PERSONA_INVALID" });
    reject(rejected);
  }
});

test("preview clipping preserves surrogate pairs at the code-point boundary", () => {
  assert.equal(clipCodePoints("a🔎b", 2), "a🔎");
  assert.equal(clipCodePoints("🔎b", 1), "🔎");
  assert.equal(clipCodePoints("🔎", 0), "");
  assert.equal(clipCodePoints("🔎", 1), "🔎");
  assert.equal(clipCodePoints("plain", 10), "plain");
});

test("session path syntax requires canonical absolute JSONL spelling and bounds UTF-8 bytes", () => {
  for (const invalid of [undefined, "child.jsonl", "/tmp/child.JSONL", "/tmp/child.jsonl/", "/tmp/./child.jsonl",
    "/tmp/sub/../child.jsonl", "/tmp//child.jsonl", "/tmp/child\0.jsonl", "/tmp/\uD800.jsonl"]) {
    assert.equal(isCanonicalSessionPathSyntax(invalid), false);
  }
  const unicode = "/tmp/🔎.jsonl";
  assert.ok(isCanonicalSessionPathSyntax(unicode, 15));
  assert.equal(isCanonicalSessionPathSyntax(unicode, 14), false);
  const exact = `/${"a".repeat(4089)}.jsonl`;
  assert.ok(isCanonicalSessionPathSyntax(exact));
  assert.equal(isCanonicalSessionPathSyntax(`/a${exact.slice(1)}`), false);
  assert.ok(isCanonicalSessionPathSyntax(`/a${exact.slice(1)}`, 4097));
});

test("provider token names are redacted in key checks and text assignments", () => {
  const { mcpServers }: { mcpServers: Record<string, { env_vars: string[] }> } =
    JSON.parse(readFileSync(join(root, "plugins/codex/.mcp.json"), "utf8"));
  const forwarded = mcpServers["larva-pi-subagent"]!.env_vars;
  const providerSecrets = ["ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN", "COPILOT_GITHUB_TOKEN", "HF_TOKEN",
    "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_BEARER_TOKEN_BEDROCK", "AWS_CONTAINER_AUTHORIZATION_TOKEN"];
  const apiKeys = forwarded.filter(key => key.endsWith("_API_KEY"));
  assert.ok(apiKeys.includes("ANTHROPIC_API_KEY"));
  for (const key of providerSecrets) assert.ok(forwarded.includes(key), key);
  for (const key of [...apiKeys, ...providerSecrets, "anthropic_auth_token", "service_bearer_token", "api_key",
    "EXAMPLE__API_KEY", "EXAMPLE_SECRET_KEY", "EXAMPLE_ACCESS_TOKEN", "EXAMPLE_REFRESH_TOKEN", "EXAMPLE_API_TOKEN", "EXAMPLE_SECRET", "EXAMPLE_PASSWORD"]) {
    assert.equal(isCredentialKey(key), true, key);
    assert.equal(redactCredentials(`before ${key}=placeholder after`), "before [REDACTED] after");
    assert.equal(redactCredentials(`{"${key}": "placeholder with spaces", "keep": true}`), '{[REDACTED], "keep": true}');
  }
  for (const key of [...forwarded.filter(key => !apiKeys.includes(key) && !providerSecrets.includes(key)),
    "ANTHROPIC_AUTH_TOKEN_STATUS", "AWS_BEARER_TIMEOUT", "AUTH_TOKEN", "tokenizer", "EXAMPLE_BEARER_TOKEN_FILE"]) {
    assert.equal(isCredentialKey(key), false, key);
    assert.equal(redactCredentials(`${key}=visible`), `${key}=visible`);
  }
  assert.equal(redactCredentials("Authorization: Bearer placeholder"), "[REDACTED]");
});

test("assignment redaction preserves surrounding text and visits non-secret right-hand sides", () => {
  for (const [input, expected] of [
    ["env=OPENAI_API_KEY=my_secret_value", "env=[REDACTED]"],
    ["https://example.com?foo=1&api_key=my_secret_value", "https://example.com?foo=1&[REDACTED]"],
    ['note="unclosed OPENAI_API_KEY="my_secret_value"', 'note="unclosed [REDACTED]'],
    ["--api-key=my_secret_value", "--[REDACTED]"],
    ["foo--secret=my_secret_value", "foo--[REDACTED]"],
    ["foo--access-token=my_secret_value", "foo--[REDACTED]"],
    ["foo-REFRESH-TOKEN=my_secret_value", "foo-[REDACTED]"],
    ["x-api-key: my_secret_value", "[REDACTED]"],
    [String.raw`'secret' = 'one\' two' after`, "[REDACTED] after"],
    [String.raw`"password": "one\" two" after`, "[REDACTED] after"],
    ["secret-: visible", "secret-: visible"],
  ] as const) assert.equal(redactCredentials(input), expected);
});

test("long token runs and unfinished quotes stay within the redaction latency budget", () => {
  const runs = ["-".repeat(72000), "_".repeat(72000), "a-a-".repeat(18000), "a_a_".repeat(18000),
    "foo-".repeat(18000) + "z: ok", 'a="b '.repeat(14400)];
  for (const [input, expected] of [...runs.map(run => [run, run] as const),
    ['API_KEY="\\' + "a".repeat(72000), "[REDACTED]"],
    ['API_KEY="\\' + "a ".repeat(36000), "[REDACTED] " + "a ".repeat(35999)],
  ] as const) {
    const start = performance.now();
    assert.equal(redactCredentials(input), expected);
    assert.ok(performance.now() - start < 500, `slow redaction for ${input.slice(0, 24)}`);
  }
});

test("CLI envelopes preserve typed details and map success, domain failure and usage to 0, 1 and 2", () => {
  const error = new LarvaError("LARVA_PERSONA_INVALID", "Invalid persona.", { field: "id" });
  assert.ok(error instanceof Error);
  assert.deepEqual(toSuccessEnvelope({ id: "alice" }), { ok: true, data: { id: "alice" } });
  assert.deepEqual(toErrorEnvelope(error), {
    ok: false, error: { code: "LARVA_PERSONA_INVALID", message: "Invalid persona.", details: { field: "id" } },
  });
  const usage = new LarvaError("LARVA_CLI_USAGE", "Unknown option.");
  assert.deepEqual(toErrorEnvelope(usage), { ok: false, error: { code: "LARVA_CLI_USAGE", message: "Unknown option." } });
  const foreign = new Error("contains local diagnostics");
  assert.deepEqual(toErrorEnvelope(foreign), { ok: false, error: { code: "LARVA_INTERNAL_ERROR", message: "An internal error occurred." } });
  assert.equal(exitCodeForError(), 0);
  assert.equal(exitCodeForError(undefined), 1); // A catch can receive `throw undefined`.
  assert.equal(exitCodeForError(error), 1);
  assert.equal(exitCodeForError(foreign), 1);
  assert.equal(exitCodeForError(usage), 2);
  assert.equal(exitCodeForError(new LarvaError("LARVA_MODEL_UNAVAILABLE", "Startup model unavailable.", undefined, 2)), 2);
});

test("issued Larva errors retain their code and exit status across module realms", () => {
  const filename = join(root, "src/core/errors.ts");
  const { code } = transformSync(readFileSync(filename, "utf8"), { loader: "ts", format: "cjs", sourcefile: filename });
  const module: { exports: Partial<typeof import("../../src/core/errors.ts")> } = { exports: {} };
  runInNewContext(code, { module, require: createRequire(filename) }, { filename });
  const ReloadedError = module.exports.LarvaError;
  assert.ok(ReloadedError);
  assert.notEqual(ReloadedError, LarvaError);
  const foreign: unknown = new ReloadedError("LARVA_SESSION_NOT_ACTIVE", "Run stopped.", { status: "cancelled" }, 2);
  assert.ok(!(foreign instanceof Error));
  assert.ok(isLarvaError(foreign));
  assert.ok(foreign instanceof LarvaError);
  assert.ok(new LarvaError("LARVA_SESSION_NOT_ACTIVE", "Run stopped.") instanceof ReloadedError);
  assert.ok(ALL_LARVA_ERROR_CODES.includes("LARVA_SESSION_NOT_ACTIVE"));
  assert.deepEqual(toErrorEnvelope(foreign), {
    ok: false, error: { code: "LARVA_SESSION_NOT_ACTIVE", message: "Run stopped.", details: { status: "cancelled" } },
  });
  assert.equal(exitCodeForError(foreign), 2);

  const lookalike = { name: foreign.name, message: foreign.message, code: foreign.code, exitCode: foreign.exitCode };
  const copied = Object.defineProperties(new Error(), Object.getOwnPropertyDescriptors(foreign));
  const badMessage = new ReloadedError("LARVA_SESSION_NOT_ACTIVE", "Run stopped.");
  Object.defineProperty(badMessage, "message", { value: null });
  for (const invalid of [lookalike, copied, Object.create(LarvaError.prototype, Object.getOwnPropertyDescriptors(foreign)),
    Reflect.construct(ReloadedError, ["LARVA_UNKNOWN_CODE", "Unknown.", undefined, 2]),
    Reflect.construct(ReloadedError, ["LARVA_SESSION_NOT_ACTIVE", "Run stopped.", undefined, 0]), badMessage]) {
    assert.equal(isLarvaError(invalid), false);
    assert.ok(!(invalid instanceof LarvaError));
    assert.deepEqual(toErrorEnvelope(invalid), {
      ok: false, error: { code: "LARVA_INTERNAL_ERROR", message: "An internal error occurred." },
    });
    assert.equal(exitCodeForError(invalid), 1);
  }
});

test("unbranded errors cannot expose Larva codes, details or usage exit status across realms", () => {
  const legacy: unknown = runInNewContext(`new class LarvaError extends Error {
    constructor() {
      super('Unknown option.');
      this.name = 'LarvaError';
      this.code = 'LARVA_CLI_USAGE';
      this.details = { profile: 'work' };
      this.exitCode = 2;
    }
  }`);
  assert.equal(isLarvaError(legacy), false);
  assert.deepEqual(toErrorEnvelope(legacy), {
    ok: false, error: { code: "LARVA_INTERNAL_ERROR", message: "An internal error occurred." },
  });
  assert.equal(exitCodeForError(legacy), 1);
});

// Check the typed tool contracts alongside runtime schema admission.
type ExpectFalse<T extends false> = T;
type ExpectTrue<T extends true> = T;
type Epoch = { task_id: string; run_epoch: string };
type PanelStatusQuery = ExpectTrue<
  { scope: "disk"; cursor: string } extends SubagentPanelToolInput ? true : false
>;
type PanelInputMatchesSchema = ExpectTrue<
  keyof SubagentPanelToolInput extends keyof typeof subagentPanelSchema.properties ? true : false
>;
type PanelSliceVersion = ExpectTrue<
  "source_version" extends keyof NonNullable<SubagentPanelToolInput["slice"]> ? true : false
>;
type PanelModesAreExclusive = ExpectFalse<
  { slice: RunTextSliceQuery; run_epochs: Epoch[] } extends SubagentPanelToolInput ? true : false
>;
type PanelCursorIsStatusOnly = ExpectFalse<
  { cursor: string; run_epochs: Epoch[] } extends SubagentPanelToolInput ? true : false
>;
type PanelOutputMetadata = ExpectTrue<Pick<SubagentPanelOutput, "next_cursor" | "row_errors"> extends {
  next_cursor?: string;
  row_errors?: (Epoch & { ok: false; error: { code: string; message: string } })[];
} ? true : false>;
type PanelTerminalOutputsRemoved = ExpectFalse<"terminal_outputs" extends keyof SubagentPanelOutput ? true : false>;
type ActivityResultState = "ambiguous" | "incomplete" | "not_observed" | undefined;
type ActivityResultStatesAreBounded = ExpectTrue<
  (ActivityCallItem | ActivityCallDetail)["result_state"] extends ActivityResultState ? true : false
>;
type ActivityResultStatesAreShared = ExpectTrue<
  ActivityResultState extends ActivityCallItem["result_state"] & ActivityCallDetail["result_state"] ? true : false
>;
type ActivitySignalIsNotOnTheWire = ExpectFalse<"signal" extends keyof ActivityQuery ? true : false>;
type ActivityReadSignal = ExpectTrue<ActivityReadQuery["signal"] extends AbortSignal | undefined ? true : false>;
type ProfileMap = ExpectTrue<
  [string, Epoch[], { models: { alias: { provider: string; model_id: string } } }] extends CommitProfileArgs ? true : false
>;
type ProfileMapOptional = ExpectTrue<[string, Epoch[]] extends CommitProfileArgs ? true : false>;

test("advertised tool schemas contain no patterns or surrogate escapes", () => {
  for (const [name, schema] of Object.entries({
    ...commonToolSchemas, larva_parent: parentToolSchema, larva_persona_switch: personaSwitchSchema,
    search_mentions: searchMentionsSchema, larva_subagent_panel: subagentPanelSchema,
  })) {
    const json = JSON.stringify(schema);
    assert.doesNotMatch(json, /"pattern"\s*:/, name);
    assert.doesNotMatch(json, /\\u[Dd][89ABabCDcdEFef]/, name);
  }
});

test("shared tool schemas describe parameters and reject invalid switch, mention and slice inputs", () => {
  for (const schema of [...Object.values(commonToolSchemas), parentToolSchema, personaSwitchSchema, searchMentionsSchema, subagentPanelSchema]) {
    assert.equal(schema.additionalProperties, false);
    for (const field of Object.values(schema.properties)) assert.ok(field.description);
  }
  assert.equal(personaSwitchSchema.properties.reason.maxLength, 1000);
  assert.throws(() => admitToolInput("larva_persona_switch", personaSwitchSchema,
    { persona_id: "alice", reason: "x".repeat(1001) }), { code: "LARVA_BAD_INPUT" });
  assert.throws(() => admitToolInput("search_mentions", searchMentionsSchema, { query: "alice", path: [""] }),
    { code: "LARVA_BAD_INPUT" });
  assert.deepEqual(admitToolInput("search_mentions", searchMentionsSchema, { query: "", path: ["personas"] }),
    { query: "", path: ["personas"] });
  const slice = { task_id: "/tmp/child.jsonl", run_epoch: "epoch", source: "prompt", offset: 0, length: 4000 } satisfies RunTextSliceQuery;
  assert.deepEqual(admitToolInput<SubagentPanelToolInput>("larva_subagent_panel", subagentPanelSchema, { slice }), { slice });
  assert.deepEqual(admitToolInput("larva_subagent_panel", subagentPanelSchema,
    { slice: { task_id: slice.task_id, source: "output" } }), { slice: { task_id: slice.task_id, source: "output" } });
  for (const changes of [{ offset: -1 }, { length: 0 }, { length: 4001 }, { length: 1.5 }, { source: "timeline" }, { extra: true }]) {
    assert.throws(() => admitToolInput("larva_subagent_panel", subagentPanelSchema, { slice: { ...slice, ...changes } }),
      { code: "LARVA_BAD_INPUT" });
  }
});

test("only the spawn schema advertises an optional per-run model", () => {
  const schema = commonToolSchemas.larva_subagent;
  assert.deepEqual(schema.required, ["persona_id", "task"]);
  assert.equal(Object.hasOwn(schema.properties.model, "default"), false);
  assert.match(schema.properties.model.description, /Omit by default; override only for a compelling reason\. Persona may be tuned to its declared model\. Caller assumes compatibility, quality, cost and data exposure risks, including sending history to another provider on resume\. This run only\./);
  const args = { persona_id: "alice", task: "Work.", model: "other/org/model" };
  assert.deepEqual(admitToolInput("larva_subagent", schema, args), args);
  for (const [name, schema] of Object.entries(commonToolSchemas)) {
    if (name !== "larva_subagent") assert.equal(Object.hasOwn(schema.properties, "model"), false, name);
  }
});

test("subagent send admits both delivery modes and rejects missing or transport-only fields", () => {
  const schema = commonToolSchemas.larva_subagent_send;
  const minimal = { task_id: "/tmp/child.jsonl", message: "Proceed." } satisfies SubagentSendToolInput;
  const admit = (input: unknown) => admitToolInput<SubagentSendToolInput>("larva_subagent_send", schema, input);
  assert.deepEqual(admit(minimal), minimal);
  for (const delivery of ["steer", "follow_up"] as const) {
    const guarded = { ...minimal, delivery, expected_run_epoch: "epoch" };
    assert.deepEqual(admit(guarded), guarded);
  }
  for (const invalid of [{ task_id: minimal.task_id }, { message: minimal.message }, { ...minimal, message: "" },
    { ...minimal, delivery: "report" }, { ...minimal, expected_run_epoch: "" },
    { ...minimal, wait_for_completion: true }, { ...minimal, parent_persona_id: "alice" }, { ...minimal, model: "other/model" }]) {
    assert.throws(() => admit(invalid), { code: "LARVA_BAD_INPUT" });
  }
});

test("parent uplink schema and runtime enforce structural and code-point limits", () => {
  const validate = new Ajv2020({ strict: true }).compile(parentToolSchema);
  const admit = (input: unknown) => admitToolInput<ParentToolInput>("larva_parent", parentToolSchema, input);
  const max = "🔎".repeat(16_000);
  for (const mode of ["report", "notify", "ask"] as const) {
    const valid = { mode, message: max };
    assert.equal(validate(valid), true, JSON.stringify(validate.errors));
    assert.deepEqual(admit(valid), valid);
  }
  for (const invalid of [{ mode: "ask" }, { message: "Hello." }, { mode: "steer", message: "Hello." },
    { mode: "ask", message: "" }, { mode: "report", message: `${max}x` },
    { mode: "notify", message: "x".repeat(16_001) }, { mode: "notify", message: "" },
    { mode: "ask", message: "Continue?", task_id: "/tmp/other.jsonl" }]) {
    assert.equal(validate(invalid), false);
    assert.throws(() => admit(invalid), { code: "LARVA_BAD_INPUT" });
  }
});

test("runtime admission rejects lone surrogates in tool strings, including array items", () => {
  for (const message of ["\uD800", "\uDC00\n"]) {
    for (const mode of ["report", "notify", "ask"]) {
      assert.throws(() => admitToolInput("larva_parent", parentToolSchema, { mode, message }), { code: "LARVA_BAD_INPUT" });
    }
    assert.throws(() => admitToolInput("larva_subagent_send", commonToolSchemas.larva_subagent_send,
      { task_id: "/tmp/child.jsonl", message }), { code: "LARVA_BAD_INPUT" });
    assert.throws(() => admitToolInput("search_mentions", searchMentionsSchema, { query: "", path: [message] }),
      { code: "LARVA_BAD_INPUT" });
  }
});

function runBuild(cwd: string, ...args: string[]) {
  const result = spawnSync(process.execPath, ["scripts/build.mjs", ...args], { cwd, encoding: "utf8", timeout: 15_000 });
  assert.ifError(result.error);
  return result;
}

function buildFixture(t: { after: (fn: () => void) => void }) {
  // Keep the fixture inside the worktree and let it resolve this install's esbuild.
  const fixture = mkdtempSync(join(root, "node_modules/.foundation-build-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  mkdirSync(join(fixture, "scripts"));
  copyFileSync(join(root, "scripts/build.mjs"), join(fixture, "scripts/build.mjs"));
  copyFileSync(join(root, "package.json"), join(fixture, "package.json"));
  const skill = "plugins/codex/skills/larva-subagent/SKILL.md";
  mkdirSync(dirname(join(fixture, skill)), { recursive: true });
  copyFileSync(join(root, skill), join(fixture, skill));
  return {
    path: fixture,
    write(file: string, text: string) {
      const path = join(fixture, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    },
    read(file: string) { return readFileSync(join(fixture, file), "utf8"); },
  };
}

test("build check validates the repository and accepts a tree with no runtime entrypoints", t => {
  const actual = runBuild(root, "--check-only");
  assert.equal(actual.status, 0, actual.stderr);
  const fixture = buildFixture(t);
  const clean = runBuild(fixture.path, "--check-only");
  assert.equal(clean.status, 0, clean.stderr);
  const manifest = JSON.parse(fixture.read("package.json"));
  for (const invalidMetadata of [
    { dependencies: { example: "1.0.0" } },
    { devDependencies: { ...manifest.devDependencies, esbuild: "^0.28.2" } },
    { repository: { type: "git" } },
    { repository: { type: "git", url: "https://github.com/Tefx/larva.git" } },
    { repository: { type: "git", url: "git+https://github.com/Tefx/larva.git", directory: "packages/larva" } },
  ]) {
    fixture.write("package.json", JSON.stringify({ ...manifest, ...invalidMetadata }));
    const invalid = runBuild(fixture.path, "--check-only");
    assert.equal(invalid.status, 1, invalid.stderr);
    assert.match(invalid.stderr, /package\.json does not match/);
  }
});

test("build check rejects TUI references in headless source, old bundles, and new headless bundles", t => {
  const fixture = buildFixture(t);
  const leak = 'export const dependency = "@earendil-works/pi-tui";\n';
  for (const file of ["src/core/nested/headless.ts", "src/store/index.ts", "src/runtime/index.ts", "src/activity/index.ts", "dist/nested/stale.mjs", "plugins/codex/dist/stale.mjs", "src/mcp-server.ts"]) {
    fixture.write(file, leak);
    const result = runBuild(fixture.path, "--check-only");
    assert.equal(result.status, 1, `${file}: ${result.stderr}`);
    assert.match(result.stderr, /must not reference @earendil-works\/pi-tui/);
    assert.ok(result.stderr.includes(file === "src/mcp-server.ts" ? "dist/mcp-server.mjs" : file));
    rmSync(join(fixture.path, file));
  }
  fixture.write("src/child-rpc-preload.ts", 'export { parse } from "yaml";\n');
  const yamlPreload = runBuild(fixture.path, "--check-only");
  assert.equal(yamlPreload.status, 1, yamlPreload.stderr);
  assert.match(yamlPreload.stderr, /child-rpc-preload\.mjs must not include YAML modules/);
});

test("dist-only and full replace stale bundles, only full updates Codex, and check-only leaves outputs alone", t => {
  const fixture = buildFixture(t);
  const pluginManifest = "plugins/codex/.codex-plugin/plugin.json";
  const packageVersion: string = JSON.parse(fixture.read("package.json")).version;
  fixture.write(pluginManifest, '{"name":"larva","version":"0.0.0"}\n');
  fixture.write("src/pi-extension.ts", 'export { Text } from "@earendil-works/pi-tui";\n');
  fixture.write("src/cli.ts", '#!/usr/bin/env node\nconsole.log(__LARVA_VERSION__);\n');
  for (const path of ["src/ui/codex-mentions.ts", "src/core/predicates.ts"]) {
    fixture.write(path, readFileSync(join(root, path), "utf8"));
  }
  fixture.write("src/mcp-server.ts", `
import { format } from "util";
export { CODEX_INITIALIZE_INSTRUCTIONS } from "./ui/codex-mentions.ts";
export const version = __LARVA_VERSION__;
const { basename } = require("path");
if (import.meta.main) console.log(format("%s %s", basename(process.argv[1]), version));
`);
  const preloadSource = "src/child-rpc-preload.ts";
  const shared = ["child-rpc-preload.mjs", "mcp-server.mjs", "pi-extension.js"];
  const rootBundles = [...shared, "cli.mjs"].sort();
  const rootStale = "dist/.gitignore";
  const codexStale = "plugins/codex/dist/old.mjs";
  const previous = "previous output\n";
  fixture.write(rootStale, previous);
  fixture.write(codexStale, previous);
  fixture.write("dist/cli.mjs", previous);

  const failed = runBuild(fixture.path);
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /child-rpc-preload\.ts/);
  for (const path of [rootStale, codexStale, "dist/cli.mjs"]) assert.equal(fixture.read(path), previous);
  fixture.write(preloadSource, 'export { format } from "node:util";\n');

  const check = runBuild(fixture.path, "--check-only");
  assert.equal(check.status, 0, check.stderr);
  assert.deepEqual(readdirSync(join(fixture.path, "dist")).sort(), [".gitignore", "cli.mjs"]);
  for (const path of [rootStale, codexStale, "dist/cli.mjs"]) assert.equal(fixture.read(path), previous);

  const dist = runBuild(fixture.path, "--dist-only");
  assert.equal(dist.status, 0, dist.stderr);
  assert.deepEqual(readdirSync(join(fixture.path, "dist")).sort(), rootBundles);
  assert.deepEqual(readdirSync(join(fixture.path, "plugins/codex/dist")), ["old.mjs"]);
  assert.equal(fixture.read(codexStale), previous);
  assert.equal(JSON.parse(fixture.read(pluginManifest)).version, "0.0.0");
  const cli = join(fixture.path, "dist/cli.mjs");
  assert.match(fixture.read("dist/cli.mjs"), /^#!\/usr\/bin\/env node\n[^#]/);
  assert.notEqual(statSync(cli).mode & 0o111, 0);
  const invoked = spawnSync(process.execPath, [cli], { encoding: "utf8", timeout: 5_000 });
  assert.ifError(invoked.error);
  assert.equal(invoked.status, 0, invoked.stderr);
  assert.equal(invoked.stdout.trim(), packageVersion);
  assert.match(fixture.read("dist/mcp-server.mjs"), /from "node:util"/);
  const mcpEntry = spawnSync(process.execPath, ["dist/mcp-server.mjs"], { cwd: fixture.path, encoding: "utf8", timeout: 5_000 });
  assert.ifError(mcpEntry.error);
  assert.equal(mcpEntry.status, 0, mcpEntry.stderr);
  assert.equal(mcpEntry.stdout.trim(), `mcp-server.mjs ${packageVersion}`);
  const mcpImport = spawnSync(process.execPath, ["--input-type=module", "-e",
    'import { CODEX_INITIALIZE_INSTRUCTIONS } from "./dist/mcp-server.mjs"; process.stdout.write(CODEX_INITIALIZE_INSTRUCTIONS)'], {
    cwd: fixture.path, encoding: "utf8", timeout: 5_000,
  });
  assert.ifError(mcpImport.error);
  assert.equal(mcpImport.status, 0, mcpImport.stderr);
  assert.equal(mcpImport.stdout, fixture.read("plugins/codex/skills/larva-subagent/SKILL.md"));

  fixture.write(rootStale, previous);
  fixture.write("dist/stale.mjs", 'import "@earendil-works/pi-tui";\n');
  const full = runBuild(fixture.path);
  assert.equal(full.status, 0, full.stderr);
  assert.equal(JSON.parse(fixture.read(pluginManifest)).version, packageVersion);
  assert.deepEqual(readdirSync(join(fixture.path, "dist")).sort(), rootBundles);
  assert.deepEqual(readdirSync(join(fixture.path, "plugins/codex/dist")).sort(), [...shared, "package.json"].sort());
  for (const name of shared) assert.equal(fixture.read(`plugins/codex/dist/${name}`), fixture.read(`dist/${name}`));
  assert.deepEqual(JSON.parse(fixture.read("plugins/codex/dist/package.json")), { type: "module" });
  assert.ok(fixture.read("dist/mcp-server.mjs").includes(JSON.stringify(packageVersion)));
  assert.match(fixture.read("dist/pi-extension.js"), /from "@earendil-works\/pi-tui"/);
});
