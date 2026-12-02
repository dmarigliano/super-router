import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import dataset from "../evals/measurement-v1.json";
import {
  type Entry,
  finalCounts,
  readCodexCounters,
  type Trial,
} from "../scripts/measurement/evidence.ts";
import { accepted, fixtureWorkspace, oraclePath } from "../scripts/measurement/fixture.ts";
import {
  measurementReport,
  summarizeTrial,
  verifyAcceptance,
} from "../scripts/measurement/report.ts";
import { anthropicTokenUsage, providerTokenUsage } from "../src/adapters/token-usage.ts";
import type { ModelCapability, RouteDecision } from "../src/contracts.ts";
import { calculateUsageCost, withCalculatedCost } from "../src/telemetry/cost.ts";
import { stableHash } from "../src/utils.ts";

const trial: Trial = {
  id: "a",
  caseId: "a",
  category: "fix",
  arm: "candidate",
  objectiveTokens: 3,
};
const start: Entry = { type: "trial.started", fixtureRevision: "test" };
const attempt: Entry = {
  type: "attempt.started",
  step: "s",
  n: 1,
  model: "m",
  sandbox: "workspace-write",
  effort: "low",
  estimatedInputTokens: 5,
};
const end: Entry = {
  type: "trial.finished",
  accepted: true,
  engineState: "failed",
  accountedInputTokens: 8,
  accountedOutputTokens: 0,
};
const usage: Entry = {
  type: "attempt.finished",
  n: 1,
  durationMs: 10,
  exitCode: 0,
  events: [
    {
      kind: "turn.completed",
      counts: { input_tokens: 8, cached_input_tokens: 3, output_tokens: 0 },
    },
  ],
};
const native: Entry = {
  type: "router.measurement",
  step: "s",
  event: "provider.settled",
  payload: { reported: { inputTokens: 8, cachedInputTokens: 3, outputTokens: 0 } },
};

test("provider observations preserve zero, absent counters and overlapping snapshots", () => {
  const stream = [
    { type: "item.completed", item: { text: "private" } },
    { payload: { info: { total_token_usage: { input_tokens: 4 } } } },
    {
      type: "turn.completed",
      usage: {
        input_tokens: 9,
        output_tokens: 0,
        cached_input_tokens: 7,
        reasoning_output_tokens: 0,
        private: "secret",
      },
    },
  ]
    .map((e) => JSON.stringify(e))
    .join("\n");
  const samples = readCodexCounters(stream);
  expect(finalCounts(samples)).toEqual({
    input_tokens: 9,
    output_tokens: 0,
    cached_input_tokens: 7,
    reasoning_output_tokens: 0,
  });
  expect(JSON.stringify(samples)).not.toContain("private");
  expect(finalCounts(samples.slice(0, 1))).toBeUndefined();
  expect(finalCounts([...samples, ...samples])).toBeUndefined();
  expect(providerTokenUsage({ inputTokens: 0, outputTokens: undefined }, 0).reported).toEqual({
    inputTokens: 0,
  });
});

test("cache writes are billed once and missing write prices remain provisional", () => {
  const measured = anthropicTokenUsage(
    {
      input_tokens: 100,
      cache_read_input_tokens: 50,
      cache_creation_input_tokens: 20,
      output_tokens: 10,
    },
    1,
  );
  expect(measured.reported).toEqual({
    inputTokens: 170,
    outputTokens: 10,
    cachedInputTokens: 50,
    cacheWriteInputTokens: 20,
  });
  const pricing = {
    inputCostPerMillion: 2,
    cachedInputCostPerMillion: 1,
    cacheWriteInputCostPerMillion: 4,
    outputCostPerMillion: 5,
  };
  expect(calculateUsageCost(measured, pricing).totalUsd).toBe(0.00038);
  const route = { model: "m", provider: "p" } as RouteDecision;
  const catalog = {
    provider: "p",
    model: "m",
    inputCostPerMillion: 2,
    outputCostPerMillion: 5,
  } as ModelCapability;
  expect(
    withCalculatedCost(providerTokenUsage({ inputTokens: 50, outputTokens: 20 }, 1, 0), route, [
      catalog,
    ]),
  ).toMatchObject({ costUsd: 0, costBasis: "provider", costFinal: true });
  expect(withCalculatedCost(measured, route, [catalog]).costFinal).toBe(false);
  expect(withCalculatedCost(measured, route, [{ ...catalog, ...pricing }]).costFinal).toBe(true);
  expect(
    withCalculatedCost(providerTokenUsage({ inputTokens: 2 }, 1), route, [catalog]).costFinal,
  ).toBe(false);
});

test("candidate reconciliation uses the external verdict and detects a mismatched receipt", () => {
  const checked = summarizeTrial(trial, [start, attempt, usage, native, end]);
  expect(checked.accepted).toBe(true);
  expect(checked.engineState).toBe("failed");
  expect(checked.reconciled).toBe(1);
  expect(checked.discrepancies).toBe(0);
  expect(summarizeTrial(trial, [start, attempt, usage, end]).discrepancies).toBe(1);
  expect(summarizeTrial(trial, [start, attempt]).status).toBe("interrupted");
  expect(() => summarizeTrial(trial, [start, attempt, usage, usage])).toThrow("Unmatched attempt");
});

test("offline report counts rejected work and retries; unknown trials suppress a definitive ratio", () => {
  const dir = mkdtempSync(join(tmpdir(), "measure-report-"));
  const scheduled = [
    { ...trial, id: "a1", arm: "direct" },
    { ...trial, id: "a2", arm: "direct" },
    { ...trial, id: "a3", arm: "candidate" },
    { ...trial, id: "a4", arm: "v0.8" },
  ];
  try {
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({ schemaVersion: 1, trials: scheduled }),
    );
    const journal = (id: string, events: Entry[], tail = "") =>
      writeFileSync(
        join(dir, `${id}.jsonl`),
        events.map((e) => `${JSON.stringify(e)}\n`).join("") + tail,
      );
    journal("a1", [start, attempt, usage, end]);
    journal("a2", [
      start,
      attempt,
      usage,
      { ...attempt, n: 2 },
      { ...usage, n: 2 },
      { ...end, accepted: false },
    ]);
    journal("a3", [start, attempt], "{");
    journal("a4", [start, attempt, usage, { ...end, accepted: false }]);
    const report = measurementReport(dir);
    expect(report.totals.find((t) => t.arm === "direct")).toMatchObject({
      knownTokens: 24,
      accepted: 1,
      tokensPerAcceptedTask: 24,
      retries: 1,
    });
    expect(report.totals.find((t) => t.arm === "candidate")).toMatchObject({
      unknownAttempts: 1,
      complete: false,
      tokensPerAcceptedTask: null,
    });
    expect(report.totals.find((t) => t.arm === "v0.8")?.tokensPerAcceptedTask).toBeNull();
    journal("a3", [start, attempt, { ...usage, events: [] }, end]);
    expect(
      measurementReport(dir).totals.find((t) => t.arm === "candidate")?.tokensPerAcceptedTask,
    ).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(!Bun.which("python3"))(
  "the independent oracle rejects the seed, overfitting one example, and changed test instructions",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "measure-oracle-"));
    const fixture = dataset[0];
    if (!fixture) throw new Error("No calibration fixture");
    try {
      fixtureWorkspace(dir, fixture);
      expect(accepted(fixture, dir)).toBe(false);
      writeFileSync(join(dir, "query.sql"), "SELECT 6 AS total_units");
      expect(accepted(fixture, dir)).toBe(false);
      writeFileSync(
        join(dir, "query.sql"),
        "SELECT COALESCE(SUM(units),0) AS total_units FROM inventory WHERE active=1",
      );
      expect(accepted(fixture, dir)).toBe(true);
      writeFileSync(join(dir, "package.json"), "{}");
      expect(accepted(fixture, dir)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test.skipIf(!Bun.which("python3"))(
  "replays the saved SQL against the pinned oracle and detects a changed verdict",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "measure-replay-"));
    try {
      const casesPath = fileURLToPath(new URL("../evals/measurement-v1.json", import.meta.url));
      const fixture = dataset[0];
      if (!fixture) throw new Error("Missing calibration fixture");
      const row = { ...trial, caseId: fixture.id, arm: "direct" };
      writeFileSync(
        join(dir, "manifest.json"),
        JSON.stringify({
          schemaVersion: 1,
          trials: [row],
          datasetSha256: stableHash(readFileSync(casesPath, "utf8")),
          oracleSha256: stableHash(readFileSync(oraclePath, "utf8")),
        }),
      );
      const verdict = {
        ...end,
        accepted: false,
        submission: { controlsIntact: true, query: fixture.initial },
      };
      const save = (accepted: boolean) =>
        writeFileSync(
          join(dir, "a.jsonl"),
          [start, attempt, usage, { ...verdict, accepted }]
            .map((e) => `${JSON.stringify(e)}\n`)
            .join(""),
        );
      save(false);
      expect(verifyAcceptance(dir, casesPath)).toEqual([{ trial: "a", accepted: false }]);
      save(true);
      expect(() => verifyAcceptance(dir, casesPath)).toThrow("External verdict mismatch");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
