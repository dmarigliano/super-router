import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ReportedTokens } from "../../src/contracts.ts";
import { stableHash } from "../../src/utils.ts";
import { type Arm, type Entry, finalCounts, type Trial } from "./evidence.ts";
import { checkSubmission, type Fixture, oraclePath } from "./fixture.ts";

const rawFields = {
  inputTokens: "input_tokens",
  outputTokens: "output_tokens",
  cachedInputTokens: "cached_input_tokens",
  reasoningTokens: "reasoning_output_tokens",
} as const;

export const arms: readonly Arm[] = ["v0.8", "direct", "candidate"];

export function summarizeTrial(trial: Trial, entries: readonly Entry[], torn = false) {
  const starts = new Map<number, Extract<Entry, { type: "attempt.started" }>>();
  const ends = new Map<number, Extract<Entry, { type: "attempt.finished" }>>();
  let outcome: Extract<Entry, { type: "trial.finished" }> | undefined;
  const native: Record<string, ReportedTokens[]> = Object.create(null);
  let started = false;
  for (const entry of entries) {
    if (outcome) throw new Error(`Journal continues after trial.finished: ${trial.id}`);
    switch (entry.type) {
      case "trial.started":
        if (started) throw new Error(`Duplicate trial start: ${trial.id}`);
        started = true;
        break;
      case "attempt.started":
        if (!started || starts.has(entry.n)) throw new Error(`Invalid attempt start: ${trial.id}`);
        starts.set(entry.n, entry);
        break;
      case "attempt.finished":
        if (!starts.has(entry.n) || ends.has(entry.n))
          throw new Error(`Unmatched attempt: ${trial.id}`);
        ends.set(entry.n, entry);
        break;
      case "trial.finished":
        if (!started || typeof entry.accepted !== "boolean")
          throw new Error(`Invalid trial outcome: ${trial.id}`);
        outcome = entry;
        break;
      case "router.measurement": {
        if (entry.event === "provider.settled") {
          const data = entry.payload as { reported?: ReportedTokens };
          const receipts = native[entry.step] ?? [];
          receipts.push(data.reported ?? {});
          native[entry.step] = receipts;
        }
        break;
      }
      default:
        throw new Error("Unknown measurement event");
    }
  }
  let input = 0,
    output = 0,
    measured = 0,
    cached = 0,
    cacheObserved = 0,
    estimatedPrompt = 0;
  const stepCounts = new Map<string, number>();
  let reconciled = 0,
    discrepancies = 0;
  for (const [n, begin] of starts) {
    const stepAttempt = stepCounts.get(begin.step) ?? 0;
    stepCounts.set(begin.step, stepAttempt + 1);
    estimatedPrompt += begin.estimatedInputTokens;
    const counters = finalCounts(ends.get(n)?.events ?? []);
    if (trial.arm === "candidate" && counters) {
      const receipt = native[begin.step]?.[stepAttempt];
      if (
        receipt &&
        Object.entries(rawFields).every(([field, raw]) => {
          const original =
            field === "reasoningTokens"
              ? (counters.reasoning_tokens ?? counters.reasoning_output_tokens)
              : counters[raw];
          return receipt[field as keyof ReportedTokens] === original;
        })
      )
        reconciled++;
      else discrepancies++;
    }
    input += counters?.input_tokens ?? 0;
    output += counters?.output_tokens ?? 0;
    if (counters?.input_tokens !== undefined && counters.output_tokens !== undefined) measured++;
    if (counters?.cached_input_tokens !== undefined) {
      cached += counters.cached_input_tokens;
      cacheObserved++;
    }
  }
  return {
    ...trial,
    status:
      torn || outcome?.engineState === "interrupted"
        ? "interrupted"
        : outcome
          ? "finished"
          : started
            ? "interrupted"
            : "not-started",
    accepted: outcome?.accepted ?? null,
    engineState: outcome?.engineState ?? null,
    attempts: starts.size,
    retries: [...stepCounts.values()].reduce((n, count) => n + count - 1, 0),
    reconciled,
    discrepancies,
    measuredAttempts: measured,
    reportedInput: input,
    reportedOutput: output,
    reportedCacheReads: cached,
    cacheObservations: cacheObserved,
    estimatedPromptTokens: estimatedPrompt,
    accountedInput: outcome?.accountedInputTokens ?? null,
    accountedOutput: outcome?.accountedOutputTokens ?? null,
  };
}

export function verifyAcceptance(directory: string, casesPath: string) {
  const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
  const cases = readFileSync(casesPath, "utf8");
  if (
    stableHash(cases) !== manifest.datasetSha256 ||
    stableHash(readFileSync(oraclePath, "utf8")) !== manifest.oracleSha256
  )
    throw new Error("Use the dataset and oracle pinned in the manifest");
  const fixtures = JSON.parse(cases) as Fixture[];
  const report = measurementReport(directory);
  return report.trials.map((trial) => {
    const fixture = fixtures.find((item) => item.id === trial.caseId);
    if (!fixture || trial.status !== "finished") throw new Error(`Incomplete trial: ${trial.id}`);
    const journal = readFileSync(join(directory, `${trial.id}.jsonl`), "utf8").trimEnd();
    const last = JSON.parse(journal.slice(journal.lastIndexOf("\n") + 1)) as Entry;
    if (last.type !== "trial.finished" || !last.submission)
      throw new Error(`Missing acceptance evidence: ${trial.id}`);
    const accepted = checkSubmission(fixture, last.submission);
    if (accepted !== trial.accepted) throw new Error(`External verdict mismatch: ${trial.id}`);
    return { trial: trial.id, accepted };
  });
}

export function measurementReport(directory: string) {
  const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8")) as {
    schemaVersion: number;
    trials: Trial[];
  };
  if (manifest.schemaVersion !== 1) throw new Error("Unsupported measurement manifest");
  const ids = new Set<string>();
  const trials = manifest.trials.map((trial) => {
    if (!/^[a-zA-Z0-9_.-]+$/.test(trial.id) || ids.has(trial.id) || !arms.includes(trial.arm))
      throw new Error("Invalid or duplicate trial ID");
    ids.add(trial.id);
    const path = join(directory, `${trial.id}.jsonl`);
    const data = existsSync(path) ? readFileSync(path, "utf8") : "";
    // Every committed record is newline terminated. An interrupted append leaves an untrusted tail.
    const lines = data.split("\n");
    const tail = lines.pop();
    return summarizeTrial(
      trial,
      lines.map((line) => JSON.parse(line) as Entry),
      Boolean(tail),
    );
  });
  const totals = arms.map((arm) => {
    const rows = trials.filter((t) => t.arm === arm);
    const accepted = rows.filter((t) => t.accepted === true).length;
    const finished = rows.filter((t) => t.status === "finished").length;
    const attempts = rows.reduce((n, t) => n + t.attempts, 0);
    const measured = rows.reduce((n, t) => n + t.measuredAttempts, 0);
    const input = rows.reduce((n, t) => n + t.reportedInput, 0);
    const output = rows.reduce((n, t) => n + t.reportedOutput, 0);
    const visible = rows.reduce((n, t) => n + t.estimatedPromptTokens, 0);
    const retries = rows.reduce((n, t) => n + t.retries, 0);
    const discrepancies = rows.reduce((n, t) => n + t.discrepancies, 0);
    const complete =
      rows.length > 0 &&
      finished === rows.length &&
      attempts === measured &&
      discrepancies === 0 &&
      rows.every((t) => t.attempts > 0);
    const categories = [...new Set(rows.map((t) => t.category))].map((category) => {
      const cases = rows.filter((t) => t.category === category);
      const passed = cases.filter((t) => t.accepted === true).length;
      return {
        category,
        scheduled: cases.length,
        accepted: passed,
        acceptanceRate: cases.every((t) => t.status === "finished") ? passed / cases.length : null,
      };
    });
    return {
      arm,
      scheduled: rows.length,
      finished,
      accepted,
      attempts,
      retries,
      measuredAttempts: measured,
      unknownAttempts: attempts - measured,
      reconciledCandidateReceipts: rows.reduce((n, t) => n + t.reconciled, 0),
      discrepancies,
      reportedInput: input,
      reportedOutput: output,
      reportedCacheReads: rows.reduce((n, t) => n + t.reportedCacheReads, 0),
      cacheObservations: rows.reduce((n, t) => n + t.cacheObservations, 0),
      knownTokens: input + output,
      tokensPerAcceptedTask: complete && accepted > 0 ? (input + output) / accepted : null,
      estimatedSubmittedPromptTokens: visible,
      estimatedExtraSubmittedTokens: rows.reduce(
        (n, t) => n + (t.attempts ? t.estimatedPromptTokens - t.objectiveTokens : 0),
        0,
      ),
      inputScopeDifference: complete ? input - visible : null,
      subscriptionMarginalUsd: 0,
      marginalUsdPerAcceptedTask: complete && accepted > 0 ? 0 : null,
      subscriptionAllocatedUsd: null,
      predictedMarginalUsd: 0,
      marginalCostPredictionErrorPercent: null,
      complete,
      categories,
    };
  });
  return { schemaVersion: 1, totals, trials };
}
