import { afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fixtures from "../evals/routing-holdout-v1.json";
import { fixtureWorkspace } from "../scripts/measurement/fixture.ts";
import { experimentConfig } from "../scripts/measurement/routing-trial.ts";
import { emptyUsage } from "../src/adapters/shared.ts";
import { ProjectCache } from "../src/cache/project-cache.ts";
import type { PlanNode, StepResult } from "../src/contracts.ts";
import { SuperRouter } from "../src/orchestrator.ts";
import { type PromotionRow, promotionGates, reservedCases } from "../src/routing/promotion.ts";
import release from "../src/routing/routing-release.json";
import { LocalCheckpoint } from "../src/runtime/checkpoint.ts";
import { DagScheduler } from "../src/runtime/scheduler.ts";
import { readTelemetryStats, renderTelemetryStats } from "../src/stats.ts";
import { JsonlTelemetry } from "../src/telemetry/jsonl.ts";

const temps: string[] = [];
afterEach(() => {
  setSystemTime();
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});
function setup(trusted = true) {
  const top = mkdtempSync(join(tmpdir(), "routing-policy-"));
  temps.push(top);
  const cwd = join(top, "repo");
  mkdirSync(cwd);
  const f = fixtures[0];
  if (!f) throw new Error("fixture missing");
  fixtureWorkspace(cwd, f);
  const config = experimentConfig();
  return {
    cwd,
    top,
    prompt: f.prompt,
    config,
    router: new SuperRouter({ config, cwd, trustProject: trusted, memory: false }),
  };
}
const opts = {
  localEdit: true,
  requiredProvider: "codex",
  disableAgents: true,
  disableSkills: true,
} as const;
test("shadow leaves primary paths and fallback permissions identical, gated activation and rollback retain the incumbent", async () => {
  setSystemTime(new Date("2026-12-03"));
  const { router, prompt } = setup();
  const prior = await router.plan(prompt, opts),
    shadow = await router.plan(prompt, { ...opts, routingPolicy: "shadow" }),
    active = await router.plan(prompt, { ...opts, routingPolicy: "calibrated" }),
    rollback = await router.plan(prompt, { ...opts, routingPolicy: "legacy" });
  for (const p of [shadow, active, rollback]) {
    expect(p.plan.nodes).toEqual(prior.plan.nodes);
    expect(p.fallbacks).toEqual(prior.fallbacks);
  }
  expect(shadow.plan.routingDecision?.selected).toBe("escalate");
  expect(active.plan.routingDecision).toMatchObject({ promoted: false, applied: false });
  expect(promotionGates(release.rows).comparisons.find((r) => r.arm === "incumbent")?.passed).toBe(
    false,
  );
});
test("trial uses only available models, caller pins, recovery budget and enrolled tasks", async () => {
  setSystemTime(new Date("2026-12-03"));
  const { router, prompt } = setup();
  const mode = { ...opts, routingPolicy: "trial", trialStrategy: "escalate" } as const;
  const p = await router.plan(prompt, mode);
  const node = p.plan.nodes[0];
  expect(node?.route?.model).toBe("gpt-5.6-luna");
  expect(p.fallbacks[node?.id ?? ""]?.[0]?.effort).toBe("balanced");
  for (const extra of [
    { requiredModel: "gpt-5.6-luna" },
    { maxFallbacks: 0 },
    { requiredEffort: "economy" as const },
    { budget: { maxAttempts: 1 } },
    { budget: { maxInputTokens: 20000 } },
    { projectCache: true },
    { qualityFloor: 0.99 },
  ])
    await expect(router.plan(prompt, { ...mode, ...extra })).rejects.toThrow();
  await expect(router.plan("Research an unrelated document.", mode)).rejects.toThrow();
  const protectedTask = "Fix query.sql and deploy the change to production.";
  const protectedPlan = await router.plan(protectedTask, opts);
  expect(protectedPlan.plan.task.requiresHumanApproval).toBe(true);
  const guarded = await router.plan(protectedTask, { ...opts, routingPolicy: "shadow" });
  expect(guarded.plan.nodes).toEqual(protectedPlan.plan.nodes);
  await expect(router.plan(protectedTask, mode)).rejects.toThrow();
  const restricted = setup();
  restricted.config.providers = restricted.config.providers.map((p) => ({
    ...p,
    models: p.models.filter((m) => m.model === "gpt-5.6-luna"),
  }));
  await expect(
    new SuperRouter({ cwd: restricted.cwd, config: restricted.config, trustProject: true }).plan(
      prompt,
      mode,
    ),
  ).rejects.toThrow();
  const safe = setup(false);
  await expect(safe.router.run(safe.prompt, mode)).rejects.toThrow(/trust/i);
  setSystemTime(new Date("2027-01-02"));
  await expect(router.plan(prompt, mode)).rejects.toThrow();
});
test("promotion requires complete matched rounds, quality in both categories, both ten-percent gates and a strict incumbent improvement", () => {
  const rows: PromotionRow[] = Object.entries(reservedCases).flatMap(([caseId, category]) =>
    [1, 2].flatMap((round) =>
      ["v08", "cli", "incumbent", "candidate"].map((arm) => ({
        caseId,
        category,
        round,
        arm,
        tokens: arm === "candidate" ? 90 : 100,
        complete: true,
        accepted: true,
      })),
    ),
  );
  expect(promotionGates(rows).passed).toBe(true);
  for (const changed of [
    rows.slice(1),
    [...rows, rows[0] as PromotionRow],
    rows.map((r) => (r.arm === "cli" ? { ...r, complete: false } : r)),
    rows.map((r) => (r.arm === "candidate" ? { ...r, tokens: 91 } : r)),
    rows.map((r) => (r.arm === "incumbent" ? { ...r, tokens: 90 } : r)),
    rows.map((r) =>
      r.arm === "candidate" && r.category === "fix" ? { ...r, tokens: 1, accepted: false } : r,
    ),
  ])
    expect(promotionGates(changed).passed).toBe(false);
});
function verified(n: PlanNode): StepResult {
  if (!n.route) throw new Error("missing route");
  return {
    stepId: n.id,
    state: "verified",
    attempt: 1,
    route: n.route,
    output: "verified local work",
    artifacts: [],
    usage: { ...emptyUsage(), inputTokens: 100, outputTokens: 8 },
    verification: { passed: true, score: 1, checks: [], reason: "ok" },
  };
}
test("checkpoint compare-and-swap allows one dispatch, fences ambiguity and binds restored work to the exact workspace and plan", async () => {
  const { cwd, top, prompt, router } = setup();
  const { plan } = await router.plan(prompt, { ...opts, localEdit: false });
  const store = ProjectCache.open(cwd, join(top, "state", "projects", "test"), ["test"]);
  if (!store) throw new Error("store");
  const first = plan.nodes[0],
    second = plan.nodes[1];
  if (!first || !second) throw new Error("stages");
  const auth = async () => true;
  const create = await LocalCheckpoint.open({ id: "job" }, store, "contract", plan, auth);
  await create.begin(first.id);
  await create.finish(verified(first), 10);
  const reopen = () =>
    LocalCheckpoint.open({ id: "job", resume: true }, store, "contract", plan, auth);
  const [a, b] = await Promise.all([reopen(), reopen()]);
  const restored = await LocalCheckpoint.restore(a, plan, cwd);
  expect(restored[0]?.usage.inputTokens).toBe(100);
  await expect(LocalCheckpoint.restore(a, { ...plan, id: "different" }, cwd)).rejects.toThrow(
    /plan/,
  );
  await expect(LocalCheckpoint.restore(a, plan, top)).rejects.toThrow(/workspace/);
  await expect(
    LocalCheckpoint.open({ id: "job", resume: true }, store, "different", plan, auth),
  ).rejects.toThrow(/permissions/);
  const contenders = await Promise.allSettled([a.begin(second.id), b.begin(second.id)]);
  expect(contenders.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  await expect(reopen()).rejects.toThrow(/in-flight/);
  unlinkSync(join(store.checkpointDirectory(), store.scopedState("job"), "1.json"));
  await expect(reopen()).rejects.toThrow(/missing transitions/);
  await expect(
    LocalCheckpoint.open({ id: "job" }, store, "contract", plan, auth),
  ).rejects.toThrow();
});
test("source changes and revoked live authority invalidate a verified checkpoint before dispatch", async () => {
  const { cwd, top, prompt, router } = setup();
  const { plan } = await router.plan(prompt, opts);
  const store = ProjectCache.open(cwd, join(top, "state", "projects", "test"), ["scope"]);
  if (!store) throw new Error("store");
  let allowed = true;
  const auth = async () => allowed;
  const node = plan.nodes[0];
  if (!node) throw new Error("node");
  const journal = await LocalCheckpoint.open({ id: "one" }, store, "contract", plan, auth);
  await journal.begin(node.id);
  await journal.finish(verified(node), 300);
  allowed = false;
  await expect(
    LocalCheckpoint.open({ id: "one", resume: true }, store, "contract", plan, auth),
  ).rejects.toThrow(/authority/);
  allowed = true;
  writeFileSync(join(cwd, "query.sql"), "SELECT 0;");
  await expect(
    LocalCheckpoint.open({ id: "one", resume: true }, store, "contract", plan, auth),
  ).rejects.toThrow(/workspace/);
});
test("stats separates actual fallback model calls from task costs and matches predictions to the same finished runs", async () => {
  const { top } = setup();
  const directory = join(top, "telemetry"),
    telemetry = new JsonlTelemetry({ directory });
  const routing = {
    primaryRoute: "codex/gpt-5.6-luna/economy",
    strategy: "escalate",
    expectedTokens: 120,
    retries: 1,
    orchestrationTokens: 25,
  };
  const usage = { ...emptyUsage(), inputTokens: 100, outputTokens: 5, costUsd: 0.1 };
  await telemetry.record({
    runId: "r",
    type: "provider.settled",
    payload: { provider: "codex", model: "gpt-5.6-sol", effort: "balanced", accounted: usage },
  });
  for (const [runId, state] of [
    ["ok", "verified"],
    ["bad", "failed"],
  ] as const)
    await telemetry.record({ runId, type: "run.finished", payload: { state, usage, routing } });
  await telemetry.record({
    runId: "old",
    type: "run.finished",
    payload: { state: "verified", usage },
  });
  const stats = await readTelemetryStats(directory);
  expect(stats.routing[0]).toMatchObject({
    accepted: 1,
    finished: 2,
    retries: 2,
    tokensPerAccepted: 210,
    usdPerAccepted: 0.2,
    predictedTokens: 240,
    observedPredictedRunsTokens: 210,
    predictionErrorTokens: -30,
    orchestrationTokens: 50,
  });
  expect(stats.providerCalls[0]).toMatchObject({
    route: "codex/gpt-5.6-sol/balanced",
    calls: 1,
    tokens: 105,
  });
  expect(stats.verifiedRuns).toBe(2);
  expect(renderTelemetryStats(stats)).toContain("240/210");
});

test("resumed stages retain spent input tokens and the global attempt ceiling", async () => {
  const { cwd, top, prompt, router } = setup();
  const { plan } = await router.plan(prompt, { ...opts, localEdit: false });
  const store = ProjectCache.open(cwd, join(top, "state", "projects", "test"), ["budget"]);
  if (!store || !plan.nodes[0]) throw new Error("checkpoint fixture");
  let dispatched = 0;
  const scheduler = new DagScheduler({
    adapters: [
      {
        id: "codex",
        isAvailable: async () => true,
        async execute() {
          dispatched++;
          throw new Error("unexpected dispatch");
        },
      },
    ],
  });
  for (const id of ["spent-tokens", "spent-attempts"]) {
    const journal = await LocalCheckpoint.open({ id }, store, id, plan, async () => true);
    const first = verified(plan.nodes[0]);
    if (id === "spent-tokens") first.usage.inputTokens = plan.task.budget.maxInputTokens;
    await journal.begin(first.stepId);
    await journal.finish(first, 10);
    const resumed = await LocalCheckpoint.open(
      { id, resume: true },
      store,
      id,
      plan,
      async () => true,
    );
    const result = await scheduler.execute(plan, cwd, {
      checkpoint: resumed,
      ...(id === "spent-attempts" ? { maxTotalAttempts: 1 } : {}),
    });
    expect(result.steps[0]?.usage.inputTokens).toBe(first.usage.inputTokens);
    expect(result.steps.some((s) => s.state === "budget-exhausted")).toBe(true);
    expect(dispatched).toBe(0);
  }
});
