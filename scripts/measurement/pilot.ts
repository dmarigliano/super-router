import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Arm, Trial } from "./evidence.ts";
import type { Fixture } from "./fixture.ts";
import { arms, baselineSha, cliVersion, pilotRepetitions, scheduleTrials } from "./protocol.ts";
import { measurementReport, type summarizeTrial, verifyAcceptance } from "./report.ts";

type Row = ReturnType<typeof summarizeTrial>;
const references = ["v0.8", "direct"] as const;

export function scorePilot(rows: Row[]) {
  const metrics = (group: Row[]) => {
    const accepted = group.filter((t) => t.accepted === true).length;
    const tokens = group.reduce((n, t) => n + t.reportedInput + t.reportedOutput, 0);
    const complete =
      group.length > 0 &&
      group.every(
        (t) =>
          t.status === "finished" &&
          t.attempts > 0 &&
          t.attempts === t.measuredAttempts &&
          t.discrepancies === 0 &&
          (t.arm !== "candidate" || t.reconciled === t.attempts),
      );
    return {
      scheduled: group.length,
      accepted,
      tokens,
      tokensPerAcceptedTask: accepted && complete ? tokens / accepted : null,
      complete,
    };
  };
  const armMetrics = (arm: Arm) => metrics(rows.filter((t) => t.arm === arm));
  const candidate = armMetrics("candidate");
  const comparisons = references.map((reference) => {
    const base = armMetrics(reference);
    const reduction =
      candidate.tokensPerAcceptedTask !== null &&
      base.tokensPerAcceptedTask !== null &&
      base.tokensPerAcceptedTask > 0
        ? 1 - candidate.tokensPerAcceptedTask / base.tokensPerAcceptedTask
        : null;
    const passed =
      reduction === null
        ? null
        : 10 * candidate.tokens * base.accepted <= 9 * base.tokens * candidate.accepted;
    return {
      reference,
      baselineTokensPerAcceptedTask: base.tokensPerAcceptedTask,
      reduction,
      passed,
    };
  });
  const byCategory = (category: string, arm: Arm) => {
    const group = rows.filter((t) => t.category === category && t.arm === arm);
    return group.length && group.every((t) => t.status === "finished" && t.accepted !== null)
      ? group.filter((t) => t.accepted === true).length / group.length
      : null;
  };
  const quality = ["fix", "implement"].map((category) => {
    const v08 = byCategory(category, "v0.8"),
      direct = byCategory(category, "direct"),
      rate = byCategory(category, "candidate");
    const highest = v08 === null || direct === null ? null : Math.max(v08, direct);
    return {
      category,
      v08,
      direct,
      candidate: rate,
      bestReference: highest,
      passed: highest === null || rate === null ? null : rate >= highest,
    };
  });
  const checks = [...comparisons, ...quality].map((metric) => metric.passed);
  const status = checks.includes(null)
    ? "inconclusive"
    : checks.every(Boolean)
      ? "passed"
      : "failed";
  return { status, candidate, comparisons, quality };
}

export function comparePilot(directory: string, datasetPath: string) {
  const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
  if (
    manifest.candidateLocalEdit !== true ||
    manifest.split !== "holdout" ||
    manifest.repetitions !== pilotRepetitions ||
    manifest.baselineSha !== baselineSha ||
    manifest.version !== cliVersion
  )
    throw new Error("The local-edit pilot requires the frozen holdout protocol");
  const dataset = JSON.parse(readFileSync(datasetPath, "utf8")) as Fixture[];
  const cases = dataset.filter((c) => c.split === "holdout");
  const expected = scheduleTrials(cases, pilotRepetitions);
  const scheduled = manifest.trials as Trial[];
  if (
    cases.length !== 2 ||
    new Set(cases.map((c) => c.category)).size !== 2 ||
    scheduled.length !== expected.length ||
    !expected.every((t, i) => {
      const observed = scheduled[i];
      return (
        observed?.id === t.id &&
        observed.caseId === t.caseId &&
        observed.arm === t.arm &&
        observed.category === t.category &&
        observed.objectiveTokens === t.objectiveTokens
      );
    })
  )
    throw new Error("Trial schedule differs from the preregistered protocol");
  const rows = measurementReport(directory).trials;
  const aggregate = scorePilot(rows);
  if (rows.every((row) => row.status === "finished")) {
    verifyAcceptance(directory, datasetPath);
    const revisions = new Map<string, string>();
    for (const row of rows) {
      const journal = readFileSync(join(directory, `${row.id}.jsonl`), "utf8");
      const header = JSON.parse(journal.slice(0, journal.indexOf("\n")));
      if (
        header.type !== "trial.started" ||
        typeof header.fixtureRevision !== "string" ||
        !/^[0-9a-f]{40,64}$/u.test(header.fixtureRevision) ||
        (revisions.has(row.caseId) && header.fixtureRevision !== revisions.get(row.caseId))
      )
        throw new Error("Trials started from different or missing fixture revisions");
      revisions.set(row.caseId, header.fixtureRevision);
    }
  }
  const rounds = Array.from({ length: pilotRepetitions }, (_, i) => {
    const round = i + 1;
    const group = rows.filter((t) => arms.some((arm) => t.id === [t.caseId, round, arm].join(".")));
    return { round, ...scorePilot(group) };
  });
  return {
    split: manifest.split,
    repetitions: pilotRepetitions,
    candidateSha: manifest.candidateSha,
    baselineSha,
    ...aggregate,
    rounds,
  };
}
