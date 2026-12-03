import type { ExecutionPlan, StepResult } from "../contracts.ts";

export function runRoutingMetrics(plan: ExecutionPlan, steps: readonly StepResult[]) {
  const routes = new Set(
    plan.nodes.flatMap((n) =>
      n.route ? [[n.route.provider, n.route.model, n.route.effort].join("/")] : [],
    ),
  );
  const decision = plan.routingDecision;
  const prediction = decision?.applied
    ? decision.estimates.find((e) => e.strategy === decision.selected)
    : undefined;
  return {
    primaryRoute: routes.size === 1 ? [...routes][0] : "mixed",
    strategy: decision?.applied ? decision.selected : "legacy",
    retries: steps.reduce((s, n) => s + Math.max(0, n.attempt - 1), 0),
    orchestrationTokens: steps
      .filter((n) => /-(inspect|plan|verify)$/u.test(n.stepId))
      .reduce((s, n) => s + n.usage.inputTokens + n.usage.outputTokens, 0),
    ...(prediction ? { expectedTokens: prediction.expectedTokens } : {}),
  };
}
