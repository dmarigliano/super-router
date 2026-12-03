import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type RoutingDecision,
  routingCatalogHash,
  routingProfileHash,
} from "../../src/routing/calibrated.ts";
import { type PromotionRow, promotionGates, reservedCases } from "../../src/routing/promotion.ts";
import type { TelemetryStats } from "../../src/stats.ts";
import { stableHash } from "../../src/utils.ts";
import { type Entry, finalCounts } from "./evidence.ts";
import { checkSubmission, type Fixture, fixtureWorkspace, type Submission } from "./fixture.ts";
import { cliVersion } from "./protocol.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const [data, output, option] = process.argv.slice(2);
if (!data || !output || (option && option !== "--seal"))
  throw new Error("routing-report DATA_DIR NEW_REPORT [--seal]");
const evidenceDir: string = data;
const read = (path: string) => readFileSync(path, "utf8");
const catalog = JSON.parse(read(join(root, "src/routing/catalog-v1.json")));
const holdout: Fixture[] = JSON.parse(read(join(root, "evals/routing-holdout-v1.json")));
const frozen = "4d603c4306c6e6ca4cc1bf2d9a7452255d14bdb5";
const arms = ["incumbent", "candidate", "v08", "cli"];
type RecordRow = {
  schema: number;
  status: string;
  caseId: string;
  category: string;
  arm: string;
  round: number;
  rev: string;
  fixtureRevision: string;
  fixtureHash: string;
  catalog: string;
  cli: string;
  complete: boolean;
  accepted: boolean;
  externalAccepted: boolean;
  internalAccepted?: boolean;
  submission: Submission;
  input: number;
  output: number;
  prefixReads: number;
  n: number;
  elapsedMs: number;
  interventions: string[];
  hostVerificationMs?: number;
  usage?: { inputTokens: number; outputTokens: number; costUsd: number };
  decision?: RoutingDecision;
  planNodes?: { id: string; model: string; effort: string }[];
  events: Entry[];
};
const revisions = new Map<string, string>();
for (const f of holdout) {
  const cwd = mkdtempSync(join(tmpdir(), "routing-replay-"));
  try {
    revisions.set(f.id, fixtureWorkspace(cwd, f));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
const profileDir = mkdtempSync(join(tmpdir(), "routing-profile-replay-"));
try {
  const generated = join(profileDir, "profile.json");
  execFileSync("python3", [
    join(root, "scripts/measurement/routing-profile.py"),
    ...["fase-1", "fase-2", "fase-3"].map((f) => join(data, "referencias", f)),
    join(data, "calibracao"),
    generated,
  ]);
  assert.deepEqual(
    JSON.parse(read(generated)),
    JSON.parse(read(join(root, "src/routing/calibration-v1.json"))),
  );
} finally {
  rmSync(profileDir, { recursive: true, force: true });
}
const rows: PromotionRow[] = [];
const receipts: Record<string, string> = {};
function inspect(folder: string, id: string, round: number, arm: string) {
  const name = `${id}.${round}.${arm}.json`,
    raw = read(join(evidenceDir, folder, name));
  const r: RecordRow = JSON.parse(raw);
  const f = holdout.find((x) => x.id === id);
  assert.ok(f);
  assert.deepEqual(
    [
      r.schema,
      r.status,
      r.caseId,
      r.category,
      r.arm,
      r.round,
      r.fixtureHash,
      r.fixtureRevision,
      r.catalog,
      r.cli,
      r.complete,
    ],
    [
      1,
      "finished",
      id,
      f.category,
      arm,
      round,
      stableHash(JSON.stringify(f)),
      revisions.get(id),
      catalog.version,
      cliVersion,
      true,
    ],
    name,
  );
  if (arm !== "active") assert.equal(r.rev, frozen, name);
  const accepted = checkSubmission(f, r.submission);
  assert.equal(r.accepted, accepted);
  assert.equal(r.externalAccepted, accepted);
  const starts = r.events.filter((e) => e.type === "attempt.started"),
    ends = r.events.filter((e) => e.type === "attempt.finished");
  const providerStarts = r.events.filter(
    (e) => e.type === "router.measurement" && e.event === "provider.started",
  );
  const settlements = r.events.filter(
    (e) => e.type === "router.measurement" && e.event === "provider.settled",
  );
  const modern = arm !== "cli" && arm !== "v08";
  assert.ok(starts.length > 0 && starts.length === ends.length && starts.length === r.n);
  if (modern) assert.ok(settlements.length === r.n && providerStarts.length === r.n);
  const seen = new Map<string, number>();
  const calls = starts.map((s, i) => {
    const end = ends[i];
    assert.ok(end && s.n === i + 1 && end.n === s.n);
    const counts = finalCounts(end.events);
    assert.ok(counts);
    const input = counts.input_tokens,
      output = counts.output_tokens;
    assert.ok(
      typeof input === "number" &&
        typeof output === "number" &&
        Number.isSafeInteger(input) &&
        Number.isSafeInteger(output) &&
        input >= 0 &&
        output >= 0,
    );
    const attempt = (seen.get(s.step) ?? 0) + 1;
    seen.set(s.step, attempt);
    const effort = s.effort === "low" ? "economy" : s.effort === "medium" ? "balanced" : s.effort;
    if (modern) {
      for (const event of [providerStarts[i], settlements[i]]) {
        assert.ok(event?.type === "router.measurement");
        const p = event.payload as {
          attempt: number;
          model: string;
          effort: string;
          provider: string;
          reported?: { inputTokens: number; outputTokens: number };
          accounted?: { inputTokens: number; outputTokens: number; costUsd: number };
        };
        assert.deepEqual(
          [event.step, p.provider, p.model, p.effort, p.attempt],
          [s.step, "codex", s.model, effort, attempt],
        );
        if (event.event === "provider.settled") {
          assert.deepEqual(
            [
              p.reported?.inputTokens,
              p.reported?.outputTokens,
              p.accounted?.inputTokens,
              p.accounted?.outputTokens,
              p.accounted?.costUsd,
            ],
            [input, output, input, output, 0],
          );
        }
      }
    }
    return {
      step: s.step,
      model: s.model,
      effort,
      attempt,
      input,
      output,
      prefix: counts.cached_input_tokens ?? 0,
      promptTokens: s.estimatedInputTokens,
      latencyMs: end.durationMs,
    };
  });
  const sum = (key: "input" | "output" | "prefix" | "promptTokens") =>
    calls.reduce((s, c) => s + c[key], 0);
  assert.deepEqual(
    [sum("input"), sum("output"), sum("prefix")],
    [r.input, r.output, r.prefixReads],
  );
  if (arm !== "cli")
    assert.deepEqual(
      [r.usage?.inputTokens, r.usage?.outputTokens, r.usage?.costUsd],
      [r.input, r.output, 0],
    );
  const d = r.decision;
  if (d) {
    assert.equal(d.profileHash, routingProfileHash);
    assert.equal(d.catalogHash, routingCatalogHash);
    assert.ok(d.reason);
  }
  if (arm === "candidate")
    assert.ok(d?.applied && d.selected === d.estimates[0]?.strategy && d.mode === "trial");
  const prediction = d?.estimates.find((e) => e.strategy === d.selected);
  const tokens = r.input + r.output;
  if (folder === "reservados")
    rows.push({ caseId: id, category: f.category, round, arm, tokens, accepted, complete: true });
  receipts[join(folder, name)] = stableHash(raw);
  return {
    id,
    category: f.category,
    arm,
    round,
    accepted,
    input: r.input,
    output: r.output,
    tokens,
    prefix: r.prefixReads,
    calls,
    retries: calls.filter((c) => c.attempt > 1).length,
    orchestrationTokens: calls
      .filter((c) => /-(inspect|plan|verify)$/u.test(c.step))
      .reduce((s, c) => s + c.input + c.output, 0),
    localVerificationMs: r.hostVerificationMs ?? null,
    elapsedMs: r.elapsedMs,
    prediction: prediction?.expectedTokens ?? null,
    predictedTokensPerAccepted: prediction?.tokensPerAccepted ?? null,
    strategy: d?.selected ?? null,
    applied: d?.applied ?? false,
    promoted: d?.promoted ?? false,
    reason: d?.reason ?? null,
    plan: r.planNodes ?? [],
    interventions: r.interventions,
    internalAccepted: r.internalAccepted ?? null,
  };
}
const reserved = Object.keys(reservedCases).flatMap((id) =>
  [1, 2].flatMap((round) => arms.map((arm) => inspect("reservados", id, round, arm))),
);
assert.equal(
  readdirSync(join(data, "reservados")).filter((x) => x.endsWith(".json")).length,
  reserved.length,
);
const controlled = holdout
  .slice(0, 2)
  .flatMap((f) =>
    ["staged", "balanced", "escalate"].map((arm) => inspect("controles", f.id, 1, arm)),
  );
assert.equal(controlled.length, 6);
const gates = promotionGates(rows);
assert.ok(gates.complete);
const decisions = ["shadow", "rollback", "drill", ...(option === "--seal" ? [] : ["active"])].map(
  (a) => inspect("decisoes", "net-paid", 1, a),
);
const [shadow, rollback, drill, active] = decisions;
assert.ok(shadow && rollback && drill);
assert.ok(
  !shadow.applied && shadow.reason && shadow.strategy && shadow.accepted && rollback.accepted,
);
assert.deepEqual(shadow.plan, rollback.plan);
assert.deepEqual(
  shadow.calls.map((c) => [c.step, c.model, c.effort]),
  rollback.calls.map((c) => [c.step, c.model, c.effort]),
);
assert.ok(
  drill.accepted &&
    drill.internalAccepted &&
    drill.interventions.length === 1 &&
    drill.retries === 1,
);
assert.deepEqual(
  drill.calls.map((c) => [c.model, c.effort]),
  [
    ["gpt-5.6-luna", "economy"],
    ["gpt-5.6-sol", "balanced"],
  ],
);
const cpText = read(join(data, "checkpoint.json")),
  cp = JSON.parse(cpText);
assert.equal(cp.complete, true);
const cpRows = cp.rows as {
  label: string;
  state?: string;
  runId?: string;
  accepted: boolean;
  sourceHash: string;
  effects: number;
  dispatches: number;
  turns: number;
  restored?: string[];
  usage?: { inputTokens: number; outputTokens: number };
  events: { kind: string; input: number; output: number }[];
  steps?: unknown[];
  stderr: string;
}[];
const cpRow = (label: string) => {
  const row = cpRows.find((x) => x.label === label);
  assert.ok(row);
  return row;
};
const paused = cpRow("pause-after-edit"),
  resume = cpRow("resume-from-another-process"),
  replay = cpRow("repeat-completed-checkpoint"),
  killed = cpRow("kill-after-effect-before-acknowledgement"),
  refused = cpRow("refuse-ambiguous-resume");
assert.ok(
  paused.state === "paused" &&
    paused.accepted &&
    resume.state === "verified" &&
    resume.accepted &&
    resume.dispatches === 1 &&
    resume.effects === 0 &&
    paused.effects === 1 &&
    paused.runId === resume.runId &&
    resume.sourceHash === paused.sourceHash,
);
assert.deepEqual(resume.restored, ["1-inspect", "2-execute"]);
assert.deepEqual(resume.steps?.slice(0, 2), paused.steps);
assert.ok(
  replay.state === "verified" &&
    replay.accepted &&
    !replay.dispatches &&
    !replay.effects &&
    killed.effects === 1 &&
    !refused.effects &&
    !refused.dispatches &&
    refused.stderr.includes("in-flight"),
);
for (const k of ["input", "output"] as const)
  assert.equal(
    resume.usage?.[k === "input" ? "inputTokens" : "outputTokens"],
    [...paused.events, ...resume.events]
      .filter((e) => e.kind === "turn")
      .reduce((s, e) => s + e[k], 0),
  );
for (const label of ["permission-change", "changed-contract"])
  assert.equal(cpRow(label).dispatches, 0);
receipts["checkpoint.json"] = stableHash(cpText);
const controlsPassed =
  controlled.every((t) => t.accepted && t.internalAccepted) &&
  controlled.filter((t) => t.arm === "staged").every((t) => t.plan.length >= 3) &&
  controlled.filter((t) => t.arm === "balanced").every((t) => t.calls[0]?.effort === "balanced") &&
  controlled
    .filter((t) => t.arm === "escalate")
    .every((t) => t.applied && t.calls[0]?.model === "gpt-5.6-luna");
const release = {
  profileHash: routingProfileHash,
  catalogHash: routingCatalogHash,
  controlsPassed,
  rows,
};
if (option === "--seal")
  writeFileSync(
    join(root, "src/routing/routing-release.json"),
    `${JSON.stringify(release, null, 2)}\n`,
  );
else {
  assert.deepEqual(release, JSON.parse(read(join(root, "src/routing/routing-release.json"))));
  assert.ok(
    active?.accepted &&
      active.promoted === (controlsPassed && gates.passed) &&
      active.applied === active.promoted,
  );
  if (!active.applied) assert.deepEqual(active.plan, rollback.plan);
}
let switchback: unknown;
if (option !== "--seal") {
  const bytes = read(join(data, "reversao.json"));
  const sw = JSON.parse(bytes) as {
    complete: boolean;
    fixture: string;
    fixtureRevision: string;
    rows: {
      mode: string;
      model: string;
      effort: string;
      applied: boolean;
      accepted: boolean;
      submission: Submission;
      input: number;
      output: number;
    }[];
    stats: TelemetryStats;
  };
  const f = holdout.find((f) => f.id === sw.fixture);
  assert.ok(f && sw.complete && sw.fixtureRevision === revisions.get(f.id));
  assert.deepEqual(
    sw.rows.map((r) => r.mode),
    ["legacy", "trial", "legacy"],
  );
  const [first, trial, last] = sw.rows;
  assert.ok(
    first &&
      trial &&
      last &&
      !first.applied &&
      trial.applied &&
      !last.applied &&
      trial.effort === "balanced",
  );
  assert.deepEqual([first.model, first.effort], [last.model, last.effort]);
  assert.notDeepEqual([first.model, first.effort], [trial.model, trial.effort]);
  assert.ok(sw.rows.every((r) => r.accepted && checkSubmission(f, r.submission)));
  assert.equal(sw.stats.verifiedRuns, 3);
  assert.equal(
    sw.stats.providerCalls.reduce((s, c) => s + c.tokens, 0),
    sw.rows.reduce((s, r) => s + r.input + r.output, 0),
  );
  assert.equal(
    sw.stats.routing.reduce((s, r) => s + r.predictedRuns, 0),
    1,
  );
  receipts["reversao.json"] = stableHash(bytes);
  switchback = sw;
}
function groups(items: typeof reserved) {
  const result = new Map<
    string,
    {
      arm: string;
      model: string;
      effort: string;
      tasks: number;
      accepted: number;
      calls: number;
      tokens: number;
      retries: number;
      orchestrationTokens: number;
      predictedTokens: number;
      predictedTasks: number;
    }
  >();
  for (const t of items) {
    const first = t.calls[0];
    assert.ok(first);
    const key = [t.arm, first.model, first.effort].join("/");
    const row = result.get(key) ?? {
      arm: t.arm,
      model: first.model,
      effort: first.effort,
      tasks: 0,
      accepted: 0,
      calls: 0,
      tokens: 0,
      retries: 0,
      orchestrationTokens: 0,
      predictedTokens: 0,
      predictedTasks: 0,
    };
    row.tasks++;
    row.accepted += Number(t.accepted);
    row.calls += t.calls.length;
    row.tokens += t.tokens;
    row.retries += t.retries;
    row.orchestrationTokens += t.orchestrationTokens;
    if (t.prediction !== null) {
      row.predictedTokens += t.prediction;
      row.predictedTasks++;
    }
    result.set(key, row);
  }
  return [...result.values()].map((r) => ({
    ...r,
    tokensPerAccepted: r.accepted ? r.tokens / r.accepted : null,
    usdPerAccepted: r.accepted ? 0 : null,
  }));
}
const report = {
  schema: 1,
  protocol: "local-sql-routing-1",
  candidateRevision: frozen,
  holdoutHash: stableHash(read(join(root, "evals/routing-holdout-v1.json"))),
  profileHash: routingProfileHash,
  catalogHash: routingCatalogHash,
  controlsPassed,
  promoted: controlsPassed && gates.passed,
  gates,
  reserved,
  controlled,
  decisions,
  checkpoint: cpRows,
  switchback,
  groups: {
    reserved: groups(reserved),
    controlled: groups(controlled),
    decision: groups(decisions),
  },
  receipts,
};
writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx", mode: 0o600 });
console.log(basename(output), gates.metrics, { controlsPassed, promoted: report.promoted });
