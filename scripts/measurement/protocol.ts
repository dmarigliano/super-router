import { estimateTokens } from "../../src/utils.ts";
import type { Arm, Trial } from "./evidence.ts";
import type { Fixture } from "./fixture.ts";

export const arms: readonly Arm[] = ["v0.8", "direct", "candidate"];
export const baselineSha = "454d4ebc49ba97abaee9a1d359de6fbde2eb32ab";
export const cliVersion = "codex-cli 0.150.1";
export const pilotRepetitions = 3;

export function scheduleTrials(cases: Fixture[], repetitions: number): Trial[] {
  const trials: Trial[] = [];
  for (let round = 0; round < repetitions; round++) {
    for (const [index, c] of cases.entries()) {
      const rotation = (round + index) % arms.length;
      for (const arm of [...arms.slice(rotation), ...arms.slice(0, rotation)]) {
        trials.push({
          id: [c.id, round + 1, arm].join("."),
          caseId: c.id,
          category: c.category,
          arm,
          objectiveTokens: estimateTokens(c.prompt),
        });
      }
    }
  }
  return trials;
}
