import type { ProviderAdapter, ProviderConfig, RouterConfig } from "../contracts.ts";
import { AnthropicApiAdapter } from "./anthropic-api.ts";
import { ChatCompletionsAdapter } from "./chat-completions.ts";
import { ClaudeCodeAdapter } from "./claude-code.ts";
import { CodexAdapter } from "./codex.ts";
import { DryRunAdapter } from "./dry-run.ts";
import type { FetchLike } from "./http-client.ts";
import { isChatProvider, isHttpProvider } from "./http-providers.ts";
import { OpenAIApiAdapter } from "./openai-api.ts";
import type { ProcessRunner } from "./process-runner.ts";

export function createHttpAdapter(
  provider: ProviderConfig,
  credentials: {
    apiKey?: string;
    environment?: Readonly<Record<string, string | undefined>>;
    fetch?: FetchLike;
  } = {},
): ProviderAdapter {
  const options = {
    models: provider.models,
    ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
    ...(provider.apiKeyEnv ? { apiKeyEnv: provider.apiKeyEnv } : {}),
    ...credentials,
  };
  if (provider.id === "openai-api")
    return new OpenAIApiAdapter({
      ...options,
      includeReasoningEffort: provider.sendEffort ?? true,
    });
  if (provider.id === "anthropic-api")
    return new AnthropicApiAdapter({ ...options, includeEffort: provider.sendEffort ?? true });
  if (isChatProvider(provider.id) && provider.baseUrl)
    return new ChatCompletionsAdapter(provider.id, { ...options, baseUrl: provider.baseUrl });
  throw new Error(`Unsupported HTTP provider or missing base URL: ${provider.id}`);
}

export interface AdapterFactoryOptions {
  runners?: Readonly<Record<string, ProcessRunner>>;
  includeDryRun?: boolean;
}

export function createProviderAdapters(
  config: RouterConfig,
  options: AdapterFactoryOptions = {},
): ProviderAdapter[] {
  const adapters: ProviderAdapter[] = [];
  for (const provider of config.providers.filter((candidate) => candidate.enabled)) {
    if (provider.id === "claude-code") {
      if (!provider.executable) throw new Error("claude-code requires an executable");
      adapters.push(
        new ClaudeCodeAdapter({
          executable: provider.executable,
          models: provider.models,
          meteredBilling: provider.billingMode === "metered",
          ...(options.runners?.[provider.id] ? { runner: options.runners[provider.id] } : {}),
        }),
      );
    } else if (provider.id === "codex") {
      if (!provider.executable) throw new Error("codex requires an executable");
      adapters.push(
        new CodexAdapter({
          executable: provider.executable,
          models: provider.models,
          meteredBilling: provider.billingMode === "metered",
          ...(options.runners?.[provider.id] ? { runner: options.runners[provider.id] } : {}),
        }),
      );
    } else if (isHttpProvider(provider.id)) {
      adapters.push(createHttpAdapter(provider));
    }
  }
  if (options.includeDryRun ?? config.dryRun) adapters.push(new DryRunAdapter());
  return adapters;
}
