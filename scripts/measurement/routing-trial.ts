import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { providerProcessEnvironment } from "../../src/adapters/provider-environment.ts";
import * as api from "../../src/index.ts";
import catalog from "../../src/routing/catalog-v1.json";
import { stableHash } from "../../src/utils.ts";
import { type Entry, finalCounts, observingRunner } from "./evidence.ts";
import {
  captureSubmission,
  checkSubmission,
  type Fixture,
  fixtureWorkspace,
  publicFilesIntact,
} from "./fixture.ts";
import { baselineSha, cliVersion } from "./protocol.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
export function experimentConfig() {
  const cfg = structuredClone(api.defaultConfig);
  const codex = api
    .loadConfig(root, join(root, "examples/providers.config.json"))
    .providers.find((p) => p.id === "codex");
  const model = codex?.models[0];
  if (!codex || !model) throw new Error("Missing Codex catalog");
  cfg.providers = [
    {
      ...codex,
      enabled: true,
      models: catalog.models.map((m) => ({
        ...model,
        model: m.model,
        displayName: m.model,
        contextWindow: m.contextWindow,
        maxOutputTokens: m.maxOutputTokens,
        tools: m.tools,
      })),
    },
  ];
  cfg.memory.enabled = false;
  cfg.telemetry.enabled = false;
  cfg.concurrency = 1;
  cfg.budget = {
    ...cfg.budget,
    maxInputTokens: 900000,
    maxOutputTokens: 16000,
    maxDurationMs: 240000,
    maxAttempts: 2,
  };
  return cfg;
}
const [action, caseId, arm, round, out, baseline] = process.argv.slice(2);
if (action === "run") {
  if (!caseId || !arm || !round || !out)
    throw new Error("run CASE ARM ROUND NEW_RECEIPT [FROZEN_CHECKOUT]");
  const file = resolve(out);
  const fixtures: Fixture[] = ["measurement-v1.json", "routing-holdout-v1.json"].flatMap((n) =>
    JSON.parse(readFileSync(join(root, "evals", n), "utf8")),
  );
  const f = fixtures.find((c) => c.id === caseId);
  if (!f) throw new Error("Unknown case");
  if (execFileSync("codex", ["--version"], { encoding: "utf8" }).trim() !== cliVersion)
    throw new Error("CLI version changed");
  let engine = api;
  if (arm === "v08") {
    if (
      !baseline ||
      execFileSync("git", ["rev-parse", "HEAD"], { cwd: baseline, encoding: "utf8" }).trim() !==
        baselineSha ||
      execFileSync("git", ["status", "--porcelain"], { cwd: baseline, encoding: "utf8" }).trim()
    )
      throw new Error("A clean frozen 0.8 checkout is required");
    engine = await import(pathToFileURL(resolve(baseline, "src/index.ts")).href);
  }
  const cwd = mkdtempSync(join(tmpdir(), "routing-case-")),
    events: Entry[] = [],
    interventions: string[] = [];
  const started = Date.now();
  let state = "error",
    result: api.RunResult | undefined,
    error: string | undefined,
    n = 0;
  const record = (e: Entry) => {
    events.push(e);
  };
  const runner = new engine.SpawnProcessRunner(),
    cfg = experimentConfig();
  const rev = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  writeFileSync(file, JSON.stringify({ status: "started", caseId, arm, round, rev }), {
    flag: "wx",
    mode: 0o600,
  });
  try {
    const fixtureRevision = fixtureWorkspace(cwd, f);
    if (checkSubmission(f, captureSubmission(f, cwd))) throw new Error("Fixture already accepted");
    const model = arm === "luna" ? "gpt-5.6-luna" : "gpt-5.6-sol";
    const effort = arm === "balanced" ? "balanced" : "economy";
    try {
      if (arm === "cli") {
        const raw = await observingRunner(runner, ++n, "direct", record).run({
          executable: "codex",
          args: [
            "exec",
            "--json",
            "--ephemeral",
            "--ignore-user-config",
            "--ignore-rules",
            "--model",
            model,
            "--sandbox",
            "workspace-write",
            "-c",
            'model_reasoning_effort="low"',
            "-",
          ],
          input: f.prompt,
          cwd,
          envMode: "replace",
          env: providerProcessEnvironment("codex", "subscription"),
          timeoutMs: 240000,
        });
        state = raw.exitCode === 0 ? "completed" : "failed";
      } else {
        const native = { models: cfg.providers[0]?.models ?? [], meteredBilling: false };
        const adapter = new engine.CodexAdapter(native);
        const router = new engine.SuperRouter({
          cwd,
          config: cfg,
          memory: false,
          trustProject: true,
          adapters: [
            {
              id: "codex",
              isAvailable: () => adapter.isAvailable(),
              async execute(context) {
                if (!publicFilesIntact(f, cwd)) throw new Error("Fixture controls changed");
                const cap = observingRunner(runner, ++n, context.step.id, record);
                const ans = await new engine.CodexAdapter({ ...native, runner: cap }).execute(
                  context,
                );
                if (!publicFilesIntact(f, cwd))
                  throw new engine.ProviderExecutionError("Fixture controls changed", ans.usage);
                if (arm === "drill" && n === 1) {
                  writeFileSync(join(cwd, "query.sql"), `${f.initial}\n`);
                  interventions.push(
                    "Restored initial SQL after first real response to trigger host rejection",
                  );
                }
                return ans;
              },
            },
          ],
          telemetry: {
            async record(e) {
              if (e.type === "provider.started" || e.type === "provider.settled")
                record({
                  type: "router.measurement",
                  step: e.stepId ?? "",
                  event: e.type,
                  payload: e.payload,
                });
            },
          },
        });
        const experimental = [
          "candidate",
          "escalate",
          "drill",
          "shadow",
          "rollback",
          "active",
        ].includes(arm);
        const opts = {
          requiredProvider: "codex",
          disableAgents: true,
          disableSkills: true,
          localEdit: arm !== "v08" && arm !== "staged",
          ...(experimental
            ? {
                routingPolicy:
                  arm === "shadow"
                    ? "shadow"
                    : arm === "rollback"
                      ? "legacy"
                      : arm === "active"
                        ? "calibrated"
                        : "trial",
                ...(["escalate", "drill"].includes(arm) ? { trialStrategy: "escalate" } : {}),
              }
            : { requiredModel: model, requiredEffort: effort, maxFallbacks: 0 }),
        };
        result = await router.run(f.prompt, opts as api.OrchestratorPlanOptions);
        state = result.state;
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    const submission = captureSubmission(f, cwd);
    const accepted = checkSubmission(f, submission);
    const starts = events.filter((e) => e.type === "attempt.started"),
      ends = events.filter((e) => e.type === "attempt.finished");
    const receipts = ends.map((e) => finalCounts(e.events));
    const sum = (key: string) => receipts.reduce((a, v) => a + (v?.[key] ?? 0), 0);
    const input = sum("input_tokens"),
      output = sum("output_tokens");
    const complete =
      n > 0 &&
      starts.length === n &&
      ends.length === n &&
      receipts.every(
        (v) => Number.isSafeInteger(v?.input_tokens) && Number.isSafeInteger(v?.output_tokens),
      ) &&
      (arm === "cli" ||
        (!!result && result.usage.inputTokens === input && result.usage.outputTokens === output));
    const data = {
      schema: 1,
      status: "finished",
      caseId,
      category: f.category,
      arm,
      round: Number(round),
      rev,
      fixtureRevision,
      fixtureHash: stableHash(JSON.stringify(f)),
      catalog: catalog.version,
      cli: cliVersion,
      cache: "project off; native prefix observed",
      state,
      error,
      accepted,
      submission,
      complete,
      input,
      output,
      n,
      prefixReads: sum("cached_input_tokens"),
      elapsedMs: Date.now() - started,
      interventions,
      events,
      planNodes: result?.plan.nodes.map((v) => ({
        id: v.id,
        model: v.route?.model,
        effort: v.route?.effort,
      })),
      decision: (result?.plan as (api.ExecutionPlan & { routingDecision?: unknown }) | undefined)
        ?.routingDecision,
      usage: result?.usage,
      hostVerificationMs: result?.steps.reduce(
        (a, s) => a + (s.verification?.checks.reduce((b, c) => b + c.durationMs, 0) ?? 0),
        0,
      ),
      externalAccepted: accepted,
      internalAccepted: result?.acceptance?.passed,
    };
    writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    console.log(caseId, arm, round, state, accepted, complete, input + output);
    if (!complete) process.exitCode = 2;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
