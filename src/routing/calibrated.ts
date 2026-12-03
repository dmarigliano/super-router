import type { CapabilitySnapshot, ExecutionPlan, RouterConfig } from "../contracts.ts";
import { stableHash } from "../utils.ts";
import observations from "./calibration-v1.json";
import catalog from "./catalog-v1.json";
import {
  type RoutedExecutionPlan,
  type RouteOptimizationOptions,
  routeExecutionPlan,
} from "./optimizer.ts";
import { promotionGates } from "./promotion.ts";
import release from "./routing-release.json";

export type RoutingMode = "legacy" | "shadow" | "trial" | "calibrated";
export type Strategy = "incumbent" | "luna" | "balanced" | "staged" | "escalate";
export interface RoutingEstimate {
  strategy: Strategy;
  model: string;
  effort: string;
  samples: number;
  firstPassRate: number;
  acceptanceProbability: number;
  preparationTokens: number;
  executionTokens: number;
  validationTokens: number;
  recoveryTokens: number;
  expectedInput: number;
  expectedOutput: number;
  expectedTokens: number;
  tokensPerAccepted: number;
  marginalUsd: number;
}
export interface RoutingDecision {
  mode: RoutingMode;
  applied: boolean;
  promoted: boolean;
  selected: Strategy | null;
  reason: string;
  estimates: RoutingEstimate[];
  rejected: { strategy: Strategy; reason: string }[];
  profileHash: string;
  catalogVersion: string;
  catalogHash: string;
}
export const routingProfileHash = stableHash(JSON.stringify(observations));
export const routingCatalogHash = stableHash(JSON.stringify(catalog));
export { catalog as calibratedCatalog };

const sol = "gpt-5.6-sol",
  luna = "gpt-5.6-luna";
const strategies: Strategy[] = ["incumbent", "luna", "balanced", "staged", "escalate"];
interface Sample {
  category: string;
  strategy: string;
  accepted: boolean;
  baseIn: number;
  baseOut: number;
  repairIn: number;
  repairOut: number;
  preparation: number;
  validation: number;
  promptEstimate: number;
  repairs: number;
}
const samples: readonly Sample[] = observations.records;
function estimate(
  strategy: Strategy,
  source: ExecutionPlan,
  maxAttempts: number,
): RoutingEstimate | undefined {
  const group = (key: Strategy) =>
    samples.filter((s) => s.category === source.task.intent && s.strategy === key);
  const rows = group(strategy === "escalate" ? "luna" : strategy);
  const rescue = strategy === "escalate" ? group("balanced") : rows;
  if (!rows.length || !rescue.length) return;
  const mean = (
    list: readonly Sample[],
    field:
      | "baseIn"
      | "baseOut"
      | "repairIn"
      | "repairOut"
      | "preparation"
      | "validation"
      | "promptEstimate",
  ) => list.reduce((a, r) => a + r[field], 0) / list.length;
  const success = (list: readonly Sample[], first: boolean) =>
    (list.filter((r) => r.accepted && (!first || !r.repairs)).length + 1) / (list.length + 2);
  const firstPassRate = success(rows, true);
  const failure = maxAttempts > 1 ? 1 - firstPassRate : 0;
  const repairs = rescue.filter((r) => r.repairs);
  const repairIn =
    strategy !== "escalate" && repairs.length ? mean(repairs, "repairIn") : mean(rescue, "baseIn");
  const repairOut =
    strategy !== "escalate" && repairs.length
      ? mean(repairs, "repairOut")
      : mean(rescue, "baseOut");
  const contextDelta = Math.max(
    0,
    source.nodes.reduce((a, n) => a + n.routeRequest.expectedInputTokens, 0) -
      mean(rows, "promptEstimate"),
  );
  const baseIn = mean(rows, "baseIn") + contextDelta,
    baseOut = mean(rows, "baseOut");
  const expectedInput = Math.ceil(baseIn + failure * repairIn),
    expectedOutput = Math.ceil(baseOut + failure * repairOut);
  const expectedTokens = expectedInput + expectedOutput;
  const acceptanceProbability =
    maxAttempts === 1
      ? firstPassRate
      : strategy === "escalate"
        ? firstPassRate + failure * success(rescue, true)
        : success(rows, false);
  const preparationTokens = Math.round(mean(rows, "preparation") + contextDelta),
    validationTokens = Math.round(mean(rows, "validation"));
  return {
    strategy,
    model: strategy === "luna" || strategy === "escalate" ? luna : sol,
    effort: strategy === "balanced" ? "balanced" : "economy",
    samples: rows.length,
    firstPassRate,
    acceptanceProbability,
    preparationTokens,
    validationTokens,
    executionTokens: Math.max(
      0,
      Math.round(baseIn + baseOut) - preparationTokens - validationTokens,
    ),
    recoveryTokens: Math.round(failure * (repairIn + repairOut)),
    expectedInput,
    expectedOutput,
    expectedTokens,
    tokensPerAccepted: expectedTokens / acceptanceProbability,
    marginalUsd: 0,
  };
}
export interface CalibrationRequest {
  mode: Exclude<RoutingMode, "legacy">;
  trialStrategy?: Strategy;
  eligibility: boolean;
  incumbent: RoutedExecutionPlan;
  incumbentLocal: boolean;
  staged: ExecutionPlan;
  single: ExecutionPlan;
  snapshot: CapabilitySnapshot;
  config: RouterConfig;
  routing: RouteOptimizationOptions;
}
export function calibrate(request: CalibrationRequest) {
  const { mode, incumbent, single, staged, config, routing } = request;
  const promoted =
    release.controlsPassed &&
    release.profileHash === routingProfileHash &&
    release.catalogHash === routingCatalogHash &&
    promotionGates(release.rows).passed;
  const decision: RoutingDecision = {
    mode,
    applied: false,
    promoted,
    selected: null,
    reason: "",
    estimates: [],
    rejected: [],
    profileHash: routingProfileHash,
    catalogVersion: catalog.version,
    catalogHash: routingCatalogHash,
  };
  let selected = incumbent,
    local = request.incumbentLocal;
  const provider = config.providers.find((p) => p.id === "codex" && p.enabled);
  const eligible =
    request.eligibility &&
    provider?.billingMode === "subscription" &&
    provider.transport === "cli" &&
    routing.requiredProvider === "codex" &&
    new Date().toISOString().slice(0, 10) <= catalog.recheckAfter;
  const choices = new Map<Strategy, RoutedExecutionPlan>();
  if (eligible) {
    // Limit the live, operator-configured catalog. Training data can never grant a capability.
    const snapshot = {
      ...request.snapshot,
      models: request.snapshot.models.flatMap((m) => {
        const c = catalog.models.find((x) => x.model === m.model && m.provider === "codex");
        return c
          ? [
              {
                ...m,
                contextWindow: Math.min(c.contextWindow, m.contextWindow),
                maxOutputTokens: Math.min(c.maxOutputTokens, m.maxOutputTokens),
                supportedEfforts: m.supportedEfforts.filter((e) => c.efforts.includes(e)),
                tools: m.tools.filter((t) => c.tools.includes(t)),
              },
            ]
          : [];
      }),
    };
    for (const strategy of strategies) {
      try {
        const draft = strategy === "staged" ? staged : single;
        const e = estimate(strategy, draft, Math.min(single.task.budget.maxAttempts, 2));
        if (!e) throw new Error("No matching measured category and strategy");
        const model = e.model,
          effort = strategy === "balanced" ? "balanced" : "economy";
        if (
          (routing.requiredModel && routing.requiredModel !== model) ||
          (routing.requiredEffort && routing.requiredEffort !== effort)
        )
          throw new Error("Explicit model or effort pin");
        if (
          e.expectedInput > draft.task.budget.maxInputTokens ||
          e.expectedOutput > draft.task.budget.maxOutputTokens
        )
          throw new Error("Predicted total exceeds the remaining task token budget");
        const options = {
          ...routing,
          disableAgents: true,
          disableSkills: true,
          requiredModel: model,
          requiredEffort: effort,
          maxFallbacks: 0,
        } as const;
        const routed = routeExecutionPlan(draft, snapshot, config, options);
        if (strategy === "escalate") {
          if (
            routing.requiredModel ||
            routing.requiredEffort ||
            routing.maxFallbacks === 0 ||
            single.task.budget.maxAttempts < 2
          )
            throw new Error("Recovery route conflicts with the caller's limits");
          const next = routeExecutionPlan(single, snapshot, config, {
            ...options,
            requiredModel: sol,
            requiredEffort: "balanced",
          }).plan.nodes[0]?.route;
          const node = routed.plan.nodes[0];
          if (!node || !next || node.maxAttempts < 2)
            throw new Error("No authorized second attempt");
          routed.fallbacks[node.id] = [next];
        }
        choices.set(strategy, routed);
        decision.estimates.push(e);
      } catch (err) {
        decision.rejected.push({
          strategy,
          reason: err instanceof Error ? err.message : "No feasible route",
        });
      }
    }
  }
  decision.estimates.sort(
    (a, b) =>
      a.tokensPerAccepted - b.tokensPerAccepted ||
      strategies.indexOf(a.strategy) - strategies.indexOf(b.strategy),
  );
  const chosen =
    mode === "trial" && request.trialStrategy
      ? request.trialStrategy
      : decision.estimates[0]?.strategy;
  const route = chosen ? choices.get(chosen) : undefined;
  const row = decision.estimates.find((e) => e.strategy === chosen);
  decision.selected = route && row ? row.strategy : null;
  if (!eligible)
    decision.reason =
      "Outside the measured trusted single-intent SQL subscription workload, cache conditions or catalog validity";
  else if (!route || !row)
    decision.reason = "No measured option met the current pins, quality, tools and budget";
  else {
    const prefix =
      mode === "shadow"
        ? "Shadow keeps the incumbent"
        : mode === "calibrated" && !promoted
          ? "Promotion gates keep the incumbent"
          : "Controlled route selected";
    decision.reason = `${prefix}. ${row.strategy} predicts ${Math.round(row.tokensPerAccepted)} tokens per accepted task from ${row.samples} matched observations, including validation and recovery.`;
    if (mode === "trial" || (mode === "calibrated" && promoted)) {
      selected = route;
      local = decision.selected !== "staged";
      decision.applied = true;
    }
  }
  if (mode === "trial" && !decision.applied)
    throw new Error(`Controlled route unavailable: ${decision.reason}`);
  selected.plan.routingDecision = decision;
  selected.plan.explanation.push(decision.reason);
  return { routed: selected, local };
}
