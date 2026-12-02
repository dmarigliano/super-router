import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { RunResult } from "../../src/contracts.ts";
import { stableHash } from "../../src/utils.ts";
import { captureSubmission, checkSubmission, type Fixture, fixtureWorkspace } from "./fixture.ts";
import { measureSessionAffinity } from "./session-affinity.ts";

// Run after bun run build. Each row launches the packaged router in a new Node process.
// The proxy records native CLI process starts and original turn counters, never prompt or output text.
const out = process.argv[2];
if (!out) throw new Error("Usage: bun run measure:cache <new-evidence.json>");
const root = fileURLToPath(new URL("../../", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "router-cache-measure-"));
const edit = join(scratch, "edit"),
  read = join(scratch, "read"),
  state = join(scratch, "state");
const configs = join(scratch, "router.json"),
  proxy = join(scratch, "observed-codex.cjs"),
  events = join(scratch, "calls.jsonl");
const native = execFileSync("which", ["codex"], { encoding: "utf8" }).trim();
const version = execFileSync(native, ["--version"], { encoding: "utf8" }).trim();
const catalog = JSON.parse(readFileSync(join(root, "examples/providers.config.json"), "utf8"));
const provider = catalog.providers.find((p: { id: string }) => p.id === "codex");
if (provider?.billingMode !== "subscription")
  throw new Error("A subscription Codex catalog is required");
const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const dirty = Boolean(
  execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).trim(),
);
const rows: object[] = [];
let affinity: ReturnType<typeof measureSessionAffinity> = [];
const fixture: Fixture = JSON.parse(
  readFileSync(join(root, "evals/measurement-v1.json"), "utf8"),
).find((f: Fixture) => f.id === "active-stock");
const question =
  "Research value.ts in this workspace. Report the exact literal assigned to localCode in that file.";
const value = (marker: string) => `export const localCode = "${marker}";\n`;
const initial = "CINZA_437",
  changed = "VERDE_812";
let marker = initial;
const baseArgs = [
  "--trust-project",
  "--provider",
  "codex",
  "--model",
  provider.defaultModel,
  "--effort",
  "economy",
  "--json",
];
const resultsPath = resolve(out);
const log = (complete: boolean) =>
  writeFileSync(
    resultsPath,
    `${JSON.stringify(
      {
        schema: 1,
        revision,
        dirty,
        version,
        model: provider.defaultModel,
        billing: "subscription",
        rows,
        affinity,
        complete,
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
writeFileSync(resultsPath, "", { flag: "wx", mode: 0o600 });

try {
  for (const cwd of [edit, read, state]) mkdirSync(cwd, { mode: 0o700 });
  fixtureWorkspace(edit, fixture);
  writeFileSync(join(read, "value.ts"), value(marker), { mode: 0o644 });
  chmodSync(join(read, "value.ts"), 0o644);
  writeFileSync(
    join(read, "package.json"),
    JSON.stringify({ name: "local-query", private: true, scripts: { test: "node check.cjs" } }),
  );
  writeFileSync(
    join(read, "check.cjs"),
    `const s = require('node:fs').readFileSync('value.ts','utf8'); process.exit(/^export const localCode = "(?:CINZA_437|VERDE_812)";\\n$/.test(s) ? 0 : 1);\n`,
  );
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["add", "."],
    [
      "-c",
      "user.name=Benchmark",
      "-c",
      "user.email=benchmark@example.invalid",
      "commit",
      "-qm",
      "Local reading fixture",
    ],
  ])
    execFileSync("git", args, { cwd: read });
  writeFileSync(events, "", { mode: 0o600 });
  writeFileSync(
    proxy,
    `#!/usr/bin/env node
const {spawnSync}=require("node:child_process"), {appendFileSync}=require("node:fs");
const log=e=>appendFileSync(${JSON.stringify(events)}, JSON.stringify(e)+"\\n");
const args=process.argv.slice(2), measured=args[0]==="exec";
if(measured) log({event:"launch"});
const r=spawnSync(${JSON.stringify(native)},args,{stdio:["inherit","pipe","pipe"],encoding:"utf8",maxBuffer:16*1024*1024});
if(measured){
  for(const line of (r.stdout||"").split("\\n")) {
    if(!line) continue;
    const e=JSON.parse(line);
    if(e.type!=="turn.completed") log({event:"type", native:e.type, item:e.item?.type??null});
    if(e.type==="turn.completed") {
      const u=e.usage||{};
      log({event:"turn.completed", input:u.input_tokens??null,output:u.output_tokens??null,prefixRead:u.cached_input_tokens??null,prefixWrite:u.cache_creation_input_tokens??u.cache_write_input_tokens??null});
    }
  }
  log({event:"exit",code:r.status});
}
process.stdout.write(r.stdout||""); process.stderr.write(r.stderr||""); process.exitCode=r.status??1;
`,
    { mode: 0o700 },
  );
  writeFileSync(
    configs,
    JSON.stringify({
      providers: [{ ...provider, enabled: true, executable: proxy }],
      budget: {
        maxInputTokens: 900000,
        maxOutputTokens: 16000,
        maxDurationMs: 240000,
        maxAttempts: 2,
        maxCostUsd: 10,
      },
    }),
    { mode: 0o600 },
  );

  const run = (
    scenario: string,
    cwd: string,
    flags: string[],
    calls: number,
    expectedCache: string,
    expectContext = false,
  ) => {
    const source = join(cwd, cwd === edit ? "query.sql" : "value.ts");
    const snapshot = () => ({
      sourceHash: stableHash(readFileSync(source, "utf8")),
      mode: (statSync(source).mode & 0o777).toString(8),
      acceptanceHash: stableHash(readFileSync(join(cwd, "package.json"), "utf8")),
    });
    const before = snapshot();
    const previous = readFileSync(events, "utf8").length;
    const started = Date.now();
    const proc = spawnSync(
      "node",
      [
        join(root, "bin/super-router.js"),
        "run",
        "--cwd",
        cwd,
        "--config",
        configs,
        ...baseArgs,
        ...(cwd === edit ? ["--local-edit"] : []),
        ...flags,
        cwd === edit ? fixture.prompt : question,
      ],
      {
        cwd,
        env: { ...process.env, SUPER_ROUTER_STATE_DIR: state },
        encoding: "utf8",
        timeout: 260000,
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    if (!proc.stdout.trim())
      throw new Error(
        `${scenario}: router failed to return JSON (exit ${proc.status}). ${proc.stderr.slice(-500)}`,
      );
    const r: RunResult = JSON.parse(proc.stdout);
    const nativeEvents = readFileSync(events, "utf8")
      .slice(previous)
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((s) => JSON.parse(s));
    const launches = nativeEvents.filter((e) => e.event === "launch").length;
    const turns = nativeEvents.filter((e) => e.event === "turn.completed");
    const submission = cwd === edit ? captureSubmission(fixture, cwd) : null;
    const observed =
      cwd === read
        ? [initial, changed].filter((token) => r.steps.some((s) => s.output.includes(token)))
        : [];
    const external = submission
      ? checkSubmission(fixture, submission)
      : readFileSync(source, "utf8") === value(marker) &&
        observed.length === 1 &&
        observed[0] === marker &&
        execFileSync("node", ["check.cjs"], { cwd: read }).length === 0;
    const success =
      proc.status === 0 &&
      r.state === "verified" &&
      r.acceptance?.passed === true &&
      external &&
      launches === calls &&
      nativeEvents.filter((e) => e.event === "exit" && e.code === 0).length === launches &&
      turns.length === launches &&
      turns.every((t) => typeof t.input === "number" && typeof t.output === "number") &&
      turns.reduce((n, t) => n + t.input, 0) === r.usage.inputTokens &&
      turns.reduce((n, t) => n + t.output, 0) === r.usage.outputTokens &&
      (r.cache?.result ?? "off") === expectedCache &&
      (!expectContext || (r.cache?.contextHits ?? 0) > 0) &&
      (scenario !== "changed-acceptance-command" ||
        r.steps.some((s) =>
          s.verification?.checks.some((c) => c.name === "npm run check" && c.passed),
        ));
    rows.push({
      scenario,
      success,
      state: r.state,
      acceptance: r.acceptance?.passed,
      external,
      cache: r.cache ?? null,
      workspace: { project: cwd === edit ? "edit" : "read", before, after: snapshot() },
      authorization: {
        scope: flags.includes("--cache-scope") ? flags[flags.indexOf("--cache-scope") + 1] : null,
        tools: JSON.parse(readFileSync(configs, "utf8")).providers[0].models.find(
          (m: { model: string }) => m.model === provider.defaultModel,
        ).tools,
        qualityFloor: r.plan.task.qualityFloor,
      },
      oracle: submission ? { fixture: fixture.id, submission } : { expected: marker, observed },
      runId: r.runId,
      nativeLaunches: launches,
      nativeEvents,
      wallMs: Date.now() - started,
      input: r.usage.inputTokens,
      output: r.usage.outputTokens,
      costUsd: r.usage.costUsd,
      costBasis: r.steps[0]?.usage.costBasis ?? r.usage.costBasis ?? null,
      promptOnly: r.steps[0]?.usedOnlyPrompt ?? false,
      hostChecks: r.steps.flatMap(
        (s) => s.verification?.checks.filter((c) => c.passed).map((c) => c.name) ?? [],
      ),
    });
    log(false);
    console.log(scenario, r.cache?.result ?? "off", launches, success ? "passed" : "failed");
    if (!success) throw new Error(`Unexpected result for ${scenario}`);
  };
  const enabled = ["--project-cache", "--cache-scope", "analyst"];
  run("edit-cold", edit, enabled, 1, "miss");
  run("edit-repeat", edit, enabled, 0, "hit");
  writeFileSync(join(edit, "query.sql"), `${fixture.initial}\n`);
  run("edit-regression", edit, enabled, 1, "miss");
  run("read-cold", read, enabled, 1, "miss");
  run("read-repeat", read, enabled, 0, "hit");
  run(
    "prepared-context-only",
    read,
    ["--context-cache-only", "--cache-scope", "analyst"],
    1,
    "bypass",
    true,
  );
  marker = changed;
  writeFileSync(join(read, "value.ts"), value(marker));
  run("uncommitted-content", read, enabled, 1, "miss");
  chmodSync(join(read, "value.ts"), 0o600);
  run("filesystem-permission", read, enabled, 1, "miss");
  run("different-role", read, ["--project-cache", "--cache-scope", "auditor"], 1, "miss");
  run("role-repeat", read, ["--project-cache", "--cache-scope", "auditor"], 0, "hit");
  run("changed-quality-floor", read, [...enabled, "--quality-floor", "0.84"], 1, "miss");
  const appConfig = JSON.parse(readFileSync(configs, "utf8"));
  for (const model of appConfig.providers[0].models)
    model.tools = model.tools.filter((tool: string) => tool !== "Write");
  writeFileSync(configs, JSON.stringify(appConfig));
  run("reduced-tool-grants", read, enabled, 1, "miss");
  writeFileSync(
    join(read, "package.json"),
    JSON.stringify({ name: "local-query", private: true, scripts: { check: "node check.cjs" } }),
  );
  run("changed-acceptance-command", read, enabled, 1, "miss");
  run("cache-disabled", read, ["--no-project-cache", "--cache-scope", "analyst"], 1, "off");
  affinity = measureSessionAffinity(native, provider.defaultModel, read, scratch);
  log(true);
  console.log("session affinity", affinity.length, "accepted native turns");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
