import { expect, test } from "bun:test";
import type { Arm } from "../scripts/measurement/evidence.ts";
import { scorePilot } from "../scripts/measurement/pilot.ts";
import type { summarizeTrial } from "../scripts/measurement/report.ts";

type Row = ReturnType<typeof summarizeTrial>;
function row(arm: Arm, category: string, tokens: number, accepted = true): Row {
  return {
    id: [category, 1, arm].join("."),
    caseId: category,
    arm,
    category,
    objectiveTokens: 1,
    status: "finished",
    accepted,
    engineState: "verified",
    attempts: 1,
    retries: 0,
    reconciled: arm === "candidate" ? 1 : 0,
    discrepancies: 0,
    measuredAttempts: 1,
    reportedInput: tokens,
    reportedOutput: 0,
    reportedCacheReads: 0,
    cacheObservations: 0,
    estimatedPromptTokens: 1,
    accountedInput: null,
    accountedOutput: null,
  };
}
const sample = () =>
  ["fix", "implement"].flatMap((category) => [
    row("v0.8", category, 200),
    row("direct", category, 100),
    row("candidate", category, 90),
  ]);
test("requires both savings and each category floor, counting rejected work", () => {
  const base = sample();
  expect(scorePilot(base).status).toBe("passed");
  expect(
    scorePilot(base.map((r) => (r.arm === "candidate" ? { ...r, reportedInput: 91 } : r))).status,
  ).toBe("failed");
  const failed = scorePilot([...base, row("candidate", "fix", 60, false)]);
  expect(failed.candidate.tokensPerAcceptedTask).toBe(120);
  expect(failed.quality.find((q) => q.category === "fix")?.passed).toBe(false);
  expect(failed.status).toBe("failed");
});
test("unknown usage, missing external acceptance or an unreconciled candidate cannot establish savings", () => {
  const base = sample();
  for (const changes of [
    { measuredAttempts: 0 },
    { reconciled: 0 },
    { discrepancies: 1 },
    { status: "interrupted", accepted: null },
  ]) {
    expect(
      scorePilot(base.map((r) => (r.arm === "candidate" ? { ...r, ...changes } : r))).status,
    ).toBe("inconclusive");
  }
  expect(
    scorePilot(base.map((r) => (r.arm === "direct" ? { ...r, accepted: false } : r))).status,
  ).toBe("inconclusive");
});
