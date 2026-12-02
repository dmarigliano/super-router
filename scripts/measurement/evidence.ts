import { asRecord } from "../../src/adapters/shared.ts";
import type { ProcessInvocation, ProcessResult, ProcessRunner } from "../../src/index.ts";
import { estimateTokens } from "../../src/utils.ts";

import type { Submission } from "./fixture.ts";

export type Arm = "v0.8" | "direct" | "candidate";
export interface Trial {
  id: string;
  caseId: string;
  category: string;
  arm: Arm;
  objectiveTokens: number;
}
export interface CounterSnapshot {
  kind: "turn.completed" | "session.total";
  counts: Record<string, number>;
}
export type Entry =
  | { type: "trial.started"; fixtureRevision: string }
  | {
      type: "attempt.started";
      n: number;
      step: string;
      model: string;
      effort: string;
      sandbox: string;
      estimatedInputTokens: number;
    }
  | {
      type: "attempt.finished";
      n: number;
      events: CounterSnapshot[];
      exitCode: number | null;
      durationMs: number;
      diagnostic?: string;
    }
  | { type: "router.measurement"; step: string; event: string; payload: unknown }
  | {
      type: "trial.finished";
      accepted: boolean;
      submission?: Submission;
      engineState: string;
      accountedInputTokens: number | null;
      accountedOutputTokens: number | null;
    };

const allowedCounters = [
  "input_tokens",
  "output_tokens",
  "cached_input_tokens",
  "reasoning_output_tokens",
  "reasoning_tokens",
];

/** Keep only original numeric counters. Tool output and assistant/user messages are never persisted. */
export function readCodexCounters(stdout: string): CounterSnapshot[] {
  const snapshots: CounterSnapshot[] = [];
  for (const line of stdout.split("\n")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const event = asRecord(parsed);
    const terminal = event?.type === "turn.completed";
    const info = asRecord(asRecord(event?.payload)?.info);
    const usage = asRecord(terminal ? event?.usage : info?.total_token_usage);
    if (!usage || typeof usage !== "object") continue;
    const counts: Record<string, number> = {};
    for (const key of allowedCounters) {
      const value = usage[key];
      if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
        counts[key] = value;
    }
    snapshots.push({ kind: terminal ? "turn.completed" : "session.total", counts });
  }
  return snapshots;
}

/** Each invocation starts one new ephemeral turn. Session snapshots overlap its terminal usage. */
export function finalCounts(events: readonly CounterSnapshot[]) {
  const turns = events.filter((e) => e.kind === "turn.completed");
  return turns.length === 1 ? turns[0]?.counts : undefined;
}

export function observingRunner(
  base: ProcessRunner,
  n: number,
  step: string,
  record: (event: Entry) => void,
): ProcessRunner {
  return {
    async run(call: ProcessInvocation) {
      if (call.args[0] !== "exec") return base.run(call);
      const arg = (name: string) => {
        const index = call.args.indexOf(name);
        return index >= 0 ? (call.args[index + 1] ?? "unknown") : "unknown";
      };
      const effort =
        call.args
          .find((value) => value.startsWith("model_reasoning_effort="))
          ?.split("=")[1]
          ?.replaceAll('"', "") ?? "unknown";
      record({
        type: "attempt.started",
        n,
        step,
        model: arg("--model"),
        effort,
        sandbox: arg("--sandbox"),
        estimatedInputTokens: estimateTokens(call.input ?? ""),
      });
      const start = Date.now();
      let result: ProcessResult | undefined;
      try {
        result = await base.run(call);
        return result;
      } catch (error) {
        if (error && typeof error === "object" && "result" in error)
          result = error.result as ProcessResult;
        throw error;
      } finally {
        const diagnostic = failureClass(result);
        record({
          type: "attempt.finished",
          n,
          events: readCodexCounters(result?.stdout ?? ""),
          exitCode: result?.exitCode ?? null,
          durationMs: result?.durationMs ?? Date.now() - start,
          ...(diagnostic ? { diagnostic } : {}),
        });
      }
    },
  };
}

function failureClass(result: ProcessResult | undefined) {
  if (!result) return "spawn-error";
  if (result.timedOut) return "timeout";
  if (result.exitCode === 0) return undefined;
  const detail = `${result.stderr}\n${result.stdout}`;
  if (/usage limit|rate.limit|quota/i.test(detail)) return "usage-limit";
  if (/unauthorized|not logged in|authentication/i.test(detail)) return "authentication";
  if (/model.{0,100}(not supported|not found|not available)/i.test(detail))
    return "model-unavailable";
  return "process-error";
}
