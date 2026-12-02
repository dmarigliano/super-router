import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import fixtures from "../../evals/routing-holdout-v1.json";
import type { RunResult } from "../../src/contracts.ts";
import type { TelemetryStats } from "../../src/stats.ts";
import { captureSubmission, checkSubmission, fixtureWorkspace } from "./fixture.ts";
import { experimentConfig } from "./routing-trial.ts";

const target = process.argv[2];
if (!target) throw new Error("Requires a new evidence file and a built package");
const output = resolve(target),
  top = mkdtempSync(join(tmpdir(), "router-switchback-")),
  cwd = join(top, "project"),
  root = fileURLToPath(new URL("../../", import.meta.url)),
  config = join(top, "config.json");
writeFileSync(output, JSON.stringify({ complete: false }), { flag: "wx", mode: 0o600 });
const rows: {
  mode: string;
  applied: boolean;
  model: string;
  effort: string;
  accepted: boolean;
  input: number;
  output: number;
  attempts: number;
  reason: string | null;
  submission: ReturnType<typeof captureSubmission>;
}[] = [];
try {
  const f = fixtures[0];
  if (!f) throw new Error("fixture");
  mkdirSync(cwd);
  const rev = fixtureWorkspace(cwd, f);
  const cfg = experimentConfig();
  cfg.telemetry.enabled = true;
  writeFileSync(config, JSON.stringify(cfg), { mode: 0o600 });
  const command = (args: string[]) =>
    JSON.parse(
      execFileSync(
        "node",
        [join(root, "bin/super-router.js"), ...args, "--config", config, "--cwd", cwd, "--json"],
        {
          cwd,
          env: { ...process.env, SUPER_ROUTER_STATE_DIR: join(top, "state") },
          encoding: "utf8",
          timeout: 260000,
          maxBuffer: 4 * 1024 * 1024,
        },
      ),
    );
  for (const mode of ["legacy", "trial", "legacy"]) {
    writeFileSync(join(cwd, "query.sql"), `${f.initial}\n`);
    const r: RunResult = command([
      "run",
      "--no-memory",
      "--trust-project",
      "--provider",
      "codex",
      "--local-edit",
      "--routing-policy",
      mode,
      ...(mode === "trial" ? ["--trial-strategy", "balanced"] : []),
      f.prompt,
    ]);
    const step = r.steps[0];
    assert.ok(step && r.state === "verified" && r.acceptance?.passed);
    const submission = captureSubmission(f, cwd),
      accepted = checkSubmission(f, submission);
    assert.ok(accepted);
    rows.push({
      mode,
      applied: r.plan.routingDecision?.applied ?? false,
      model: step.route.model,
      effort: step.route.effort,
      accepted,
      input: r.usage.inputTokens,
      output: r.usage.outputTokens,
      attempts: step.attempt,
      reason: r.plan.routingDecision?.reason ?? null,
      submission,
    });
    writeFileSync(output, JSON.stringify({ complete: false, rows }, null, 2));
  }
  const [a, b, c] = rows;
  assert.ok(a && b && c && b.applied && !a.applied && !c.applied && b.effort === "balanced");
  assert.deepEqual([a.model, a.effort], [c.model, c.effort]);
  assert.notDeepEqual([a.model, a.effort], [b.model, b.effort]);
  const stats: TelemetryStats = command(["stats"]);
  assert.equal(stats.verifiedRuns, 3);
  assert.equal(stats.malformedLines, 0);
  assert.equal(
    stats.routing.reduce((s, r) => s + r.finished, 0),
    3,
  );
  assert.equal(
    stats.providerCalls.reduce((s, r) => s + r.tokens, 0),
    rows.reduce((s, r) => s + r.input + r.output, 0),
  );
  assert.equal(
    stats.routing.reduce((s, r) => s + r.predictedRuns, 0),
    1,
  );
  writeFileSync(
    output,
    `${JSON.stringify({ schema: 1, complete: true, fixture: f.id, fixtureRevision: rev, routerRevision: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(), rows, stats }, null, 2)}\n`,
  );
  console.log("Packaged CLI changed and restored the real route; stats reconciled three tasks");
} finally {
  rmSync(top, { recursive: true, force: true });
}
