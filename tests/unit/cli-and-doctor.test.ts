import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { CliJsonEnvelope } from "../../src/core/errors.ts";
import type { DoctorReport, GcReport, PersonaSpec, PersonaSummary } from "../../src/core/types.ts";
import { loadDiskModelMap } from "../../src/store/model-map.ts";
import { dispatchCli } from "../../src/surfaces/cli-commands.ts";
import { runDoctor } from "../../src/surfaces/doctor.ts";

const npmBin = fileURLToPath(new URL("../../node_modules/.bin", import.meta.url));
const day = 86_400_000;
const baseModel = "fixture-provider/team/model";

function persona(id: string, model = baseModel) {
  return { id, description: `Role for ${id}`, model, prompt: `Help ${id} at the café.` };
}

async function writeJson(path: string, value: unknown) {
  await writeFile(path, JSON.stringify(value));
}

async function fixture(use: (setup: {
  root: string; home: string; agent: string; env: NodeJS.ProcessEnv;
}) => Promise<void>) {
  const temporary = await mkdtemp(join(tmpdir(), "larva-cli-"));
  try {
    const root = await realpath(temporary);
    const home = join(root, "larva");
    const agent = join(root, ".pi", "agent");
    await mkdir(home);
    await mkdir(agent, { recursive: true });
    await use({ root, home, agent, env: { LARVA_HOME: home, HOME: root, PI_CODING_AGENT_DIR: agent, PATH: npmBin } });
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

type DispatchOptions = Partial<Parameters<typeof dispatchCli>[1]>;

async function invoke(args: string[], env: NodeJS.ProcessEnv, options: DispatchOptions = {}) {
  let stdout = "";
  let stderr = "";
  const exit = await dispatchCli(args, {
    env,
    runMcp: () => assert.fail("Unexpected MCP dispatch"),
    stdout: { write: value => { stdout += value; } },
    stderr: { write: value => { stderr += value; } },
    version: "2.3.4",
    ...options,
  });
  return { exit, stdout, stderr };
}

async function json<T>(args: string[], env: NodeJS.ProcessEnv, exit = 0, options: DispatchOptions = {}) {
  const result = await invoke([...args, "--json"], env, options);
  assert.equal(result.stderr, "");
  assert.equal(result.exit, exit, result.stdout);
  const envelope: CliJsonEnvelope<T> = JSON.parse(result.stdout);
  return envelope;
}

async function success<T>(args: string[], env: NodeJS.ProcessEnv, options?: DispatchOptions): Promise<T> {
  const envelope = await json<T>(args, env, 0, options);
  assert.equal(envelope.ok, true);
  assert.deepEqual(Object.keys(envelope).sort(), ["data", "ok"]);
  return envelope.data;
}

async function failure(args: string[], env: NodeJS.ProcessEnv, exit: number, code: string, options?: DispatchOptions) {
  const envelope = await json(args, env, exit, options);
  assert.equal(envelope.ok, false);
  assert.deepEqual(Object.keys(envelope).sort(), ["error", "ok"]);
  assert.equal(envelope.error.code, code);
  return envelope.error;
}

function stdin(...chunks: (string | Uint8Array)[]) {
  return (async function* () { yield* chunks; })();
}

async function registry(agent: string) {
  await writeJson(join(agent, "models.json"), { providers: { "fixture-provider": {
    baseUrl: "https://id.example.com", api: "openai-completions", models: [{ id: "team/model" }],
  } } });
}

test("persona validates and installs file and directory inputs; get and list project canonical data", async () => {
  await fixture(async ({ root, home, env }) => {
    const input = join(root, "input");
    await mkdir(input);
    const bob = join(input, "bob.json");
    await writeJson(bob, persona("bob"));
    const aliceMd = join(input, "alice.md");
    const aliceJson = join(root, "alice.json");
    await writeFile(aliceMd, "---\n? description\n: Role for alice\n? 'model'\n: fixture-provider/team/model\n---\nHelp alice.\n");
    await writeJson(aliceJson, { ...persona("alice"), prompt: "Help alice." });
    const [alice] = await success<PersonaSpec[]>(["persona", "validate", aliceJson], env);
    assert.deepEqual(await success(["persona", "validate", aliceMd], env), [alice]);
    const validated = await success<PersonaSpec[]>(["persona", "validate", bob], env);
    assert.deepEqual(validated.map(item => item.id), ["bob"]);
    assert.match(validated[0].spec_digest, /^sha256:[0-9a-f]{64}$/);
    assert.deepEqual(await readdir(home), []);
    assert.deepEqual((await success<PersonaSpec[]>(["persona", "validate", input], env)).map(item => item.id), ["alice", "bob"]);
    assert.deepEqual(await success(["persona", "put", bob], env), { committed_ids: ["bob"], pruned_ids: [] });
    assert.deepEqual(await success(["persona", "get", "bob"], env), validated[0]);
    assert.deepEqual(await success(["persona", "put", input], env), { committed_ids: ["alice", "bob"], pruned_ids: [] });
    assert.deepEqual(await success(["persona", "get", "alice"], env), alice);

    const summaries = await success<PersonaSummary[]>(["persona", "list"], env);
    assert.deepEqual(summaries.map(item => item.id), ["alice", "bob"]);
    assert.ok(summaries.every(item => !("prompt" in item) && !("tools" in item)));
    const full = await success<PersonaSpec[]>(["persona", "list", "--query", "ALICE", "--full"], env);
    assert.deepEqual(full.map(item => [item.id, item.prompt, item.tools]), [["alice", "Help alice.", { allow: [], deny: [] }]]);

    // An invalid sibling must stop a directory put before either replacing or pruning anything.
    await writeFile(join(input, "carol.json"), "not JSON");
    await writeJson(bob, { ...persona("bob"), prompt: "changed" });
    await failure(["persona", "put", input, "--prune"], env, 1, "LARVA_PERSONA_INVALID");
    assert.deepEqual(await success(["persona", "get", "bob"], env), validated[0]);
  });
});

test("persona CLI renders human output and sorts query matches by ID rather than relevance", async () => {
  await fixture(async ({ env }) => {
    const alice = { ...persona("alice"), description: "Supports bob" };
    const bob = persona("bob");
    const validate = await invoke(["persona", "validate", "-"], env, { stdin: stdin(JSON.stringify(bob)) });
    assert.deepEqual(validate, { exit: 0, stdout: "Validated 1 persona(s).\nbob\n", stderr: "" });
    for (const spec of [bob, alice]) {
      const put = await invoke(["persona", "put", "-"], env, { stdin: stdin(JSON.stringify(spec)) });
      assert.deepEqual(put, { exit: 0, stdout: `Installed: ${spec.id}\nPruned: none\n`, stderr: "" });
    }
    const matched = ["persona", "list", "--query", "bob"];
    for (const flags of [[], ["--full"]]) {
      const args = [...matched, ...flags];
      const items = await success<(PersonaSummary | PersonaSpec)[]>(args, env);
      assert.deepEqual(items.map(({ id }) => id), ["alice", "bob"]);
      assert.equal(items.every(item => "prompt" in item), flags.length > 0);
      const result = await invoke(args, env);
      assert.equal(result.exit, 0);
      assert.equal(result.stderr, "");
      if (flags.length === 0) {
        const [header, ...rows] = result.stdout.trimEnd().split("\n");
        assert.match(header, /^ID\s+MODEL/);
        assert.deepEqual(rows.map(row => row.split("\t")[0]), ["alice", "bob"]);
        assert.ok(!result.stdout.includes(bob.prompt));
      } else {
        assert.ok(result.stdout.includes(alice.prompt));
        assert.ok(result.stdout.indexOf(alice.prompt) < result.stdout.indexOf(bob.prompt));
      }
    }
    const get = await invoke(["persona", "get", "bob"], env);
    assert.equal(get.exit, 0);
    assert.ok(get.stdout.includes(bob.prompt));
    assert.deepEqual(await invoke(["persona", "rm", "bob"], env), { exit: 0, stdout: "Removed: bob\n", stderr: "" });
    assert.deepEqual(await invoke(matched, env), { exit: 0, stdout: "ID\tMODEL\tTHINKING\tCAN SPAWN\tDESCRIPTION\nalice\tfixture-provider/team/model\tmedium\tno\tSupports bob\n", stderr: "" });
    assert.match((await invoke(["persona", "list", "--query", "no-match"], env)).stdout, /No matching personas/);
  });
});

test("persona CLI shows only nonempty exposure in full views and keeps summaries unchanged", async () => {
  await fixture(async ({ env }) => {
    const alice = persona("alice");
    const options = (spec: unknown): DispatchOptions => ({ stdin: stdin(JSON.stringify(spec)) });
    const get = ["persona", "get", "alice"];
    const list = ["persona", "list"];
    const validate = ["persona", "validate", "-"];
    const put = ["persona", "put", "-"];
    let legacy: PersonaSpec | undefined;
    for (const [authored, tools, toolsLine] of [
      [alice, { allow: [], deny: [] }, "Tools allowed: all; denied: none"],
      [{ ...alice, tools: { expose: [] } }, { allow: [], deny: [] }, "Tools allowed: all; denied: none"],
      [
        { ...alice, tools: { allow: ["mcp__notes__*"], deny: ["mcp__notes__write"], expose: ["mcp__notes__write", "mcp__notes__read*"] } },
        { allow: ["mcp__notes__*"], deny: ["mcp__notes__write"], expose: ["mcp__notes__read*", "mcp__notes__write"] },
        "Tools allowed: mcp__notes__*; denied: mcp__notes__write; exposed: mcp__notes__read*, mcp__notes__write",
      ],
    ] as const) {
      assert.deepEqual(await invoke(validate, env, options(authored)), {
        exit: 0, stdout: "Validated 1 persona(s).\nalice\n", stderr: "",
      });
      const [canonical] = await success<PersonaSpec[]>(validate, env, options(authored));
      const { spec_digest } = canonical;
      assert.match(spec_digest, /^sha256:[0-9a-f]{64}$/);
      const summary = { id: alice.id, description: alice.description, model: alice.model, thinking: "medium", can_spawn: false, spec_digest };
      assert.deepEqual(canonical, { ...summary, prompt: alice.prompt, tools });
      if (!("expose" in tools)) {
        legacy ??= canonical;
        assert.deepEqual(canonical, legacy);
      }

      assert.deepEqual(await invoke(put, env, options(authored)), {
        exit: 0, stdout: "Installed: alice\nPruned: none\n", stderr: "",
      });
      assert.deepEqual(await success(put, env, options(authored)), { committed_ids: ["alice"], pruned_ids: [] });
      const fullText = `alice (${spec_digest})\n${alice.description}\nModel: ${baseModel}; thinking: medium; can spawn: no\n${toolsLine}\n\n${alice.prompt}\n`;
      for (const args of [get, [...list, "--full"]]) {
        assert.deepEqual(await invoke(args, env), { exit: 0, stdout: fullText, stderr: "" });
      }
      assert.deepEqual(await success(get, env), canonical);
      assert.deepEqual(await success([...list, "--full"], env), [canonical]);
      assert.deepEqual(await invoke(list, env), {
        exit: 0, stdout: `ID\tMODEL\tTHINKING\tCAN SPAWN\tDESCRIPTION\nalice\t${baseModel}\tmedium\tno\t${alice.description}\n`, stderr: "",
      });
      assert.deepEqual(await success(list, env), [summary]);
    }

    const installed = await success(get, env);
    const invalid = { ...alice, tools: { expose: ["*"] } };
    for (const args of [validate, put]) {
      assert.deepEqual(await invoke(args, env, options(invalid)), {
        exit: 1, stdout: "", stderr: "LARVA_PERSONA_INVALID: tools.expose contains an invalid entry.\n",
      });
      assert.equal((await failure(args, env, 1, "LARVA_PERSONA_INVALID", options(invalid))).message,
        "tools.expose contains an invalid entry.");
    }
    assert.deepEqual(await success(get, env), installed);
  });
});

test("persona puts and reads accept exactly 1 MiB and reject oversized persona files before commit", async () => {
  await fixture(async ({ root, home, env }) => {
    const input = join(root, "alice.json");
    const text = JSON.stringify(persona("alice"));
    const exact = text.padEnd(text.length + 1_048_576 - Buffer.byteLength(text));
    await writeFile(input, exact);
    await success(["persona", "put", input], env);
    assert.equal((await success<PersonaSpec>(["persona", "get", "alice"], env)).id, "alice");
    await writeFile(input, exact + " ");
    await failure(["persona", "put", input], env, 1, "LARVA_PERSONA_INVALID");
    const installed = join(home, "personas", "alice.json");
    assert.equal(await readFile(installed, "utf8"), exact);
    await writeFile(installed, exact + " ");
    await failure(["persona", "get", "alice"], env, 1, "LARVA_PERSONA_INVALID");
  });
});

test("persona stdin preserves split UTF-8, prune requires a directory, and rm prechecks every ID", async () => {
  await fixture(async ({ root, home, env }) => {
    const bob = persona("bob");
    const bytes = Buffer.from(JSON.stringify(bob));
    const split = bytes.indexOf(0xc3) + 1;
    const validated = await success<PersonaSpec[]>(["persona", "validate", "-"], env, {
      stdin: stdin(bytes.subarray(0, split), bytes.subarray(split)),
    });
    assert.equal(validated[0].prompt, bob.prompt);
    const markdown = "---\nid: bob\ndescription: Role for bob\nmodel: fixture-provider/team/model\n---\nHelp bob at the café.\n";
    await success(["persona", "put", "-"], env, { stdin: stdin(markdown) });
    assert.deepEqual(await success(["persona", "get", "bob"], env), validated[0]);
    await failure(["persona", "validate", "-"], env, 1, "LARVA_PERSONA_INVALID", { stdin: stdin(Buffer.from([0xff])) });
    await failure(["persona", "put", "-", "--prune"], env, 1, "LARVA_BAD_INPUT", {
      stdin: { [Symbol.asyncIterator]() { return assert.fail("Prune must not try to read stdin"); } },
    });

    const input = join(root, "input");
    await mkdir(input);
    const alice = join(input, "alice.json");
    await writeJson(alice, persona("alice"));
    await writeJson(join(input, "carol.json"), persona("carol"));
    await failure(["persona", "put", alice, "--prune"], env, 1, "LARVA_BAD_INPUT");
    assert.deepEqual(await success(["persona", "put", input, "--prune"], env), {
      committed_ids: ["alice", "carol"], pruned_ids: ["bob"],
    });
    await failure(["persona", "rm", "alice", "missing"], env, 1, "LARVA_PERSONA_NOT_FOUND");
    assert.deepEqual((await readdir(join(home, "personas"))).sort(), ["alice.json", "carol.json"]);
    await writeFile(join(home, "personas", "alice.md"), "conflicting format");
    assert.deepEqual(await success(["persona", "rm", "alice", "carol"], env), { removed_ids: ["alice", "carol"] });
    assert.deepEqual(await readdir(join(home, "personas")), []);
  });
});

test("doctor checks the selected profile against the real Pi catalog and stays read-only", async () => {
  await fixture(async ({ root, home, agent, env }) => {
    const personas = join(home, "personas");
    await mkdir(personas);
    const installed = join(personas, "alice.json");
    const literal = persona("alice");
    await writeJson(installed, literal);
    await registry(agent);
    const initial = await success<DoctorReport>(["doctor"], env);
    const { version } = JSON.parse(await readFile(new URL("../../node_modules/@earendil-works/pi-coding-agent/package.json", import.meta.url), "utf8"));
    assert.deepEqual(initial, {
      ok: true, larva_home: home, profile: "default", personas_checked: 1, diagnostics: [],
      pi: { path: await realpath(join(npmBin, "pi")), node_path: await realpath(process.execPath), version },
    });

    const human = await invoke(["doctor"], env);
    assert.equal(human.exit, 0);
    assert.equal(human.stderr, "");
    assert.match(human.stdout, /Larva health check passed/);
    assert.match(human.stdout, /personas checked: 1/);
    assert.ok(initial.pi);
    assert.ok(human.stdout.includes(`\nPi: ${initial.pi.path} (${version}).\nNode: ${initial.pi.node_path}.\n`), human.stdout);

    // Only the second Persona needs mapping. A successful profile must check both.
    const bobPath = join(personas, "bob.json");
    const bob = persona("bob", "alias/team/model");
    await writeJson(bobPath, bob);
    await failure(["doctor"], env, 1, "LARVA_MODEL_UNAVAILABLE");
    const defaultMap = join(home, "model-map.json");
    const profileMap = join(home, "model-map.ci.json");
    await writeJson(defaultMap, { models: { [bob.model]: { provider: "fixture-provider", model_id: "missing" } } });
    const prefixMap = { prefix_rules: [{ from_prefix: "alias/", to_provider: "fixture-provider", to_model_id_prefix: "" }] };
    await writeJson(profileMap, prefixMap);
    const passing = await success<DoctorReport>(["doctor", "--profile", "ci"], env);
    assert.deepEqual(passing, { ...initial, profile: "ci", personas_checked: 2 });
    assert.deepEqual(await loadDiskModelMap(home, profileMap), prefixMap);

    const inside = join(home, "routes.json");
    const outside = join(root, "routes.json");
    await writeJson(inside, prefixMap);
    await writeJson(outside, prefixMap);
    await rm(profileMap);
    await symlink(inside, profileMap);
    assert.deepEqual(await loadDiskModelMap(home, profileMap), prefixMap);
    assert.deepEqual(await runDoctor({ env, profile: "ci" }), passing);
    await rm(profileMap);
    await symlink(outside, profileMap);
    for (const dangling of [false, true]) {
      if (dangling) await rm(outside);
      await assert.rejects(loadDiskModelMap(home, profileMap), { code: "LARVA_MODEL_MAP_INVALID" });
      const report = await runDoctor({ env, profile: "ci" });
      assert.equal(report.ok, false);
      assert.deepEqual(report.diagnostics.map(({ code, path }) => [code, path]), [["LARVA_MODEL_MAP_INVALID", profileMap]]);
    }
    await rm(profileMap);
    await rm(inside);
    await writeJson(profileMap, prefixMap);
    await failure(["doctor"], env, 1, "LARVA_MODEL_UNAVAILABLE");
    await writeJson(defaultMap, prefixMap);
    assert.equal((await runDoctor({ env })).ok, true);
    const missing = await failure(["doctor", "--profile", "missing"], env, 1, "LARVA_MODEL_MAP_INVALID");
    const missingReport = await runDoctor({ env, profile: "missing" });
    assert.deepEqual(missing.details, missingReport);
    assert.deepEqual(missingReport.diagnostics.map(item => item.path), [join(home, "model-map.missing.json")]);
    assert.deepEqual((await readdir(home)).sort(), ["model-map.ci.json", "model-map.json", "personas"]);
    assert.deepEqual((await readdir(agent)).sort(), ["models.json"]);
    assert.equal(await readFile(installed, "utf8"), JSON.stringify(literal));
    assert.equal(await readFile(bobPath, "utf8"), JSON.stringify(bob));
  });
});

test("doctor uses the base Pi catalog instead of the capsule and expands tilde paths against its supplied HOME", async () => {
  await fixture(async ({ home, agent, env }) => {
    await mkdir(join(home, "personas"));
    await writeJson(join(home, "personas", "alice.json"), persona("alice"));
    await registry(agent);
    const capsule = { ...env, PI_CODING_AGENT_DIR: "~/capsule/agent", LARVA_PI_BASE_AGENT_DIR: "~/.pi/agent" };
    assert.equal((await success<DoctorReport>(["doctor"], capsule)).personas_checked, 1);
    await failure(["doctor"], { ...capsule, LARVA_PI_BASE_AGENT_DIR: undefined }, 1, "LARVA_MODEL_UNAVAILABLE");
    assert.equal((await success<DoctorReport>(["doctor"], { ...env, PI_CODING_AGENT_DIR: "~/.pi/agent" })).ok, true);
  });
});

test("doctor reports broken and conflicting personas, bad config, malformed unselected maps, and symlinks", async () => {
  await fixture(async ({ home, agent, env }) => {
    const personas = join(home, "personas");
    await mkdir(personas);
    await registry(agent);
    await writeJson(join(personas, "alice.json"), persona("alice", "missing/model"));
    await writeFile(join(personas, "broken.json"), "{");
    await writeJson(join(personas, "conflict.json"), persona("conflict"));
    await writeFile(join(personas, "conflict.md"), "---\n");
    const config = join(home, "config.json");
    const invalidMap = join(home, "model-map.invalid.json");
    const syntaxMap = join(home, "model-map.syntax.json");
    const badName = join(home, "model-map.BAD.json");
    const emptyName = join(home, "model-map..json");
    const link = join(home, "model-map.link.json");
    const defaultLink = join(home, "model-map.json");
    const selected = join(home, "model-map.ci.json");
    await symlink(join(home, "missing-config"), config);
    await writeJson(invalidMap, { unknown: true });
    await writeFile(syntaxMap, "{");
    for (const path of [badName, emptyName, selected]) await writeJson(path, {});
    await symlink(selected, link);
    await symlink(join(home, "missing-map"), defaultLink);

    const report = await runDoctor({ env, profile: "ci" });
    assert.equal(report.ok, false);
    assert.equal(report.personas_checked, 1);
    assert.deepEqual(report.diagnostics.filter(item => item.code === "LARVA_MODEL_MAP_INVALID").map(item => item.path).sort(),
      [badName, defaultLink, emptyName, invalidMap, syntaxMap].sort());
    assert.deepEqual(report.diagnostics.filter(item => item.persona_id).map(item => [item.persona_id, item.code]), [
      ["broken", "LARVA_PERSONA_INVALID"], ["conflict", "LARVA_PERSONA_CONFLICT"], ["alice", "LARVA_MODEL_UNAVAILABLE"],
    ]);
    assert.deepEqual((await failure(["doctor", "--profile", "ci"], env, 1, "LARVA_CONFIG_INVALID")).details, report);
    const human = await invoke(["doctor", "--profile", "ci"], env);
    assert.equal(human.exit, 1);
    assert.equal(human.stdout, "");
    const lines = human.stderr.split("\n");
    assert.ok(report.pi);
    assert.ok(lines.includes(`Node: ${report.pi.node_path}.`), human.stderr);
    for (const { path, persona_id, code, message } of report.diagnostics) {
      assert.ok(lines.includes(`${path ?? persona_id}: ${code}: ${message}`));
    }
  });
});

test("doctor distinguishes a missing persona directory from a dangling link and checks all state directory modes", async () => {
  await fixture(async ({ home, env }) => {
    const personas = join(home, "personas");
    const state = join(home, "state");
    assert.equal((await runDoctor({ env })).ok, true);
    await symlink(join(home, "missing-personas"), personas);
    await mkdir(state);
    const dirs = ["sessions", "capsules", "artifacts"].map(name => join(state, name));
    for (const [path, mode] of dirs.map((path, i) => [path, [0o755, 0o770, 0o701][i]] as const)) {
      await mkdir(path);
      await chmod(path, mode);
    }
    const report = await runDoctor({ env });
    assert.equal(report.ok, false);
    assert.deepEqual(report.diagnostics.map(({ code, path }) => [code, path]), [
      ["LARVA_PERSONA_INVALID", personas], ...dirs.map(path => ["LARVA_CONFIG_INVALID", path]),
    ]);
    assert.match(report.diagnostics[0].message, /dangling symlink/);
    assert.deepEqual(report.diagnostics.slice(1).map(item => item.message.match(/found (\d+)/)?.[1]), ["0755", "0770", "0701"]);
    assert.ok((await lstat(personas)).isSymbolicLink());
    assert.equal((await lstat(dirs[0])).mode & 0o777, 0o755);
    await rm(personas);
    await mkdir(personas);
    const dangling = join(personas, "dangling.json");
    await symlink(join(home, "missing.json"), dangling);
    for (const path of dirs) await chmod(path, 0o700);
    assert.deepEqual((await runDoctor({ env })).diagnostics.map(item => item.path), [dangling]);
    await rm(dangling);
    assert.equal((await runDoctor({ env })).ok, true);
  });
});

test("doctor rejects an invalid state root without following it and checks base models without personas", async () => {
  await fixture(async ({ home, root, env }) => {
    const state = join(home, "state"), outside = join(root, "outside");
    const base = join(root, "base"), models = join(base, "models.json");
    const supplied = { ...env, LARVA_PI_BASE_AGENT_DIR: "~/base" };
    await mkdir(join(outside, "sessions"), { recursive: true }); // Invalid mode if doctor followed the link.
    await mkdir(base);
    await symlink(outside, state);
    await symlink(join(base, "missing.json"), models);
    for (const kind of ["link", "file"] as const) {
      if (kind === "file") {
        await rm(state);
        await writeFile(state, "not a state directory");
      }
      const details = (await failure(["doctor"], supplied, 1, "LARVA_CONFIG_INVALID")).details as DoctorReport;
      assert.equal(details.personas_checked, 0);
      assert.deepEqual(details.diagnostics.map(({ code, path }) => [code, path]),
        [["LARVA_CONFIG_INVALID", state], ["LARVA_CONFIG_INVALID", models]]);
      assert.match(details.diagnostics[1].message, /readable regular file of at most 1 MiB/);
    }
    await rm(state);
    await rm(models);
    await writeFile(models, " ".repeat(1_048_577));
    const oversized = await runDoctor({ env: supplied });
    assert.deepEqual(oversized.diagnostics.map(({ path }) => path), [models]);
    await registry(base);
    assert.equal((await success<DoctorReport>(["doctor"], supplied)).ok, true);
    assert.deepEqual(await readdir(home), []);
  });
});

test("doctor reports legacy migration only when there are zero valid personas", async () => {
  await fixture(async ({ root, home, agent, env }) => {
    const legacy = [join(root, ".larva", "registry"), join(root, ".pi", "larva")];
    for (const path of legacy) await mkdir(path, { recursive: true });
    const personas = join(home, "personas");
    const definition = join(personas, "alice.json");
    await mkdir(personas);
    await writeFile(definition, "{");
    const report = await runDoctor({ env });
    assert.equal(report.ok, false);
    assert.equal(report.personas_checked, 0);
    assert.deepEqual(report.diagnostics.slice(1).map(({ path, code }) => [path, code]),
      legacy.map(path => [path, "LARVA_CONFIG_INVALID"]));
    for (const { message } of report.diagnostics.slice(1)) {
      assert.match(message, /Legacy Larva store.*Migrate.*larva persona put/);
      assert.ok(message.includes(personas));
    }
    await writeJson(definition, persona("alice"));
    await registry(agent);
    assert.equal((await success<DoctorReport>(["doctor"], env)).personas_checked, 1);
    for (const path of legacy) assert.ok((await lstat(path)).isDirectory());
  });
});

test("doctor rejects invalid home and named profile and reports an unavailable Pi installation", async () => {
  await fixture(async ({ home, env }) => {
    const invalidHome = { ...env, LARVA_HOME: "relative" };
    const report = await runDoctor({ env: invalidHome });
    assert.equal(report.larva_home, "");
    assert.equal(report.ok, false);
    assert.deepEqual(report.diagnostics.map(item => item.code), ["LARVA_CONFIG_INVALID"]);
    assert.deepEqual((await failure(["doctor"], invalidHome, 1, "LARVA_CONFIG_INVALID")).details, report);
    for (const profile of ["default", "../outside"]) await failure(["doctor", "--profile", profile], env, 1, "LARVA_MODEL_MAP_INVALID");
    const missingPi = { ...env, PATH: "", LARVA_PI_CLI_SCRIPT: join(home, "missing-pi") };
    const noPi = await runDoctor({ env: missingPi });
    assert.equal(noPi.pi, null);
    assert.deepEqual(noPi.diagnostics.map(item => item.code), ["LARVA_CHILD_START_FAILED"]);
    const human = await invoke(["doctor"], missingPi);
    assert.equal(human.exit, 1);
    assert.match(human.stderr, /^Pi: unavailable\.$/m);
    assert.doesNotMatch(human.stderr, /^Node:/m);
    assert.deepEqual(await readdir(home), []);
  });
});

test("doctor fails closed when no executable Node is available", async () => {
  await fixture(async ({ root, env }) => {
    const bin = join(root, "bin");
    await mkdir(bin);
    const pi = await realpath(join(npmBin, "pi"));
    const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
    const modules = dirname(npmBin);
    // Restrict discovery outside the fixture, including the running interpreter
    // and system fallbacks, without modifying the host's Node installation.
    const args = ["--permission", `--allow-fs-read=${root}`, `--allow-fs-read=${modules}`,
      `--allow-fs-read=${await realpath(modules)}`, `--allow-fs-read=${dirname(cli)}`, cli, "doctor", "--json"];
    for (const broken of [false, true]) {
      if (broken) await symlink(join(bin, "removed-node"), join(bin, "node"));
      const child = spawnSync(process.execPath, args, {
        env: { ...env, PATH: bin, LARVA_PI_CLI_SCRIPT: pi }, encoding: "utf8", timeout: 5_000,
      });
      assert.ifError(child.error);
      assert.equal(child.status, 1, child.stderr || child.stdout);
      assert.ok(child.stdout, child.stderr);
      const envelope: CliJsonEnvelope<DoctorReport> = JSON.parse(child.stdout);
      assert.equal(envelope.ok, false);
      assert.equal(envelope.error.code, "LARVA_CHILD_START_FAILED");
      assert.deepEqual(envelope.error.details, {
        ok: false, larva_home: env.LARVA_HOME, profile: "default", pi: null, personas_checked: 0,
        diagnostics: [{ code: "LARVA_CHILD_START_FAILED",
          message: "No executable Node.js found; reinstall Node.js or add its bin directory to PATH." }],
      });
    }
  });
});

test("gc previews age and budget evictions then commits the same eligible deletions", async () => {
  await fixture(async ({ home, env }) => {
    const state = join(home, "state");
    const sessions = join(state, "sessions");
    const artifacts = join(state, "artifacts");
    await mkdir(sessions, { recursive: true, mode: 0o700 });
    await mkdir(artifacts);
    const expired = join(sessions, "expired.jsonl");
    const excess = join(artifacts, "excess.txt");
    const recent = join(artifacts, "recent.txt");
    await writeFile(expired, "old");
    await writeFile(excess, Buffer.alloc(1_048_576));
    await writeFile(recent, "recent");
    const now = Date.now();
    const old = new Date(now - 4 * day);
    const over24Hours = new Date(now - 2 * day);
    await utimes(expired, old, old);
    await utimes(excess, over24Hours, over24Hours);
    await writeJson(join(home, "config.json"), { gc: { max_age_days: 5 } });
    const defaults = await success<GcReport>(["gc", "--dry-run"], env);
    assert.equal(defaults.deleted_sessions + defaults.deleted_artifacts + defaults.deleted_capsules, 0);

    const owner = spawnSync(process.execPath, ["--input-type=module", "--eval", `
      import { createCapsule } from ${JSON.stringify(import.meta.resolve("../../src/store/capsule.ts"))};
      const { root } = await createCapsule({ home: process.env.LARVA_HOME,
        pi_agent_dir: process.env.PI_CODING_AGENT_DIR, extension_sources: [] });
      console.log(root);
    `], { env, encoding: "utf8", timeout: 5_000 });
    assert.ifError(owner.error);
    assert.equal(owner.status, 0, owner.stderr);
    const capsule = owner.stdout.trim();
    const flags = ["--max-age", "3", "--max-bytes", "1048576"];
    const preview = await success<GcReport>(["gc", ...flags, "--dry-run"], env);
    assert.deepEqual(preview, {
      deleted_sessions: 1, deleted_artifacts: 1, deleted_capsules: 1,
      freed_bytes: 1_048_579, remaining_bytes: 6, protected_bytes: 6,
      budget_met: true, unreconciled_capsules: [],
    });
    const dry = await invoke(["gc", ...flags, "--dry-run"], env);
    assert.equal(dry.exit, 0);
    assert.equal(dry.stdout.split("\n")[0], "Dry run: would delete 1 session(s), 1 artifact(s), and 1 capsule(s).");
    assert.deepEqual(await readdir(sessions), ["expired.jsonl"]);
    assert.equal((await lstat(excess)).size, 1_048_576);
    assert.ok((await lstat(capsule)).isDirectory());
    const live = await invoke(["gc", ...flags], env);
    assert.equal(live.exit, 0);
    assert.equal(live.stdout.split("\n")[0], "Cleanup applied: deleted 1 session(s), 1 artifact(s), and 1 capsule(s).");
    await assert.rejects(lstat(capsule), { code: "ENOENT" });
    assert.deepEqual(await readdir(sessions), []);
    assert.deepEqual(await readdir(artifacts), ["recent.txt"]);
  });
});

test("CLI rejects invalid argument shapes with usage status and keeps MCP stdout protocol-only", async () => {
  await fixture(async ({ home, env }) => {
    const usageCases: [string[], string][] = [
      [["persona", "validate"], "<file|dir|->"], [["persona", "get", "alice", "extra"], "extra"], [["persona", "rm"], "<id>"],
      [["persona", "list", "--prune"], "--prune"], [["persona", "list", "--full", "--full"], "--full"],
      [["persona", "put", "--unknown", "-"], "--unknown"], [["doctor", "ignore-me"], "ignore-me"], [["doctor", "--profile"], "--profile"],
      [["persona", "list", "--query"], "--query"], [["persona", "list", "--full=true"], "--full"],
      [["gc", "--max-age", "1.5"], "--max-age"], [["gc", "--max-bytes", "9007199254740992"], "--max-bytes"],
    ];
    for (const [args, offending] of usageCases) {
      const plain = await invoke(args, env);
      assert.equal(plain.exit, 2);
      assert.equal(plain.stdout, "");
      assert.ok(plain.stderr.includes(offending), plain.stderr);
      const error = await failure(args, env, 2, "LARVA_CLI_USAGE");
      assert.ok(error.message.includes(offending), error.message);
    }
    await failure(["gc", "--max-age", "0"], env, 1, "LARVA_CONFIG_INVALID");
    await failure(["gc", "--max-bytes", "1024"], env, 1, "LARVA_CONFIG_INVALID");
    assert.deepEqual(await readdir(home), []);

    let calls = 0;
    const mcp = { runMcp: async () => { calls++; return 1; } };
    for (const arg of ["--json", "--unknown", "extra"]) {
      const invalid = await invoke(["mcp", arg], env, mcp);
      assert.equal(invalid.exit, 2);
      assert.equal(invalid.stdout, "");
      assert.match(invalid.stderr, /^LARVA_CLI_USAGE:/);
      assert.ok(invalid.stderr.includes(arg));
    }
    assert.equal(calls, 0);
    assert.deepEqual(await invoke(["mcp"], env, mcp), { exit: 1, stdout: "", stderr: "" });
    assert.equal(calls, 1);
    assert.deepEqual(await invoke(["mcp"], env, { runMcp: () => {} }), { exit: 0, stdout: "", stderr: "" });

    for (const flag of ["--version", "-v"]) {
      assert.deepEqual(await invoke([flag], env), { exit: 0, stdout: "2.3.4\n", stderr: "" });
    }
    const sourceVersion = await invoke(["--version"], env, { version: undefined });
    assert.equal(sourceVersion.exit, 0);
    assert.equal(sourceVersion.stderr, "");
    assert.match(sourceVersion.stdout, /^\d+\.\d+\.\d+\n$/);
  });
});

test("CLI help covers every command without reading inputs or starting MCP", async () => {
  const env = { LARVA_HOME: "invalid-relative-home" };
  const scopes = [[], ["persona"], ...["validate", "put", "get", "list", "rm"].map(action => ["persona", action]),
    ["doctor"], ["gc"], ["mcp"]];
  for (const scope of scopes) {
    for (const flag of ["--help", "-h"]) {
      const help = await invoke([...scope, flag], env);
      assert.equal(help.exit, 0);
      assert.equal(help.stderr, "");
      assert.match(help.stdout, /^Usage:/);
      assert.ok(help.stdout.includes(`  larva ${scope.join(" ")}`), help.stdout);
    }
  }
  assert.match((await invoke([], env)).stdout, /larva doctor \[--profile <name>\]/);
  const afterSeparator = await invoke(["doctor", "--", "--help"], env);
  assert.equal(afterSeparator.exit, 2);
  assert.match(afterSeparator.stderr, /--help/);
  await fixture(async ({ env }) => {
    const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
    const child = spawnSync(process.execPath, [cli, "mcp", "--help"], { env, encoding: "utf8", timeout: 5_000 });
    assert.ifError(child.error);
    assert.equal(child.status, 0);
    assert.equal(child.stderr, "");
    assert.match(child.stdout, /^Usage:\n  larva mcp/);
  });
});
