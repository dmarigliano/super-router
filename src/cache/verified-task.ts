import { randomUUID } from "node:crypto";
import { emptyUsage } from "../adapters/shared.ts";
import type {
  ExecutionPlan,
  ProviderAdapter,
  RouterConfig,
  RunResult,
  StepResult,
} from "../contracts.ts";
import { namedLocalSource } from "../local-edit-context.ts";
import type { PreparedPlan } from "../orchestrator.ts";
import { inspectProject } from "../project-context.ts";
import { type CapabilityRegistry, routeCapabilityValidationMessage } from "../routing/index.ts";
import {
  evaluateTaskAcceptance,
  runWithinBudget,
  type SafeVerificationRunner,
} from "../runtime/index.ts";
import type { OperationalPolicy } from "../security/index.ts";
import { redactText, sanitizeTerminalText } from "../security/redaction.ts";
import { resolveStatePaths } from "../state-paths.ts";
import { cacheHash, ProjectCache } from "./project-cache.ts";

interface StoredResult {
  runId: string;
  output: string;
  artifacts: string[];
  witnessedChange: boolean;
}

export function contractKey(prepared: PreparedPlan, prompt: string, memory: unknown): string {
  const { id: _id, ...task } = prepared.plan.task;
  return cacheHash([
    prompt,
    task,
    prepared.plan.nodes,
    prepared.fallbacks,
    prepared.localEdit ?? false,
    memory,
  ]);
}

export class VerifiedTaskCache {
  readonly #policy: OperationalPolicy;
  readonly #registry: CapabilityRegistry;
  readonly #verifier: SafeVerificationRunner;
  readonly #config: RouterConfig;
  readonly #adapters: readonly ProviderAdapter[];

  constructor(
    config: RouterConfig,
    adapters: readonly ProviderAdapter[],
    policy: OperationalPolicy,
    registry: CapabilityRegistry,
    verifier: SafeVerificationRunner,
  ) {
    this.#config = config;
    this.#adapters = adapters;
    this.#policy = policy;
    this.#registry = registry;
    this.#verifier = verifier;
  }

  async open(
    prepared: PreparedPlan,
    role: string | undefined,
    deadline: number,
    signal?: AbortSignal,
  ) {
    const { plan, project } = prepared;
    const node = plan.nodes[0];
    if (
      !node?.route ||
      plan.nodes.length !== 1 ||
      this.#config.dryRun ||
      !this.#config.memory.enabled ||
      !project.commit ||
      plan.task.requiresHumanApproval ||
      /(?:https?:\/\/|(?:^|[\s("'])(?:\/|~\/|\.\.\/)|\b(?:today|latest|now online|weather|current time|hoje|agora|cotação|online|internet)\b)/iu.test(
        plan.task.objective,
      ) ||
      !["low", "medium"].includes(plan.task.riskLevel) ||
      node.verification.requireHumanApproval ||
      node.verification.requireIndependentReview ||
      node.verification.reviewVerdictRequired ||
      node.route.agent ||
      node.route.skills.length ||
      !node.route.tools.includes("Read") ||
      node.route.tools.some((tool) => !["Read", "Glob", "Grep", "Edit", "Write"].includes(tool)) ||
      !project.verificationCommands.length
    )
      return;
    // Opt-in applies to replaying a desired local state. Open-ended research lacks a bounded source.
    const readOnly =
      plan.task.intent === "research" &&
      node.expectedArtifact.type === "analysis" &&
      node.route.tools.every((tool) => ["Read", "Glob", "Grep"].includes(tool)) &&
      Boolean(namedLocalSource(plan.task.objective));
    if (!prepared.localEdit && !readOnly) return;
    const action = this.#policy.inspectNode(node);
    if (
      !["read", "local-write"].includes(action.kind) ||
      !(await this.#policy.authorize(action)).allowed
    )
      return;
    const adapter = this.#adapters.find((a) => a.id === node.route?.provider);
    if (!adapter?.cacheIdentity) return;
    const identity = () =>
      runWithinBudget(
        async () => {
          const route = node.route;
          if (!route || !(await adapter.isAvailable())) return;
          const generation = await this.#registry.refreshRoute(route);
          if (routeCapabilityValidationMessage(generation.snapshot, node, route) !== true) return;
          return await adapter.cacheIdentity?.();
        },
        deadline - Date.now(),
        signal,
        "project cache authority",
      );
    try {
      const authority = await identity();
      if (!authority) return;
      const store = ProjectCache.open(
        project.cwd,
        resolveStatePaths(project.cwd, project.projectId).root,
        [
          project.projectId,
          project.branch,
          project.commit,
          role ?? null,
          authority,
          this.#config,
          [node.route.provider, node.route.model, node.route.effort, node.route.tools],
        ],
      );
      const before = store?.snapshot();
      if (!store || !before) return;
      const current = async () => {
        try {
          const p = inspectProject(project.cwd);
          return (
            p.projectId === project.projectId &&
            p.branch === project.branch &&
            p.commit === project.commit &&
            cacheHash(p.verificationCommands) === cacheHash(project.verificationCommands) &&
            (await identity()) === authority
          );
        } catch {
          return false;
        }
      };
      return { store, before, current };
    } catch {
      return;
    }
  }

  async verify(
    prepared: PreparedPlan,
    record: StoredResult,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<RunResult | undefined> {
    const { plan, project } = prepared;
    const node = plan.nodes[0];
    if (!node?.route || signal?.aborted || Date.now() >= deadline || !validRecord(record)) return;
    const startedAt = new Date().toISOString();
    const runId = randomUUID();
    const step: StepResult = {
      stepId: node.id,
      state: "verified",
      route: node.route,
      attempt: 0,
      output: record.output,
      artifacts: record.artifacts,
      usage: emptyUsage(),
    };
    const verification = await this.#verifier.verify({
      cwd: project.cwd,
      runId,
      node: {
        ...node,
        verification: {
          ...node.verification,
          commands: [...new Set([...node.verification.commands, ...project.verificationCommands])],
        },
      },
      step,
      timeoutMs: deadline - Date.now(),
      ...(signal ? { signal } : {}),
    });
    if (!verification.passed || signal?.aborted || Date.now() >= deadline) return;
    if (record.witnessedChange)
      verification.checks.push({
        name: "workspace-change",
        passed: true,
        durationMs: 0,
        details:
          "The original verified edit changed the workspace. Its complete post-edit state was matched on reuse.",
      });
    step.verification = verification;
    const steps = [step];
    const acceptance = evaluateTaskAcceptance(plan, steps);
    if (!acceptance.passed) return;
    return {
      runId,
      plan,
      state: "verified",
      steps,
      usage: emptyUsage(),
      acceptance,
      startedAt,
      finishedAt: new Date().toISOString(),
      summary:
        "Reused the verified local result after checking the workspace and running its acceptance commands.",
    };
  }
}

function validRecord(record: StoredResult): boolean {
  return (
    !!record &&
    typeof record.runId === "string" &&
    typeof record.output === "string" &&
    typeof record.witnessedChange === "boolean" &&
    Array.isArray(record.artifacts) &&
    record.artifacts.every((s) => typeof s === "string")
  );
}

export function freshRecord(
  result: RunResult,
  plan: ExecutionPlan,
  persistPrompt: boolean,
  originalPrompt: string,
): StoredResult | undefined {
  const step = result.steps[0],
    node = plan.nodes[0];
  if (
    !step ||
    !node ||
    result.steps.length !== 1 ||
    result.state !== "verified" ||
    result.simulated ||
    !result.acceptance?.passed ||
    step.state !== "verified" ||
    !step.verification?.passed ||
    cacheHash(step.route) !== cacheHash(node.route)
  )
    return;
  if (node.expectedArtifact.type === "analysis" && !step.usedOnlyPrompt) return;
  const values = [step.output, ...step.artifacts];
  if (
    values.some(
      (s) =>
        s !== sanitizeTerminalText(s) ||
        s !== redactText(s) ||
        (!persistPrompt &&
          [originalPrompt, plan.task.objective, node.objective].some(
            (text) => text && s.includes(text),
          )),
    )
  )
    return;
  const witnessedChange = step.verification.checks.some(
    (c) => c.name === "workspace-change" && c.passed,
  );
  if (node.expectedArtifact.type === "patch" && !witnessedChange) return;
  return { runId: result.runId, output: step.output, artifacts: step.artifacts, witnessedChange };
}

export type CachedOutcome = StoredResult;
