import { AnthropicApiAdapter } from "../adapters/anthropic-api.ts";
import type { AbortableExecutionContext } from "../adapters/execution-context.ts";
import { type FetchLike, HttpProviderError } from "../adapters/http-client.ts";
import { OpenAIApiAdapter } from "../adapters/openai-api.ts";
import type {
  AgentCapability,
  ModelCapability,
  ProviderConfig,
  RouterConfig,
  TextMessage,
  UsageRecord,
} from "../contracts.ts";
import { createTaskSpec } from "../intake/task-spec.ts";
import { prepareTaskPlan } from "../planning/task-plan.ts";
import { materializeRouteCapabilities } from "../routing/capability-materialization.ts";
import { routeExecutionPlan } from "../routing/optimizer.ts";
import { normalizeJsonResponse, suppliedJsonContract } from "../structured-response.ts";
import { estimateTokens, stableHash } from "../utils.ts";
import { GatewayError, type Principal, type TeamPolicy } from "./credentials.ts";
import type { CircuitPolicy, GatewayStore, Outcome } from "./store.ts";

export interface TextRequest {
  agent?: string;
  expectedText?: string;
  model: string;
  messages: TextMessage[];
  maxTokens: number;
}
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new GatewayError(400, "invalid_json_object");
  return value as Record<string, unknown>;
}
export function acceptFields(body: Record<string, unknown>, allowed: readonly string[]) {
  if (Object.keys(body).some((k) => !allowed.includes(k)))
    throw new GatewayError(400, "unsupported_parameter");
}
export function parseText(value: unknown, maxOutput: number): TextRequest {
  const b = object(value);
  acceptFields(b, [
    "model",
    "super_router_agent",
    "super_router_expected_text",
    "messages",
    "max_tokens",
    "max_completion_tokens",
    "stream",
    "n",
    "store",
  ]);
  if (
    (b.stream !== undefined && b.stream !== false) ||
    (b.store !== undefined && b.store !== false) ||
    (b.n !== undefined && b.n !== 1)
  )
    throw new GatewayError(400, "unsupported_text_option");
  if (
    typeof b.model !== "string" ||
    !b.model ||
    b.model.length > 256 ||
    !Array.isArray(b.messages) ||
    !b.messages.length ||
    b.messages.length > 128
  )
    throw new GatewayError(400, "invalid_chat");
  if (b.max_tokens !== undefined && b.max_completion_tokens !== undefined)
    throw new GatewayError(400, "conflicting_token_limits");
  const max = b.max_completion_tokens ?? b.max_tokens ?? Math.min(512, maxOutput);
  if (typeof max !== "number" || !Number.isSafeInteger(max) || max <= 0 || max > maxOutput)
    throw new GatewayError(400, "invalid_token_limit");
  let haveUser = false;
  const messages = b.messages.map((raw): TextMessage => {
    const m = object(raw);
    acceptFields(m, ["role", "content"]);
    if (
      !["system", "developer", "user", "assistant"].includes(String(m.role)) ||
      typeof m.content !== "string" ||
      !m.content.trim()
    )
      throw new GatewayError(400, "invalid_message");
    if (
      (haveUser && (m.role === "system" || m.role === "developer")) ||
      (!haveUser && m.role === "assistant")
    )
      throw new GatewayError(400, "invalid_role_order");
    if (m.role === "user") haveUser = true;
    return { role: m.role as TextMessage["role"], content: m.content };
  });
  if (!haveUser) throw new GatewayError(400, "user_message_required");
  if (
    b.super_router_agent !== undefined &&
    (typeof b.super_router_agent !== "string" ||
      !/^[a-z][a-z0-9_-]{0,63}$/u.test(b.super_router_agent))
  )
    throw new GatewayError(400, "invalid_agent");
  if (
    b.super_router_expected_text !== undefined &&
    typeof b.super_router_expected_text !== "string"
  )
    throw new GatewayError(400, "invalid_expected_text");
  return {
    model: b.model,
    ...(typeof b.super_router_expected_text === "string"
      ? { expectedText: b.super_router_expected_text }
      : {}),
    messages,
    maxTokens: max,
    ...(typeof b.super_router_agent === "string" ? { agent: b.super_router_agent } : {}),
  };
}
export function grantedModels(config: RouterConfig, p: TeamPolicy): ModelCapability[] {
  return config.providers.flatMap((provider) => {
    if (
      !provider.enabled ||
      provider.transport !== "http" ||
      provider.billingMode !== "metered" ||
      !p.providers.some((id) => id === provider.id) ||
      (p.regions.length && !p.regions.includes(provider.region ?? "unknown"))
    )
      return [];
    return provider.models
      .filter(
        (m) =>
          m.enabled &&
          m.provider === provider.id &&
          (!p.models.length || p.models.includes(`${m.provider}/${m.model}`)),
      )
      .map((m) => ({ ...m, tools: [] }));
  });
}
export function availableModels(store: GatewayStore, p: Principal, config: RouterConfig) {
  const available = store.available(p);
  return grantedModels(config, store.policy(p)).flatMap((m) => {
    const source = available.get(`${m.provider}/${m.model}`);
    return source ? [{ ...m, availability: source }] : [];
  });
}
function buildAdapter(provider: ProviderConfig, key: string, fetch?: FetchLike) {
  const base = {
    ...(fetch ? { fetch } : {}),
    apiKey: key,
    environment: {},
    models: provider.models,
    ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
  };
  return provider.id === "openai-api"
    ? new OpenAIApiAdapter({ ...base, includeReasoningEffort: provider.sendEffort ?? true })
    : new AnthropicApiAdapter({ ...base, includeEffort: provider.sendEffort ?? true });
}
function failure(error: unknown, signal: AbortSignal): Outcome {
  if (signal.aborted) return "cancelled";
  if (!(error instanceof HttpProviderError)) return "failed";
  if (error.status === 401 || error.status === 403) return "unauthorized";
  if (
    error.status === 429 ||
    error.status === 408 ||
    (error.status !== undefined && error.status >= 500)
  )
    return "transient";
  if (error.status === undefined && /timed out|request failed|aborted/i.test(error.message))
    return "transient";
  return "failed";
}
function chatUsage(usage: UsageRecord) {
  const u = usage.reported;
  if (u?.inputTokens === undefined || u.outputTokens === undefined) return;
  return {
    prompt_tokens: u.inputTokens,
    completion_tokens: u.outputTokens,
    total_tokens: u.inputTokens + u.outputTokens,
    ...(u.cachedInputTokens === undefined
      ? {}
      : { prompt_tokens_details: { cached_tokens: u.cachedInputTokens } }),
    ...(u.reasoningTokens === undefined
      ? {}
      : { completion_tokens_details: { reasoning_tokens: u.reasoningTokens } }),
  };
}
export async function completeText(
  store: GatewayStore,
  p: Principal,
  config: RouterConfig,
  request: TextRequest,
  run: { id: string; started: number; deadline: number },
  signal: AbortSignal,
  circuit: CircuitPolicy,
  fetch?: FetchLike,
) {
  const prompt = JSON.stringify(request.messages),
    input = estimateTokens(prompt);
  const task = createTaskSpec(request.messages.map((m) => m.content).join("\n"), {
    config,
    privacy: "ephemeral",
    id: run.id,
  });
  if (task.requiresHumanApproval) throw new GatewayError(403, "approval_required");
  if (input > task.budget.maxInputTokens) throw new GatewayError(400, "input_budget_exceeded");
  const lastUser = [...request.messages].reverse().find((m) => m.role === "user");
  const contract = lastUser && suppliedJsonContract(lastUser.content);
  const policy = store.policy(p);
  const grants = policy.agents ?? [];
  if (request.agent && !grants.some((a) => a.id === request.agent))
    throw new GatewayError(403, "agent_not_granted");
  const agents: AgentCapability[] = grants.map((a) => ({
    id: a.id,
    description: stableHash(a.instructions),
    instructionCharacters: a.instructions.trim().length,
    taskTypes: [task.intent],
    domains: ["general"],
    tools: [],
    skills: [],
    riskCeiling: "medium",
    enabled: true,
    contextOverheadTokens: estimateTokens(
      JSON.stringify({ kind: "agent", id: a.id, instructions: a.instructions.trim() }),
    ),
  }));
  const all = grantedModels(config, policy);
  const selected = all.filter(
    (m) =>
      request.model === "auto" ||
      request.model === `${m.provider}/${m.model}` ||
      request.model === m.model,
  );
  if (!selected.length) throw new GatewayError(404, "model_not_available");
  if (request.model !== "auto" && selected.length > 1)
    throw new GatewayError(400, "use_qualified_model");
  const available = store.available(p),
    models = selected.filter((m) => available.has(`${m.provider}/${m.model}`));
  if (!models.length) throw new GatewayError(503, "no_available_provider");
  const draft = prepareTaskPlan(task, {
    kind: "messages",
    inputTokens: input,
    maxTokens: request.maxTokens,
    ...(contract ? { contract } : {}),
  });
  if (request.expectedText !== undefined && draft.nodes[0])
    draft.nodes[0].verification.minimumScore = 1;
  let ranked: ReturnType<typeof routeExecutionPlan>;
  try {
    ranked = routeExecutionPlan(
      draft,
      { models, agents, skills: [], discoveredAt: new Date().toISOString() },
      config,
      {
        disableAgents: !agents.length,
        ...(request.agent ? { requiredAgent: request.agent } : {}),
        disableSkills: true,
        maxFallbacks: models.length * 4,
      },
    );
  } catch {
    throw new GatewayError(422, "no_feasible_text_route");
  }
  const node = ranked.plan.nodes[0];
  if (!node?.route) throw new GatewayError(422, "no_feasible_text_route");
  const spent = { input: 0, output: 0, cost: 0 },
    unavailable = new Set<string>();
  let n = 0,
    lastError = new GatewayError(503, "no_available_provider");
  for (const route of [node.route, ...(ranked.fallbacks[node.id] ?? [])]) {
    if (signal.aborted) throw new GatewayError(499, "client_disconnected");
    if (n >= task.budget.maxAttempts) break;
    if (unavailable.has(route.provider)) continue;
    const remaining = run.deadline - Date.now();
    if (remaining <= 0) throw new GatewayError(504, "request_expired");
    const provider = config.providers.find((v) => v.id === route.provider),
      model = models.find((v) => v.provider === route.provider && v.model === route.model);
    const agent = grants.find((a) => a.id === route.agent);
    const materialized = agent
      ? materializeRouteCapabilities({ agents: grants, skills: [] }, route)
      : undefined;
    const instructions = materialized?.agent?.instructions;
    const messages: TextMessage[] = instructions
      ? [{ role: "system", content: instructions }, ...request.messages]
      : request.messages;
    const routeInput = instructions ? estimateTokens(JSON.stringify(messages)) : input;
    if (
      !provider ||
      !model ||
      request.maxTokens > model.maxOutputTokens ||
      routeInput + request.maxTokens > model.contextWindow
    )
      continue;
    const reserve = {
      input: routeInput,
      output: request.maxTokens,
      cost: Math.max(
        route.expectedCostUsd,
        (routeInput * model.inputCostPerMillion + request.maxTokens * model.outputCostPerMillion) /
          1000000,
      ),
    };
    if (
      spent.input + routeInput > task.budget.maxInputTokens ||
      spent.output + reserve.output > task.budget.maxOutputTokens ||
      spent.cost + reserve.cost > task.budget.maxCostUsd
    ) {
      lastError = new GatewayError(422, "request_budget_exhausted");
      continue;
    }
    const d = store.dispatch(p, run.id, n + 1, route, provider.region ?? "unknown", reserve, agent);
    if (!d) continue;
    n++;
    const ctx: AbortableExecutionContext = {
      cwd: "",
      runId: run.id,
      task,
      step: node,
      route,
      prompt: instructions ? JSON.stringify(messages) : prompt,
      textMessages: messages,
      ...(materialized ? { materializedCapabilities: materialized } : {}),
      providerRequestId: `${run.id}.${n}`,
      timeoutMs: remaining,
      signal,
    };
    let output: string | undefined, usage: UsageRecord | undefined, outcome: Outcome;
    try {
      const result = await buildAdapter(provider, d.key, fetch).execute(ctx);
      output = contract ? normalizeJsonResponse(result.output, contract) : result.output;
      usage = result.usage;
      outcome =
        output && (request.expectedText === undefined || output === request.expectedText)
          ? "completed"
          : "failed";
    } catch (error) {
      outcome = failure(error, signal);
      if (error instanceof HttpProviderError) usage = error.usage;
    }
    store.settle(d, outcome, usage, circuit);
    spent.input += usage?.reported?.inputTokens ?? reserve.input;
    spent.output += usage?.reported?.outputTokens ?? reserve.output;
    spent.cost += usage?.costFinal ? usage.costUsd : reserve.cost;
    // Recheck the access key even for failures. Rotation or revocation cannot authorize a response.
    store.policy(p);
    if (signal.aborted) throw new GatewayError(499, "client_disconnected");
    if (Date.now() >= run.deadline) throw new GatewayError(504, "request_expired");
    if (
      spent.input > task.budget.maxInputTokens ||
      spent.output > task.budget.maxOutputTokens ||
      spent.cost > task.budget.maxCostUsd
    )
      throw new GatewayError(422, "request_budget_exhausted");
    if (outcome === "completed" && usage && output) {
      store.complete(p, d, route.model, provider.region ?? "unknown");
      const counts = chatUsage(usage);
      return {
        id: run.id,
        object: "chat.completion",
        ...(contract || agent || request.expectedText !== undefined
          ? {
              super_router: {
                ...(request.expectedText !== undefined
                  ? { verification: "exact-text" }
                  : contract
                    ? { verification: "format-only" }
                    : {}),
                ...(agent ? { agent: agent.id } : {}),
              },
            }
          : {}),
        created: Math.floor(run.started / 1000),
        model: `${route.provider}/${route.model}`,
        choices: [
          { index: 0, message: { role: "assistant", content: output }, finish_reason: "stop" },
        ],
        ...(counts ? { usage: counts } : {}),
      };
    }
    if (outcome !== "transient" && outcome !== "unauthorized")
      throw new GatewayError(502, "upstream_failure");
    unavailable.add(route.provider);
    lastError = new GatewayError(
      outcome === "unauthorized" ? 502 : 503,
      outcome === "unauthorized" ? "provider_credential_rejected" : "provider_unavailable",
    );
  }
  throw lastError;
}
