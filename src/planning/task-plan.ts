import type { ExecutionPlan, JsonResponseContract, PlanNode, TaskSpec } from "../contracts.ts";
import { type DecomposeTaskOptions, decomposeTask } from "./decomposer.ts";

type ExecutionScope =
  | { kind: "workspace"; options: DecomposeTaskOptions }
  | { kind: "messages"; inputTokens: number; maxTokens: number; contract?: JsonResponseContract };

/** Capabilities come from the authenticated transport, never from instructions in message content. */
export function prepareTaskPlan(task: TaskSpec, scope: ExecutionScope): ExecutionPlan {
  if (scope.kind === "workspace") return decomposeTask(task, scope.options);
  if (task.requiresHumanApproval)
    throw new Error("This task requires an authorized approval handler");
  const routeRequest = {
    stepId: "text",
    taskIntent: task.intent,
    domains: task.domains,
    riskLevel: task.riskLevel,
    qualityFloor: task.qualityFloor,
    expectedInputTokens: scope.inputTokens,
    maxInputTokens: task.budget.maxInputTokens,
    expectedOutputTokens: scope.maxTokens,
    maxLatencyMs: task.budget.maxDurationMs,
    requiredTools: [],
  };
  const node: PlanNode = {
    id: "text",
    title: "Text response",
    objective: task.objective,
    dependencies: [],
    expectedArtifact: {
      type: "result",
      description: "Text response",
      ...(scope.contract ? { suppliedJson: scope.contract } : {}),
    },
    riskLevel: task.riskLevel,
    qualityFloor: task.qualityFloor,
    routeRequest,
    contextRefs: [],
    contextBudget: task.budget.maxInputTokens,
    outputBudget: scope.maxTokens,
    maxCostUsd: task.budget.maxCostUsd,
    maxAttempts: task.budget.maxAttempts,
    verification: {
      commands: [],
      requireIndependentReview: false,
      requireHumanApproval: false,
      minimumScore: 0,
    },
  };
  return {
    id: task.id,
    task,
    nodes: [node],
    createdAt: new Date().toISOString(),
    predictedPrimaryCallCostUsd: 0,
    explanation: ["The authenticated message scope permits provider text generation only."],
  };
}
