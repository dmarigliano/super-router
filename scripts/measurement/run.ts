import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { providerProcessEnvironment } from "../../src/adapters/provider-environment.ts";
import * as candidate from "../../src/index.ts";
import { stableHash } from "../../src/utils.ts";
import { type Entry, observingRunner, type Trial } from "./evidence.ts";
import {
  accepted,
  captureSubmission,
  checkSubmission,
  type Fixture,
  fixtureWorkspace,
  oraclePath,
  publicFilesIntact,
} from "./fixture.ts";
import { comparePilot } from "./pilot.ts";
import { baselineSha, cliVersion, scheduleTrials } from "./protocol.ts";
import { measurementReport, verifyAcceptance } from "./report.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const casesPath = join(root, "evals", "measurement-v1.json");

const command = process.argv[2];
const { values } = parseArgs({
  args: process.argv.slice(3),
  options: {
    baseline: { type: "string" },
    out: { type: "string" },
    split: { type: "string", default: "calibration" },
    repetitions: { type: "string", default: "1" },
    codex: { type: "string", default: "codex" },
    "local-edit": { type: "boolean", default: false },
    "candidate-only": { type: "boolean", default: false },
    "cli-version": { type: "string", default: cliVersion },
  },
});
type Engine = typeof candidate;
type Recorder = (event: Entry) => void;

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}
function revision(cwd: string) {
  if (realpathSync(git(cwd, "rev-parse", "--show-toplevel")) !== realpathSync(cwd))
    throw new Error("Expected a router checkout root");
  if (git(cwd, "status", "--porcelain", "--untracked-files=all"))
    throw new Error("Commit the evaluated source and use a clean checkout to pin the manifest");
  return git(cwd, "rev-parse", "HEAD");
}
function configuration(engine: Engine) {
  const example = engine.loadConfig(root, join(root, "examples", "providers.config.json"));
  const provider = example.providers.find((p) => p.id === "codex");
  if (!provider?.models.length || provider.billingMode !== "subscription")
    throw new Error("Codex subscription catalog required");
  return {
    ...structuredClone(engine.defaultConfig),
    providers: [{ ...provider, enabled: true }],
    memory: { ...engine.defaultConfig.memory, enabled: false },
    concurrency: 1,
    budget: {
      ...engine.defaultConfig.budget,
      maxInputTokens: 900000,
      maxOutputTokens: 16000,
      maxDurationMs: 240000,
      maxAttempts: 2,
    },
  };
}
async function runTrial(
  trial: Trial,
  fixture: Fixture,
  cwd: string,
  engine: Engine,
  executable: string,
  record: Recorder,
  signal: AbortSignal,
) {
  const config = configuration(engine);
  const provider = config.providers[0];
  if (!provider) throw new Error("Missing Codex provider");
  const model = provider.defaultModel;
  const runner = new engine.SpawnProcessRunner();
  const pending: Promise<void>[] = [];
  let n = 0;
  let state: string;
  let accountedInput: number | null = null,
    accountedOutput: number | null = null;
  try {
    if (trial.arm === "direct") {
      const observation = observingRunner(runner, ++n, "direct", record);
      const result = await observation.run({
        executable,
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
        input: fixture.prompt,
        cwd,
        envMode: "replace",
        env: providerProcessEnvironment("codex", "subscription"),
        timeoutMs: config.budget.maxDurationMs,
        signal,
      });
      state = result.exitCode === 0 ? "completed" : "failed";
    } else {
      const options = { executable, meteredBilling: false, models: provider.models };
      const adapter = new engine.CodexAdapter(options);
      const router = new engine.SuperRouter({
        cwd,
        config,
        memory: false,
        trustProject: true,
        adapters: [
          {
            id: adapter.id,
            isAvailable: () => adapter.isAvailable(),
            execute(context) {
              if (!publicFilesIntact(fixture, cwd))
                throw new Error("Fixture control files changed");
              const capture = observingRunner(runner, ++n, context.step.id, record);
              const execution = new engine.CodexAdapter({ ...options, runner: capture })
                .execute(context)
                .then((result) => {
                  if (!publicFilesIntact(fixture, cwd))
                    throw new engine.ProviderExecutionError(
                      "Fixture control files changed",
                      result.usage,
                    );
                  return result;
                });
              pending.push(
                execution.then(
                  () => {},
                  () => {},
                ),
              );
              return execution;
            },
          },
        ],
        telemetry: {
          async record(event) {
            if (event.type === "provider.started" || event.type === "provider.settled")
              record({
                type: "router.measurement",
                event: event.type,
                step: event.stepId ?? "",
                payload: event.payload,
              });
          },
        },
      });
      const result = await router.run(fixture.prompt, {
        requiredProvider: "codex",
        requiredModel: model,
        requiredEffort: "economy",
        ...(trial.arm === "candidate" && values["local-edit"] ? { localEdit: true } : {}),
        disableAgents: true,
        disableSkills: true,
        signal,
      });
      state = result.state;
      accountedInput = result.usage.inputTokens;
      accountedOutput = result.usage.outputTokens;
    }
  } catch (error) {
    state = signal.aborted ? "interrupted" : "execution-error";
    console.error(
      `Trial ${trial.id} ended: ${error instanceof Error ? error.name : "unknown-error"}`,
    );
  }
  // On abort the router may return before the child process has closed its output pipes.
  await Promise.all(pending);
  const submission = captureSubmission(fixture, cwd);
  record({
    type: "trial.finished",
    engineState: state,
    accepted: checkSubmission(fixture, submission),
    submission,
    accountedInputTokens: accountedInput,
    accountedOutputTokens: accountedOutput,
  });
}

async function main() {
  if (!values.out || !["report", "verify", "compare", "run"].includes(command ?? ""))
    throw new Error(
      "Usage: bun run measure run --baseline <clean-v0.8-checkout> --out <new-dir> [--split calibration|holdout] [--repetitions N]; or measure report|verify|compare --out <dir>",
    );
  const out = resolve(values.out);
  if (command === "report") {
    console.log(JSON.stringify(measurementReport(out), null, 2));
    return;
  }
  if (command === "compare") {
    const comparison = comparePilot(out, casesPath);
    console.log(JSON.stringify(comparison, null, 2));
    if (comparison.status !== "passed") process.exitCode = 2;
    return;
  }
  if (command === "verify") {
    console.log(JSON.stringify(verifyAcceptance(out, casesPath), null, 2));
    return;
  }
  if (!values.baseline) throw new Error("Supply a separate frozen checkout via --baseline");
  const baseline = resolve(values.baseline);
  if (revision(baseline) !== baselineSha || realpathSync(baseline) === realpathSync(root))
    throw new Error("A separate clean v0.8.0 checkout is required");
  const candidateSha = revision(root);
  const frozen = (await import(pathToFileURL(join(baseline, "src", "index.ts")).href)) as Engine;
  const dataset = JSON.parse(readFileSync(casesPath, "utf8")) as Fixture[];
  const cases = dataset.filter((c) => c.split === values.split);
  const repetitions = Number(values.repetitions);
  if (!cases.length || !Number.isSafeInteger(repetitions) || repetitions < 1 || repetitions > 100)
    throw new Error("Unknown split or invalid repetition count (1-100)");
  const executable = Bun.which(values.codex ?? "codex");
  if (!executable) throw new Error("Codex CLI unavailable");
  const version = execFileSync(executable, ["--version"], { encoding: "utf8" }).trim();
  if (version !== values["cli-version"])
    throw new Error(`This protocol requires ${values["cli-version"]}; found ${version}`);
  const config = configuration(candidate);
  const availability = await new candidate.CodexAdapter({
    executable,
    meteredBilling: false,
  }).checkAvailability();
  if (!availability.available)
    throw new Error("Codex subscription login is required for a live run");
  if (values["candidate-only"] && values.split !== "calibration")
    throw new Error("Candidate-only runs are restricted to calibration");
  const trials = scheduleTrials(cases, repetitions).filter(
    (t) => !values["candidate-only"] || t.arm === "candidate",
  );
  const sqlite = execFileSync(
    "python3",
    ["-I", "-S", "-c", "import sqlite3,sys; print(sys.version.split()[0], sqlite3.sqlite_version)"],
    { encoding: "utf8" },
  ).trim();
  mkdirSync(out, { mode: 0o700 });
  const save = (name: string, data: unknown) =>
    writeFileSync(join(out, name), `${JSON.stringify(data, null, 2)}\n`, {
      mode: 0o600,
      flag: "wx",
    });
  save("manifest.json", {
    schemaVersion: 1,
    purpose: values["local-edit"] ? "local-edit-comparison" : "measurement-instrumentation",
    candidateLocalEdit: values["local-edit"],
    startedAt: new Date().toISOString(),
    baselineSha,
    candidateSha,
    version,
    bun: Bun.version,
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    pythonAndSQLite: sqlite,
    datasetSha256: stableHash(readFileSync(casesPath, "utf8")),
    oracleSha256: stableHash(readFileSync(oraclePath, "utf8")),
    catalogSha256: stableHash(JSON.stringify(config.providers)),
    pricingSource: "versioned subscription catalog, marginal USD only",
    providers: config.providers,
    budget: config.budget,
    effort: "economy",
    directEffort: "low",
    memory: false,
    agents: false,
    skills: false,
    cache: "fresh ephemeral session per call; provider cache managed externally",
    split: values.split,
    repetitions,
    trials,
  });
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  try {
    for (const trial of trials) {
      if (controller.signal.aborted) break;
      const c = cases.find((entry) => entry.id === trial.caseId);
      if (!c) throw new Error("Missing fixture");
      const cwd = realpathSync(mkdtempSync(join(tmpdir(), "super-router-measure-")));
      const record: Recorder = (event) =>
        appendFileSync(
          join(out, `${trial.id}.jsonl`),
          `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`,
          { mode: 0o600 },
        );
      try {
        const fixtureRevision = fixtureWorkspace(cwd, c);
        if (accepted(c, cwd)) throw new Error(`Fixture already passes before execution: ${c.id}`);
        record({ type: "trial.started", fixtureRevision });
        console.error(`Measuring ${trial.id}`);
        await runTrial(
          trial,
          c,
          cwd,
          trial.arm === "v0.8" ? frozen : candidate,
          executable,
          record,
          controller.signal,
        );
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }
  } finally {
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGTERM", abort);
    save("report.json", measurementReport(out));
  }
  if (controller.signal.aborted) process.exitCode = 130;
  else if (
    measurementReport(out).totals.some((t) => t.scheduled > 0 && (!t.complete || !t.attempts))
  )
    process.exitCode = 2;
}
if (import.meta.main) await main();
