import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  futimesSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { emptyUsage } from "../src/adapters/shared.ts";
import { cacheHash, ProjectCache } from "../src/cache/project-cache.ts";
import { parseCliOptions } from "../src/cli-options.ts";
import { loadConfig } from "../src/config.ts";
import type { ExecutionContext, ProviderAdapter } from "../src/contracts.ts";
import { LocalMemoryStore } from "../src/memory/index.ts";
import { SuperRouter } from "../src/orchestrator.ts";
import { inspectProject } from "../src/project-context.ts";
import { resolveStatePaths } from "../src/state-paths.ts";
import type { TelemetryEvent } from "../src/telemetry/index.ts";

const scratch: string[] = [];
const oldState = process.env.SUPER_ROUTER_STATE_DIR;
afterEach(() => {
  for (const path of scratch.splice(0)) rmSync(path, { force: true, recursive: true });
  if (oldState === undefined) delete process.env.SUPER_ROUTER_STATE_DIR;
  else process.env.SUPER_ROUTER_STATE_DIR = oldState;
});
const question = "Research value.ts in this workspace. Report the current literal.";
function setup() {
  const top = mkdtempSync(join(tmpdir(), "router-exact-"));
  scratch.push(top);
  const cwd = join(top, "project"),
    file = join(cwd, "value.ts");
  mkdirSync(cwd);
  process.env.SUPER_ROUTER_STATE_DIR = join(top, "state");
  writeFileSync(file, "const value = 'first';\n", { mode: 0o644 });
  writeFileSync(join(cwd, "bun.lock"), "");
  writeFileSync(
    join(cwd, "package.json"),
    JSON.stringify({ name: "test", scripts: { test: "node check.cjs" } }),
  );
  const gate = join(top, "allow"),
    counter = join(top, "checks");
  writeFileSync(gate, "yes");
  writeFileSync(
    join(cwd, "check.cjs"),
    `const f=require('node:fs');f.appendFileSync(${JSON.stringify(counter)},'1');process.exit(f.existsSync(${JSON.stringify(gate)}) ? 0 : 1);\n`,
  );
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=t@example.invalid", "commit", "-qm", "fixture");
  const repo = fileURLToPath(new URL("../", import.meta.url));
  const config = loadConfig(repo, join(repo, "examples/providers.config.json"));
  config.providers = config.providers.filter((p) => p.id === "codex");
  const provider = config.providers[0];
  if (!provider) throw new Error("missing catalog");
  provider.enabled = true;
  config.dryRun = false;
  config.budget = {
    ...config.budget,
    maxInputTokens: 900000,
    maxOutputTokens: 16000,
    maxAttempts: 1,
    maxDurationMs: 30000,
  };
  let calls = 0,
    available = true,
    principal = "user-A",
    promptOnly = true;
  const prompts: string[] = [];
  const adapter: ProviderAdapter = {
    id: "codex",
    isAvailable: async () => available,
    cacheIdentity: async () => principal,
    async execute(context: ExecutionContext) {
      calls++;
      prompts.push(context.prompt);
      if (context.task.intent === "fix") writeFileSync(file, "const value = 'fixed';\n");
      return {
        output: `Current value: ${readFileSync(file, "utf8").trim()}`,
        artifacts: [],
        ...(promptOnly ? { usedOnlyPrompt: true as const } : {}),
        usage: { ...emptyUsage(), inputTokens: 101, outputTokens: 7 },
      };
    },
  };
  const events: TelemetryEvent[] = [];
  const router = (dir = cwd, trustProject = true) =>
    new SuperRouter({
      cwd: dir,
      config,
      adapters: [adapter],
      trustProject,
      telemetry: {
        async record(e) {
          events.push(e);
        },
      },
    });
  const opts = {
    projectCache: true,
    requiredProvider: "codex",
    requiredModel: provider.defaultModel,
    requiredEffort: "economy" as const,
    disableAgents: true,
    disableSkills: true,
  };
  const state = resolveStatePaths(cwd, inspectProject(cwd).projectId).root;
  return {
    top,
    cwd,
    file,
    state,
    gate,
    counter,
    git,
    router,
    opts,
    prompts,
    events,
    config,
    calls: () => calls,
    setAvailable: (v: boolean) => {
      available = v;
    },
    setPrincipal: (v: string) => {
      principal = v;
    },
    setPromptOnly: (v: boolean) => {
      promptOnly = v;
    },
  };
}

test("a verified edit reuses the post-edit worktree across instances and rechecks acceptance without a provider event", async () => {
  const f = setup(),
    opts = { ...f.opts, localEdit: true };
  const prompt = "Fix value.ts so the value is fixed.";
  const cold = await f.router().run(prompt, opts);
  expect(cold.state).toBe("verified");
  expect(f.calls()).toBe(1);
  const before = readFileSync(f.counter).length;
  const hit = await f.router().run(prompt, opts);
  expect(hit.cache).toMatchObject({ result: "hit", sourceRunId: cold.runId });
  expect(hit.runId).not.toBe(cold.runId);
  expect(hit.acceptance?.passed).toBe(true);
  expect(
    hit.steps[0]?.verification?.checks.some((c) => c.name === "workspace-change" && c.passed),
  ).toBe(true);
  expect(
    hit.usage.inputTokens +
      hit.usage.outputTokens +
      hit.usage.cachedInputTokens +
      hit.usage.costUsd,
  ).toBe(0);
  expect(f.events.filter((e) => e.runId === hit.runId).map((e) => e.type)).toEqual([
    "run.started",
    "run.finished",
  ]);
  expect(readFileSync(f.counter).length).toBe(before + 1);
  expect(f.calls()).toBe(1);
  writeFileSync(f.file, "const value = 'wrong';\n");
  expect((await f.router().run(prompt, opts)).cache?.result).toBe("miss");
  expect(f.calls()).toBe(2);
}, 30000);

test("dirty content, file modes, roles, provider identity, acceptance and independent projects partition reuse", async () => {
  const f = setup(),
    router = f.router(),
    run = () => router.run(question, f.opts);
  const cold = await run();
  expect(cold.cache?.result).toBe("miss");
  expect((await run()).cache?.result).toBe("hit");
  const inputFd = openSync(f.file, constants.O_RDWR | constants.O_NOFOLLOW);
  try {
    const original = fstatSync(inputFd);
    ftruncateSync(inputFd, 0);
    writeFileSync(inputFd, "const value = 'other';\n");
    futimesSync(inputFd, original.atime, original.mtime);
  } finally {
    closeSync(inputFd);
  }
  const dirty = await run();
  expect(dirty.cache?.result).toBe("miss");
  expect(dirty.steps[0]?.output).toContain("other");
  chmodSync(f.file, 0o600);
  expect((await run()).cache?.result).toBe("miss");
  expect((await router.run(question, { ...f.opts, cacheScope: "audit" })).cache?.result).toBe(
    "miss",
  );
  expect((await router.run(question, { ...f.opts, cacheScope: "audit" })).cache?.result).toBe(
    "hit",
  );
  f.setPrincipal("user-B");
  expect((await run()).cache?.result).toBe("miss");
  expect((await router.run(question, { ...f.opts, qualityFloor: 0.84 })).cache?.result).toBe(
    "miss",
  );
  writeFileSync(
    join(f.cwd, "package.json"),
    JSON.stringify({ scripts: { check: "node check.cjs" } }),
  );
  const contract = await run();
  expect(contract.cache?.result).toBe("miss");
  expect(contract.steps[0]?.verification?.checks.some((c) => c.name === "bun run check")).toBe(
    true,
  );
  const worktree = join(f.top, "worktree");
  f.git("worktree", "add", "-q", "--detach", worktree, "HEAD");
  expect((await f.router(worktree).run(question, f.opts)).cache?.result).toBe("miss");
  expect(f.calls()).toBe(8);
}, 30000);

test("roles isolate prepared source and memory, context-only dispatches, disabled mode restores the original prompt", async () => {
  const f = setup(),
    router = f.router();
  const cold = await router.run(question, f.opts);
  const n = f.calls();
  const context = await router.run(question, { ...f.opts, projectCache: "context" });
  expect(context.cache?.contextHits).toBe(1);
  expect(f.prompts.at(-1)).toContain("snapshot");
  expect((context.cache?.readHits ?? 0) > 0).toBe(true);
  expect(
    (await router.run(question, { ...f.opts, projectCache: "context", cacheScope: "other" })).cache
      ?.contextHits,
  ).toBe(0);
  expect((await router.run(question, { ...f.opts, projectCache: false })).cache).toBeUndefined();
  expect(f.prompts.at(-1)).not.toContain("Current value:");
  expect(f.prompts.at(-1)).not.toContain("snapshot");
  expect(f.calls()).toBe(n + 3);
  expect(cold.acceptance?.passed).toBe(true);
}, 30000);

test("revoked provider, failed host checks, unavailable identity, and an untrusted caller cannot consume a saved answer", async () => {
  const f = setup(),
    router = f.router();
  await router.run(question, f.opts);
  f.setAvailable(false);
  const denied = await router.run(question, f.opts);
  expect(denied.cache?.result).toBe("bypass");
  expect(denied.state).not.toBe("verified");
  expect(f.calls()).toBe(1);
  f.setAvailable(true);
  await expect(f.router(f.cwd, false).run(question, f.opts)).rejects.toThrow("trust");
  rmSync(f.gate);
  const failed = await router.run(question, f.opts);
  expect(failed.cache?.result).not.toBe("hit");
  expect(failed.acceptance?.passed).not.toBe(true);
  expect(f.calls()).toBeGreaterThan(1);
  writeFileSync(f.gate, "yes");
  f.setPrincipal("");
  expect((await router.run(question, f.opts)).cache?.result).toBe("bypass");
}, 30000);

test("incomplete workspaces, unbounded research, and read answers with untracked provider tools avoid result reuse", async () => {
  const f = setup(),
    router = f.router();
  f.setPromptOnly(false);
  expect((await router.run(question, f.opts)).cache?.result).toBe("miss");
  expect((await router.run(question, f.opts)).cache?.result).toBe("miss");
  symlinkSync(f.gate, join(f.cwd, "link"));
  expect((await router.run(question, f.opts)).cache?.result).toBe("bypass");
  rmSync(join(f.cwd, "link"));
  for (const objective of ["Research /tmp/value.ts", "Research value.ts and today's weather."])
    expect((await router.run(objective, f.opts)).cache?.result).toBe("bypass");
}, 30000);

test("removing the required Read grant cannot return the previous result", async () => {
  const f = setup();
  await f.router().run(question, f.opts);
  for (const provider of f.config.providers)
    for (const model of provider.models)
      model.tools = model.tools.filter((tool) => tool !== "Read");
  await expect(f.router().run(question, f.opts)).rejects.toThrow();
  expect(f.calls()).toBe(1);
}, 30000);

test("unsafe state paths, partial or expired records, and ignored or oversized inputs fail closed", () => {
  const f = setup();
  const cache = ProjectCache.open(f.cwd, f.state, "role");
  if (!cache) throw new Error("test cache unavailable");
  cache.put("source", "one", "prepared");
  expect(cache.get<string>("source", "one")).toBe("prepared");
  const directory = join(f.state, "cache-v1");
  const name = readdirSync(directory).find((s) => s.startsWith("source-"));
  if (!name) throw new Error("missing record");
  const entry = join(directory, name);
  const fd = openSync(entry, constants.O_RDWR | constants.O_NOFOLLOW);
  try {
    const raw = readFileSync(fd, "utf8");
    expect(fstatSync(fd).mode & 0o777).toBe(0o600);
    const replace = (contents: string) => {
      ftruncateSync(fd, 0);
      writeSync(fd, contents, 0, "utf8");
    };
    replace(raw.slice(0, -4));
    expect(cache.get("source", "one")).toBeUndefined();
    const expired = JSON.parse(raw);
    expired.expires = Date.now() - 1000;
    expired.checksum = cacheHash([expired.hash, expired.expires, expired.value]);
    replace(JSON.stringify(expired));
    expect(cache.get("source", "one")).toBeUndefined();
    replace(raw);
    fchmodSync(fd, 0o644);
    expect(cache.get("source", "one")).toBeUndefined();
  } finally {
    closeSync(fd);
  }
  expect(
    ProjectCache.open(f.cwd, join(f.cwd, "state", "super-router", "projects", "id"), "r"),
  ).toBeUndefined();
  expect(existsSync(join(f.cwd, "state"))).toBe(false);
  writeFileSync(join(f.cwd, ".gitignore"), "ignored\n");
  const first = cache.snapshot();
  writeFileSync(join(f.cwd, "ignored"), "x");
  expect(cache.snapshot()).not.toBe(first);
  const untracked = cache.snapshot();
  f.git("add", "-f", "ignored");
  expect(cache.snapshot()).not.toBe(untracked);
  if (process.getuid?.() !== 0) {
    chmodSync(f.file, 0);
    try {
      expect(cache.snapshot()).toBeUndefined();
    } finally {
      chmodSync(f.file, 0o644);
    }
  }
  truncateSync(join(f.cwd, "ignored"), 65 * 1024 * 1024);
  expect(cache.snapshot()).toBeUndefined();
});

test("chunk retrieval fits its budget, retains source offsets, and enforces scope for search, timeline and fetch", async () => {
  const f = setup();
  const memory = new LocalMemoryStore({ directory: join(f.top, "memory") });
  const record = await memory.remember({
    title: "query",
    summary: "needle",
    tags: ["needle"],
    content: `${" ".repeat(1024)}needle${"!".repeat(2100)}`,
    provenance: {
      projectId: "project",
      source: "test",
      cacheScope: "role",
      capturedAt: new Date().toISOString(),
      verified: true,
      confidence: 1,
    },
  });
  expect(await memory.search("needle", { projectId: "project" })).toHaveLength(0);
  expect(await memory.timeline(record.id, { projectId: "project" })).toHaveLength(0);
  expect(await memory.get([record.id], "project")).toHaveLength(0);
  const docs = await memory.get([record.id], "project", undefined, "role");
  const text = memory.renderForPrompt(docs, 1100, "needle");
  expect(text.length).toBeLessThanOrEqual(1100);
  expect(text).toContain('"start":1024');
  expect(text).toContain(record.contentHash);
  expect(text).toContain("needle");
});

test("CLI exposes explicit enable, context-only and disable with last flag taking precedence", () => {
  expect(parseCliOptions(["run", "--project-cache", "--cache-scope", "dev", "x"])).toMatchObject({
    projectCache: true,
    cacheScope: "dev",
  });
  expect(parseCliOptions(["run", "--project-cache", "--no-project-cache", "x"]).projectCache).toBe(
    false,
  );
  expect(parseCliOptions(["run", "--context-cache-only", "x"]).projectCache).toBe("context");
});
