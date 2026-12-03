export const chatProviders = {
  "gemini-api": "GEMINI_API_KEY",
  "mistral-api": "MISTRAL_API_KEY",
  "qwen-api": "DASHSCOPE_API_KEY",
  "kimi-api": "MOONSHOT_API_KEY",
  "openrouter-api": "OPENROUTER_API_KEY",
  "local-api": "LOCAL_LLM_API_KEY",
  "deepseek-api": "DEEPSEEK_API_KEY",
  "xai-api": "XAI_API_KEY",
  "groq-api": "GROQ_API_KEY",
  "bedrock-api": "AWS_BEARER_TOKEN_BEDROCK",
  "azure-api": "AZURE_OPENAI_API_KEY",
  "vertex-api": "VERTEX_ACCESS_TOKEN",
  "ollama-api": "OLLAMA_API_KEY",
  "vllm-api": "VLLM_API_KEY",
  "litellm-api": "LITELLM_API_KEY",
} as const;

export type ChatProvider = keyof typeof chatProviders;
export type ChatProviderId = ChatProvider | `${ChatProvider}--${string}`;
export type HttpProvider = "openai-api" | "anthropic-api" | ChatProviderId;
export function chatProviderKind(id: string): ChatProvider | undefined {
  const [kind, alias, extra] = id.split("--");
  if (
    !kind ||
    extra !== undefined ||
    (alias !== undefined && !/^[a-z][a-z0-9]{0,31}$/u.test(alias))
  )
    return;
  return Object.hasOwn(chatProviders, kind) ? (kind as ChatProvider) : undefined;
}
export function isChatProvider(id: string): id is ChatProviderId {
  return chatProviderKind(id) !== undefined;
}
export function isHttpProvider(id: string): id is HttpProvider {
  return id === "openai-api" || id === "anthropic-api" || isChatProvider(id);
}

export function credentialHeaders(provider: HttpProvider, key: string): Record<string, string> {
  if (provider === "anthropic-api") return { "x-api-key": key, "anthropic-version": "2023-06-01" };
  if (chatProviderKind(provider) === "azure-api") return { "api-key": key };
  return { authorization: `Bearer ${key}` };
}
export function requiresDeploymentScope(provider: HttpProvider) {
  const kind = chatProviderKind(provider);
  return kind === "vertex-api" || kind === "azure-api";
}
export function usesCompletionTokenLimit(provider: ChatProvider) {
  return ["kimi-api", "azure-api", "groq-api"].includes(provider);
}
