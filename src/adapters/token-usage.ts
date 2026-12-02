import type { ReportedTokens, UsageRecord } from "../contracts.ts";
import { asNumber, emptyUsage } from "./shared.ts";

type TokenFields = { [K in keyof ReportedTokens]: unknown };

/** Keep reported zero separate from an absent counter. Budget fallbacks belong to the scheduler. */
export function providerTokenUsage(fields: TokenFields, durationMs: number): UsageRecord {
  const reported: ReportedTokens = {};
  for (const key of Object.keys(fields) as (keyof ReportedTokens)[]) {
    const value = fields[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
      reported[key] = value;
    }
  }
  return { ...emptyUsage(durationMs), ...reported, reported };
}

export function anthropicTokenUsage(
  usage: Record<string, unknown>,
  durationMs: number,
): UsageRecord {
  const read = usage.cache_read_input_tokens ?? usage.cached_input_tokens;
  const write = usage.cache_creation_input_tokens;
  // Anthropic reports ordinary input separately from cache reads and writes.
  const counts = [usage.input_tokens, read ?? 0, write ?? 0];
  const input = counts.every((n) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0)
    ? asNumber(usage.input_tokens) + asNumber(read) + asNumber(write)
    : undefined;
  return providerTokenUsage(
    {
      inputTokens: input,
      outputTokens: usage.output_tokens,
      cachedInputTokens: read,
      cacheWriteInputTokens: write,
      reasoningTokens: usage.thinking_tokens ?? usage.reasoning_tokens,
    },
    durationMs,
  );
}
