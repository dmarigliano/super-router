import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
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
import { estimateTokens, stableHash } from "../../src/utils.ts";
import { type Entry, observingRunner, type Trial } from "./evidence.ts";
import { arms, measurementReport } from "./report.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const baselineSha = "454d4ebc49ba97abaee9a1d359de6fbde2eb32ab";
const casesPath = join(root, "evals", "measurement-v1.json");
const oraclePath = join(root, "scripts", "measurement", "oracle.py");
const command = process.argv[2];
const { values } = parseArgs({
  args: process.argv.slice(3),
  options: {
    baseline: { type: "string" },
    out: { type: "string" },
    split: { type: "string", default: "calibration" },
    repetitions: { type: "string", default: "1" },
    codex: { type: "string", default: "codex" },
  },
});
interface Fixture {
  id: string;
  category: string;
  split: string;
  prompt: string;
  schema: string;
  initial: string;
  columns: string[];
  checks: unknown[];
}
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
function fixtureWorkspace(cwd: string, fixture: Fixture) {
  writeFileSync(join(cwd, "schema.sql"), `${fixture.schema}\n`);
  writeFileSync(join(cwd, "query.sql"), `${fixture.initial}\n`);
  // Both arms get identical initial trees AND commits, independent of the user's Git config.
  const env = {
    PATH: process.env.PATH,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_AUTHOR_NAME: "Benchmark",
    GIT_COMMITTER_NAME: "Benchmark",
    GIT_AUTHOR_EMAIL: "bench@example.invalid",
    GIT_COMMITTER_EMAIL: "bench@example.invalid",
    GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
  };
  for (const args of [
    ["init", "--quiet", "-b", "main"],
    ["add", "--", "schema.sql", "query.sql"],
    ["commit", "--quiet", "-m", `Fixture ${fixture.id}`],
  ]) {
    execFileSync("git", args, { cwd, env, stdio: "pipe" });
  }
  return git(cwd, "rev-parse", "HEAD");
}
function accepted(fixture: Fixture, cwd: string) {
  let fd: number;
  try {
    fd = openSync(
      join(cwd, "query.sql"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if (["ENOENT", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
  let query: string;
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 16384) return false;
    query = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  const run = spawnSync("python3", ["-I", "-S", oraclePath], {
    cwd: dirname(oraclePath),
    input: JSON.stringify({ case: fixture, query }),
    encoding: "utf8",
    timeout: 5000,
    env: { PATH: process.env.PATH },
    maxBuffer: 65536,
  });
  if (run.error || run.signal || run.stderr || ![0, 1].includes(run.status ?? -1))
    throw new Error("External oracle failed to run");
  return run.status === 0;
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
              const capture = observingRunner(runner, ++n, context.step.id, record);
              return new engine.CodexAdapter({ ...options, runner: capture }).execute(context);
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
  record({
    type: "trial.finished",
    engineState: state,
    accepted: accepted(fixture, cwd),
    accountedInputTokens: accountedInput,
    accountedOutputTokens: accountedOutput,
  });
}

async function main() {
  if (!values.out || !["report", "run"].includes(command ?? ""))
    throw new Error(
      "Usage: bun run measure run --baseline <clean-v0.8-checkout> --out <new-dir> [--split calibration|holdout] [--repetitions N]; or measure report --out <dir>",
    );
  const out = resolve(values.out);
  if (command === "report") {
    console.log(JSON.stringify(measurementReport(out), null, 2));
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
  const config = configuration(candidate);
  const availability = await new candidate.CodexAdapter({
    executable,
    meteredBilling: false,
  }).checkAvailability();
  if (!availability.available)
    throw new Error("Codex subscription login is required for a live run");
  const trials: Trial[] = [];
  for (let round = 0; round < repetitions; round++)
    for (const [index, c] of cases.entries()) {
      const rotation = (round + index) % arms.length;
      for (const arm of [...arms.slice(rotation), ...arms.slice(0, rotation)]) {
        trials.push({
          id: [c.id, round + 1, arm].join("."),
          caseId: c.id,
          category: c.category,
          arm,
          objectiveTokens: estimateTokens(c.prompt),
        });
      }
    }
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
    purpose: "measurement-instrumentation",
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
  else if (measurementReport(out).totals.some((t) => !t.complete || !t.attempts))
    process.exitCode = 2;
}
if (import.meta.main) await main();
