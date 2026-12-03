import type {
  ExecutionContext,
  ModelCapability,
  ProviderAdapter,
  TextMessage,
} from "../contracts.ts";
import { withCalculatedCost } from "../telemetry/cost.ts";
import { executionSignal } from "./execution-context.ts";
import {
  assertTextOnlyExecution,
  type FetchLike,
  HttpJsonClient,
  HttpProviderError,
  normalizeApiBaseUrl,
  redactKnownSecrets,
  resolveApiKey,
} from "./http-client.ts";
import {
  type ChatProvider,
  type ChatProviderId,
  chatProviderKind,
  chatProviders,
  credentialHeaders,
  usesCompletionTokenLimit,
} from "./http-providers.ts";
import { asRecord } from "./shared.ts";
import { providerTokenUsage } from "./token-usage.ts";

interface ChatOptions {
  baseUrl: string;
  models: readonly ModelCapability[];
  apiKeyEnv?: string;
  apiKey?: string;
  environment?: Readonly<Record<string, string | undefined>>;
  fetch?: FetchLike;
}

function chatMessages(context: ExecutionContext): readonly TextMessage[] {
  const messages = context.textMessages;
  if (!messages) return [{ role: "user", content: context.prompt }];
  const firstTurn = messages.findIndex((m) => m.role === "user" || m.role === "assistant");
  if (firstTurn <= 0) return messages;
  // Some upstreams accept only one system message, before the conversation.
  return [
    {
      role: "system",
      content: messages
        .slice(0, firstTurn)
        .map((m) => m.content)
        .join("\n\n"),
    },
    ...messages.slice(firstTurn),
  ];
}

function finalText(body: unknown): string | undefined {
  const record = asRecord(body);
  if (record?.error || !Array.isArray(record?.choices) || record.choices.length !== 1) return;
  const choice = asRecord(record.choices[0]);
  const message = asRecord(choice?.message);
  if (
    choice?.finish_reason !== "stop" ||
    message?.role !== "assistant" ||
    message.refusal ||
    message.function_call ||
    (message.tool_calls != null &&
      !(Array.isArray(message.tool_calls) && message.tool_calls.length === 0))
  )
    return;
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return;
  const parts: string[] = [];
  for (const item of message.content) {
    const block = asRecord(item);
    if (block?.type === "thinking") continue;
    if (block?.type !== "text" || typeof block.text !== "string") return;
    parts.push(block.text);
  }
  return parts.join("");
}

function billableOutput(usage: Record<string, unknown>, reasoning: unknown) {
  const input = usage.prompt_tokens,
    visible = usage.completion_tokens,
    total = usage.total_tokens;
  if (
    typeof input === "number" &&
    typeof visible === "number" &&
    typeof reasoning === "number" &&
    Number.isSafeInteger(reasoning) &&
    reasoning > 0 &&
    total === input + visible + reasoning
  )
    return visible + reasoning;
  return visible;
}

function reportedCost(
  kind: ChatProvider,
  usage: Record<string, unknown>,
): { usd?: number; incomplete?: true } {
  if (kind === "xai-api") {
    const ticks = usage.cost_in_usd_ticks;
    return typeof ticks === "number" && Number.isSafeInteger(ticks) && ticks >= 0
      ? { usd: ticks / 1e10 }
      : {};
  }
  if (kind !== "openrouter-api") return {};
  const amount = usage.cost;
  const valid = typeof amount === "number" && Number.isFinite(amount) && amount >= 0;
  if (usage.is_byok !== true) return valid ? { usd: amount } : {};
  // OpenRouter credits and the separately billed upstream account both contribute.
  const upstream = asRecord(usage.cost_details)?.upstream_inference_cost;
  return valid && typeof upstream === "number" && Number.isFinite(upstream) && upstream >= 0
    ? { usd: amount + upstream }
    : { incomplete: true };
}

export class ChatCompletionsAdapter implements ProviderAdapter {
  readonly #kind: ChatProvider;
  readonly #endpoint: string;
  readonly #http: HttpJsonClient;
  constructor(
    readonly id: ChatProviderId,
    private readonly options: ChatOptions,
  ) {
    const kind = chatProviderKind(id);
    if (!kind) throw new Error("Unknown chat provider");
    this.#kind = kind;
    this.#endpoint = `${normalizeApiBaseUrl(options.baseUrl)}/chat/completions`;
    this.#http = new HttpJsonClient(options);
  }
  #key() {
    return resolveApiKey(
      this.options.apiKey,
      this.options.environment ?? process.env,
      this.options.apiKeyEnv ?? chatProviders[this.#kind],
    );
  }
  async isAvailable() {
    return Boolean(this.#key());
  }
  async checkAvailability() {
    const authenticated = await this.isAvailable();
    return { installed: true, authenticated, available: authenticated };
  }
  async execute(ctx: ExecutionContext) {
    assertTextOnlyExecution(ctx, this.id);
    const key = this.#key();
    if (!key) throw new HttpProviderError(`${this.id} requires a provider key`);
    const maxTokens = Math.floor(ctx.step.outputBudget);
    if (!Number.isSafeInteger(maxTokens) || maxTokens < 1)
      throw new HttpProviderError("Invalid output token limit");
    const account = (data: unknown, duration: number) => {
      const usage = asRecord(asRecord(data)?.usage) ?? {};
      const input = asRecord(usage.prompt_tokens_details);
      const output = asRecord(usage.completion_tokens_details);
      const cost = reportedCost(this.#kind, usage);
      const calculated = withCalculatedCost(
        providerTokenUsage(
          {
            inputTokens: usage.prompt_tokens,
            // Chat APIs differ on whether completion_tokens includes reasoning.
            outputTokens: billableOutput(usage, output?.reasoning_tokens),
            cachedInputTokens:
              input?.cached_tokens ?? usage.cached_tokens ?? usage.prompt_cache_hit_tokens,
            cacheWriteInputTokens: input?.cache_write_tokens,
            reasoningTokens: output?.reasoning_tokens,
          },
          duration,
          cost.usd,
        ),
        ctx.route,
        this.options.models,
      );
      return cost.incomplete ? { ...calculated, costFinal: false } : calculated;
    };
    const signal = executionSignal(ctx);
    const response = await this.#http.postJson(
      this.#endpoint,
      {
        model: ctx.route.model,
        messages: chatMessages(ctx),
        ...(usesCompletionTokenLimit(this.#kind)
          ? { max_completion_tokens: maxTokens }
          : { max_tokens: maxTokens }),
        stream: false,
      },
      {
        headers: credentialHeaders(this.id, key),
        secrets: [key],
        timeoutMs: ctx.timeoutMs,
        ...(signal ? { signal } : {}),
        errorUsage: (data, duration) =>
          asRecord(asRecord(data)?.usage) ? account(data, duration) : undefined,
      },
    );
    const usage = account(response.data, response.durationMs);
    const text = finalText(response.data);
    if (!text?.trim()) {
      const failure = new HttpProviderError(`${this.id} returned no completed text answer`);
      failure.usage = usage;
      throw failure;
    }
    return { output: redactKnownSecrets(text.trim(), [key]), usage, artifacts: [] };
  }
}
