import type { ProviderAdapter, RouterConfig } from "../contracts.ts";
import type { PreparedPlan } from "../orchestrator.ts";
import { inspectProject } from "../project-context.ts";
import { type CapabilityRegistry, routeCapabilityValidationMessage } from "../routing/index.ts";
import { type CheckpointRequest, LocalCheckpoint } from "../runtime/checkpoint.ts";
import { runWithinBudget } from "../runtime/scheduler.ts";
import type { OperationalPolicy } from "../security/index.ts";
import { resolveStatePaths } from "../state-paths.ts";
import { cacheHash, ProjectCache } from "./project-cache.ts";
import { contractKey } from "./verified-task.ts";

export async function openTaskCheckpoint(
  request: CheckpointRequest,
  prepared: PreparedPlan,
  prompt: string,
  memory: unknown,
  scope: string | undefined,
  config: RouterConfig,
  adapters: readonly ProviderAdapter[],
  policy: OperationalPolicy,
  registry: CapabilityRegistry,
  deadline: number,
  signal?: AbortSignal,
) {
  const { plan, project } = prepared;
  if (
    config.dryRun ||
    !project.commit ||
    plan.task.requiresHumanApproval ||
    plan.nodes.some(
      (n) =>
        !n.route ||
        n.verification.requireHumanApproval ||
        n.verification.requireIndependentReview ||
        n.verification.reviewVerdictRequired ||
        !["read", "local-write"].includes(policy.inspectNode(n).kind),
    )
  )
    throw new Error(
      "Checkpoint requires identifiable routes and independently resumable local steps",
    );
  const routes = plan.nodes.flatMap((node) =>
    [node.route, ...(prepared.fallbacks[node.id] ?? [])].flatMap((route) =>
      route ? [{ node, route }] : [],
    ),
  );
  const identity = () =>
    runWithinBudget(
      async () => {
        const live = inspectProject(project.cwd);
        if (
          live.projectId !== project.projectId ||
          live.commit !== project.commit ||
          live.branch !== project.branch
        )
          return;
        const ids = new Map<string, string>();
        for (const { node, route } of routes) {
          if (
            route.agent ||
            route.skills.length ||
            !(await policy.authorize(policy.inspectNode(node))).allowed
          )
            return;
          const generation = await registry.refreshRoute(route);
          if (routeCapabilityValidationMessage(generation.snapshot, node, route) !== true) return;
          if (ids.has(route.provider)) continue;
          const adapter = adapters.find((a) => a.id === route.provider);
          if (!adapter?.cacheIdentity || !(await adapter.isAvailable())) return;
          const id = await adapter.cacheIdentity();
          if (!id) return;
          ids.set(route.provider, id);
        }
        return cacheHash([...ids]);
      },
      deadline - Date.now(),
      signal,
      "checkpoint authority",
    );
  const authority = await identity();
  if (!authority) throw new Error("Checkpoint provider or permissions cannot be verified");
  const store = ProjectCache.open(
    project.cwd,
    resolveStatePaths(project.cwd, project.projectId).root,
    ["checkpoints-v1", scope ?? "local"],
  );
  if (!store) throw new Error("Checkpoint requires private state outside the worktree");
  const contract = cacheHash([
    1,
    project.cwd,
    project.commit,
    project.branch,
    config,
    scope,
    authority,
    plan.routingDecision?.mode,
    contractKey(prepared, prompt, memory),
  ]);
  return LocalCheckpoint.open(
    request,
    store,
    contract,
    plan,
    async () => (await identity()) === authority,
  );
}
