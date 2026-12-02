import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { RunResult } from "../../src/contracts.ts";
import { stableHash } from "../../src/utils.ts";
import { captureSubmission, checkSubmission, type Fixture, fixtureWorkspace } from "./fixture.ts";
import { experimentConfig } from "./routing-trial.ts";

const output = process.argv[2];
if (!output) throw new Error("Run after building, with a fresh evidence filename");
const target = resolve(output);
writeFileSync(target, JSON.stringify({ complete: false }), { flag: "wx", mode: 0o600 });
const root = fileURLToPath(new URL("../../", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "router-resume-"));
const fixture: Fixture = JSON.parse(
  readFileSync(join(root, "evals/measurement-v1.json"), "utf8"),
).find((x: Fixture) => x.id === "active-stock");
const work = join(scratch, "workspace"),
  state = join(scratch, "state"),
  calls = join(scratch, "calls"),
  fault = join(scratch, "fault"),
  proxy = join(scratch, "observed.cjs"),
  config = join(scratch, "config.json");
const native = execFileSync("which", ["codex"], { encoding: "utf8" }).trim();
const effects: string[] = [];
let killCurrent: (() => void) | undefined;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    if (req.method !== "POST" || new URL(req.url).pathname !== "/receipt")
      return new Response("", { status: 404 });
    effects.push(killCurrent ? "fault-injection" : "local-write-dispatch");
    killCurrent?.();
    return new Response("recorded");
  },
});
const rows: object[] = [];
try {
  for (const d of [work, state]) mkdirSync(d, { mode: 0o700 });
  const revision = fixtureWorkspace(work, fixture);
  writeFileSync(calls, "");
  // The receipt service belongs to the evaluator. Its append-only counter lives outside the project.
  writeFileSync(
    proxy,
    `#!/usr/bin/env node
const fs=require("node:fs"),cp=require("node:child_process"); const args=process.argv.slice(2);
const log=e=>fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(e)+"\\n");
(async()=>{
const active=args[0]==="exec", write=active&&args[args.indexOf("--sandbox")+1]==="workspace-write";
if(active) log({kind:"dispatch",write});
if(write){const r=await fetch(${JSON.stringify(new URL("/receipt", server.url).href)},{method:"POST"}); if(!r.ok) process.exit(91); if(fs.existsSync(${JSON.stringify(fault)})) process.exit(92);}
const r=cp.spawnSync(${JSON.stringify(native)},args,{stdio:["inherit","pipe","pipe"],encoding:"utf8",maxBuffer:16*1024*1024});
if(active){for(const line of (r.stdout||"").split("\\n").filter(Boolean)){const e=JSON.parse(line); if(e.type==="turn.completed")log({kind:"turn",input:e.usage.input_tokens,output:e.usage.output_tokens});}}
process.stdout.write(r.stdout||"");process.stderr.write(r.stderr||"");process.exitCode=r.status??1;
})().catch(()=>process.exit(93));`,
    { mode: 0o700 },
  );
  const cfg = experimentConfig();
  cfg.providers = cfg.providers.map((p) => ({ ...p, executable: proxy }));
  writeFileSync(config, JSON.stringify(cfg), { mode: 0o600 });
  const source = join(work, "query.sql");
  async function run(label: string, flags: string[], crash = false, prompt = fixture.prompt) {
    const offset = readFileSync(calls, "utf8").length,
      previousEffects = effects.length;
    const proc = Bun.spawn(
      [
        "node",
        join(root, "bin/super-router.js"),
        "run",
        "--cwd",
        work,
        "--config",
        config,
        "--provider",
        "codex",
        "--model",
        "gpt-5.6-sol",
        "--effort",
        "economy",
        "--trust-project",
        "--no-memory",
        "--json",
        ...flags,
        prompt,
      ],
      {
        cwd: work,
        env: { ...process.env, SUPER_ROUTER_STATE_DIR: state },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    if (crash) killCurrent = () => proc.kill("SIGKILL");
    const timer = setTimeout(() => proc.kill("SIGKILL"), 260000);
    let code: number, stdout: string, stderr: string;
    try {
      [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
    } finally {
      clearTimeout(timer);
      killCurrent = undefined;
    }
    const result: RunResult | undefined = stdout.trim() ? JSON.parse(stdout) : undefined;
    const events = readFileSync(calls, "utf8")
      .slice(offset)
      .split("\n")
      .filter(Boolean)
      .map((x) => JSON.parse(x));
    const turns = events.filter((e) => e.kind === "turn");
    const submission = captureSubmission(fixture, work);
    const row = {
      label,
      code,
      state: result?.state,
      runId: result?.runId,
      restored: result?.checkpoint?.restoredSteps,
      steps: result?.steps.map((s) => ({
        id: s.stepId,
        outputHash: stableHash(s.output),
        input: s.usage.inputTokens,
        output: s.usage.outputTokens,
      })),
      usage: result?.usage,
      accepted: checkSubmission(fixture, submission),
      sourceHash: stableHash(readFileSync(source, "utf8")),
      events,
      turns: turns.length,
      dispatches: events.filter((e) => e.kind === "dispatch").length,
      effects: effects.length - previousEffects,
      stderr: stderr.trim().slice(-400),
    };
    rows.push(row);
    writeFileSync(target, JSON.stringify({ schema: 1, complete: false, revision, rows }, null, 2));
    return row;
  }
  const paused = await run("pause-after-edit", [
    "--checkpoint",
    "proof",
    "--pause-after",
    "2-execute",
  ]);
  assert.equal(paused.state, "paused", JSON.stringify(paused));
  assert.deepEqual(
    paused.steps?.map((s) => s.id),
    ["1-inspect", "2-execute"],
  );
  assert.ok(paused.accepted && paused.effects === 1 && paused.dispatches === paused.turns);
  const sourceMode = 0o644;
  chmodSync(source, 0o600);
  const changed = await run("permission-change", ["--resume", "proof"]);
  assert.ok(
    changed.stderr.includes("permissions changed") && !changed.dispatches && !changed.effects,
  );
  chmodSync(source, sourceMode);
  const sql = readFileSync(source, "utf8");
  writeFileSync(source, sql + "\n");
  const changedFile = await run("source-change", ["--resume", "proof"]);
  assert.ok(changedFile.stderr.includes("permissions changed") && !changedFile.dispatches);
  writeFileSync(source, sql);
  const mismatch = await run(
    "changed-contract",
    ["--resume", "proof"],
    false,
    fixture.prompt + " Please be concise.",
  );
  assert.ok(mismatch.code !== 0 && !mismatch.dispatches);
  const resumed = await run("resume-from-another-process", ["--resume", "proof"]);
  assert.equal(resumed.state, "verified", JSON.stringify(resumed));
  assert.deepEqual(resumed.restored, ["1-inspect", "2-execute"]);
  assert.deepEqual(resumed.steps?.slice(0, 2), paused.steps);
  assert.ok(
    resumed.accepted &&
      resumed.runId === paused.runId &&
      resumed.sourceHash === paused.sourceHash &&
      resumed.dispatches === 1 &&
      resumed.turns === 1 &&
      resumed.effects === 0,
  );
  const allTurns = [...paused.events, ...resumed.events].filter((e) => e.kind === "turn");
  for (const [k, v] of [
    ["inputTokens", "input"],
    ["outputTokens", "output"],
  ] as const)
    assert.equal(
      resumed.usage?.[k],
      allTurns.reduce((s, e) => s + e[v], 0),
    );
  const replay = await run("repeat-completed-checkpoint", ["--resume", "proof"]);
  assert.ok(
    replay.state === "verified" &&
      replay.runId === paused.runId &&
      replay.dispatches === 0 &&
      replay.effects === 0,
  );
  writeFileSync(fault, "1");
  const killed = await run(
    "kill-after-effect-before-acknowledgement",
    ["--local-edit", "--checkpoint", "ambiguous"],
    true,
  );
  assert.ok(killed.code !== 0 && killed.effects === 1 && killed.dispatches === 1);
  const refused = await run("refuse-ambiguous-resume", ["--local-edit", "--resume", "ambiguous"]);
  assert.ok(
    refused.stderr.includes("unresolved in-flight") &&
      refused.dispatches === 0 &&
      refused.effects === 0,
  );
  writeFileSync(
    target,
    JSON.stringify(
      {
        schema: 1,
        complete: true,
        fixture: fixture.id,
        revision,
        routerRevision: execFileSync("git", ["rev-parse", "HEAD"], {
          cwd: root,
          encoding: "utf8",
        }).trim(),
        cli: execFileSync(native, ["--version"], { encoding: "utf8" }).trim(),
        effect:
          "A real, harmless loopback HTTP receipt per write-capable provider dispatch. The fault injection kills the packaged router after that receipt.",
        effects,
        rows,
      },
      null,
      2,
    ) + "\n",
  );
  console.log("Verified checkpoint scenarios", rows.length);
} finally {
  server.stop(true);
  rmSync(scratch, { recursive: true, force: true });
}
