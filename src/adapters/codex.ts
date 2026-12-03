import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import type {
  EffortLevel,
  ExecutionContext,
  ModelCapability,
  ProviderAdapter,
  ProviderAvailability,
  ProviderExecutionResult,
  UsageRecord,
} from "../contracts.ts";
import {
  materializationCoversRoute,
  promptContainsMaterialization,
} from "../routing/capability-materialization.ts";
import { redactText } from "../security/redaction.ts";
import { withCalculatedCost } from "../telemetry/cost.ts";
import { stableHash } from "../utils.ts";
import { executionSignal } from "./execution-context.ts";
import type { ProcessRunner } from "./process-runner.ts";
import { ProcessExecutionError, SpawnProcessRunner } from "./process-runner.ts";
import { providerProcessEnvironment } from "./provider-environment.ts";
import { asRecord, asString, emptyUsage, ProviderExecutionError } from "./shared.ts";
import { providerTokenUsage } from "./token-usage.ts";

export interface CodexAdapterOptions {
  executable?: string;
  runner?: ProcessRunner;
  models?: readonly ModelCapability[];
  maxOutputBytes?: number;
  meteredBilling?: boolean;
  environment?: Readonly<Record<string, string | undefined>>;
  sandbox?: "read-only" | "workspace-write";
  buildArgs?: (context: ExecutionContext) => readonly string[];
}

export class CodexAdapter implements ProviderAdapter {
  readonly id = "codex";
  readonly #executable: string;
  readonly #runner: ProcessRunner;
  readonly #nativeRuntime: boolean;
  readonly #models: readonly ModelCapability[];
  readonly #maxOutputBytes: number;
  readonly #sandbox: "read-only" | "workspace-write" | undefined;
  readonly #buildArgs: ((context: ExecutionContext) => readonly string[]) | undefined;
  readonly #meteredBilling: boolean;
  readonly #environment: Readonly<Record<string, string>>;
  readonly #availabilityEnvironment: Readonly<Record<string, string>>;

  constructor(options: CodexAdapterOptions = {}) {
    this.#executable = options.executable ?? "codex";
    this.#runner = options.runner ?? new SpawnProcessRunner();
    this.#nativeRuntime = options.runner === undefined && options.buildArgs === undefined;
    this.#models = options.models ?? [];
    this.#maxOutputBytes = options.maxOutputBytes ?? 16 * 1024 * 1024;
    this.#sandbox = options.sandbox;
    this.#buildArgs = options.buildArgs;
    this.#meteredBilling = options.meteredBilling ?? true;
    this.#environment = providerProcessEnvironment(
      "codex",
      this.#meteredBilling ? "metered" : "subscription",
      options.environment ?? process.env,
    );
    this.#availabilityEnvironment = providerProcessEnvironment(
      "codex",
      this.#meteredBilling ? "metered" : "subscription",
      options.environment ?? process.env,
      false,
    );
  }

  async cacheIdentity(): Promise<string | undefined> {
    if (!this.#nativeRuntime) return;
    try {
      // A keychain-only or unidentifiable login can still execute, but cannot reuse local results.
      const candidates = isAbsolute(this.#executable)
        ? [this.#executable]
        : this.#executable.includes("/")
          ? []
          : (this.#environment.PATH ?? "")
              .split(delimiter)
              .filter(isAbsolute)
              .map((dir) => join(dir, this.#executable));
      let runtime: string | undefined;
      for (const path of candidates) {
        try {
          accessSync(path, constants.X_OK);
          const exact = realpathSync(path),
            info = lstatSync(exact, { bigint: true });
          if (info.isFile()) {
            runtime = [exact, info.dev, info.ino, info.ctimeNs].join("/");
            break;
          }
        } catch {
          /* Continue the PATH lookup. */
        }
      }
      if (!runtime) return;
      let identity = "metered";
      if (!this.#meteredBilling) {
        const auth = join(
          this.#environment.CODEX_HOME ?? join(this.#environment.HOME ?? homedir(), ".codex"),
          "auth.json",
        );
        const meta = lstatSync(auth, { bigint: true });
        if (
          !meta.isFile() ||
          meta.uid !== BigInt(process.getuid?.() ?? -1) ||
          (meta.mode & 0o077n) !== 0n
        )
          return;
        identity = [realpathSync(auth), meta.dev, meta.ino, meta.ctimeNs].join("/");
      } else if (!this.#environment.OPENAI_API_KEY && !this.#environment.CODEX_API_KEY) return;
      const version = await this.#runner.run({
        executable: this.#executable,
        args: ["--version"],
        cwd: process.cwd(),
        envMode: "replace",
        env: this.#availabilityEnvironment,
        timeoutMs: 3000,
        maxOutputBytes: 65536,
      });
      if (version.exitCode !== 0 || !version.stdout.trim()) return;
      return stableHash(
        JSON.stringify([
          runtime,
          version.stdout.trim(),
          this.#sandbox,
          this.#environment,
          identity,
        ]),
      );
    } catch {
      return;
    }
  }

  async isAvailable(): Promise<boolean> {
    return (await this.checkAvailability()).available;
  }

  async checkAvailability(): Promise<ProviderAvailability> {
    let installed = false;
    try {
      const version = await this.#runner.run({
        executable: this.#executable,
        args: ["--version"],
        cwd: process.cwd(),
        envMode: "replace",
        env: {
          ...this.#availabilityEnvironment,
          CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "super-router",
        },
        timeoutMs: 3_000,
        maxOutputBytes: 64 * 1024,
      });
      installed = version.exitCode === 0;
    } catch {
      return { installed: false, authenticated: false, available: false };
    }
    if (!installed) return { installed: false, authenticated: false, available: false };
    if (this.#meteredBilling) {
      const authenticated = Boolean(
        this.#environment.OPENAI_API_KEY || this.#environment.CODEX_API_KEY,
      );
      return { installed, authenticated, available: authenticated };
    }
    try {
      const auth = await this.#runner.run({
        executable: this.#executable,
        args: ["login", "status"],
        cwd: process.cwd(),
        envMode: "replace",
        env: {
          ...this.#environment,
          CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "super-router",
        },
        timeoutMs: 3_000,
        maxOutputBytes: 64 * 1024,
      });
      const authenticated = auth.exitCode === 0;
      return { installed, authenticated, available: authenticated };
    } catch {
      return { installed, authenticated: false, available: false };
    }
  }

  async execute(context: ExecutionContext): Promise<ProviderExecutionResult> {
    if (context.route.tools.some((tool) => tool === "Agent" || tool === "Skill")) {
      throw new Error("Codex native Agent and Skill tools are disabled");
    }
    if (
      (context.route.agent || context.route.skills.length > 0) &&
      (!materializationCoversRoute(context.materializedCapabilities, context.route) ||
        !promptContainsMaterialization(context.prompt, context.materializedCapabilities))
    ) {
      throw new Error("Codex requires selected capabilities to be materialized in the prompt");
    }
    try {
      return await this.#executeOnce(context);
    } catch (error) {
      if (this.#meteredBilling || error instanceof ProviderExecutionError) throw error;
      const durationMs = error instanceof ProcessExecutionError ? error.result.durationMs : 0;
      throw new ProviderExecutionError(error instanceof Error ? error.message : String(error), {
        ...emptyUsage(durationMs),
        costFinal: true,
        costBasis: "subscription",
      });
    }
  }

  async #executeOnce(context: ExecutionContext): Promise<ProviderExecutionResult> {
    const signal = executionSignal(context);
    const args = this.#buildArgs?.(context) ?? defaultCodexArgs(context, this.#sandbox);
    const result = await this.#runner.run({
      executable: this.#executable,
      args,
      cwd: context.cwd,
      input: context.prompt,
      timeoutMs: context.timeoutMs,
      maxOutputBytes: this.#maxOutputBytes,
      envMode: "replace",
      env: { ...this.#environment, CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "super-router" },
      ...(signal ? { signal } : {}),
    });
    const events = parseJsonLinesIfPossible(result.stdout);
    if (result.exitCode !== 0) {
      const usage = finalizeCodexUsage(
        extractCodexUsage(events, result.durationMs),
        context,
        this.#models,
        this.#meteredBilling,
      );
      if (hasUsage(usage)) {
        throw new ProviderExecutionError(
          `Codex exited with code ${result.exitCode}: ${redactText(result.stderr, { maxStringLength: 2_000 })}`,
          usage,
        );
      }
      throw new ProcessExecutionError(
        `Codex exited with code ${result.exitCode}: ${redactText(result.stderr, { maxStringLength: 2_000 })}`,
        result,
      );
    }

    if (events.length === 0 && result.stdout.trim()) parseJsonLines(result.stdout);
    const output = extractLastAgentMessage(events);
    const reportedUsage = extractCodexUsage(events, result.durationMs);
    const usage = finalizeCodexUsage(reportedUsage, context, this.#models, this.#meteredBilling);
    const promptEvents = (e: Record<string, unknown>) =>
      ["thread.started", "turn.started", "turn.completed"].includes(String(e.type)) ||
      (["item.started", "item.completed"].includes(String(e.type)) &&
        ["agent_message", "reasoning"].includes(String(asRecord(e.item)?.type))) ||
      (e.type === "item.completed" &&
        asRecord(e.item)?.type === "error" &&
        asString(asRecord(e.item)?.message)?.startsWith(
          "Skill descriptions were shortened to fit the skills context budget.",
        ) === true);
    const usedOnlyPrompt =
      events.some((e) => e.type === "turn.completed") && events.every(promptEvents);
    // Network progress is emitted as a top-level error even if the same turn later completes.
    // Keep the stricter, uninterrupted trace as the criterion for cache evidence.
    if (
      context.step.expectedArtifact.suppliedJson &&
      !usedOnlyPrompt &&
      !(
        output.trim() &&
        events.at(-1)?.type === "turn.completed" &&
        events.every(
          (e) =>
            promptEvents(e) ||
            (e.type === "error" &&
              /^(?:Reconnecting\.\.\. \d+\/\d+(?: \([^\r\n]*\))?|Falling back from WebSockets to HTTPS transport\.(?: [^\r\n]*)?)$/u.test(
                asString(e.message) ?? "",
              )),
        )
      )
    ) {
      throw new ProviderExecutionError(
        "Supplied-data response used an undeclared tool or event",
        usage,
      );
    }
    return {
      output,
      artifacts: extractArtifacts(events),
      usage,
      raw: events,
      ...(usedOnlyPrompt ? { usedOnlyPrompt: true as const } : {}),
    };
  }
}

function finalizeCodexUsage(
  usage: UsageRecord,
  context: ExecutionContext,
  models: readonly ModelCapability[],
  meteredBilling: boolean,
): UsageRecord {
  if (!meteredBilling) return { ...usage, costUsd: 0, costFinal: true, costBasis: "subscription" };
  return withCalculatedCost(usage, context.route, [...models]);
}

function parseJsonLinesIfPossible(value: string): Record<string, unknown>[] {
  if (!value.trim()) return [];
  try {
    return parseJsonLines(value);
  } catch {
    return [];
  }
}

function hasUsage(usage: UsageRecord): boolean {
  return (
    (usage.reported !== undefined && Object.keys(usage.reported).length > 0) ||
    usage.inputTokens > 0 ||
    usage.outputTokens > 0 ||
    usage.reasoningTokens > 0 ||
    usage.cachedInputTokens > 0 ||
    usage.costUsd > 0 ||
    usage.costBasis === "provider"
  );
}

function defaultCodexArgs(
  context: ExecutionContext,
  configuredSandbox?: "read-only" | "workspace-write",
): readonly string[] {
  const routeCanWrite = context.route.tools.some((tool) =>
    ["edit", "write"].includes(tool.toLocaleLowerCase("en-US")),
  );
  const sandbox = context.step.expectedArtifact.suppliedJson
    ? "read-only"
    : (configuredSandbox ?? (routeCanWrite ? "workspace-write" : "read-only"));
  return [
    "exec",
    "--json",
    "--ephemeral",
    "--ignore-user-config",
    "--ignore-rules",
    ...(!context.route.skills.length &&
    !context.route.tools.some((tool) => tool.toLowerCase() === "skill")
      ? ["--disable", "skill_search", "-c", "skills.include_instructions=false"]
      : []),
    ...(context.step.expectedArtifact.suppliedJson
      ? [
          "--disable",
          "shell_tool",
          "--disable",
          "multi_agent",
          "--disable",
          "plugins",
          "-c",
          'web_search="disabled"',
        ]
      : []),
    "--model",
    context.route.model,
    "--sandbox",
    sandbox,
    "-c",
    `model_reasoning_effort=${JSON.stringify(codexEffort(context.route.effort))}`,
    "-",
  ];
}

function codexEffort(effort: EffortLevel): string {
  switch (effort) {
    case "economy":
      return "low";
    case "balanced":
      return "medium";
    case "deep":
      return "high";
    case "max":
      return "xhigh";
  }
}

function parseJsonLines(value: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  for (const [index, line] of value.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      const event = asRecord(parsed);
      if (event) events.push(event);
    } catch (error) {
      throw new Error(
        `Codex returned invalid JSONL at line ${index + 1}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return events;
}

function extractLastAgentMessage(events: readonly Record<string, unknown>[]): string {
  let output = "";
  for (const event of events) {
    const item = asRecord(event.item);
    if (event.type === "item.completed" && item?.type === "agent_message") {
      output = asString(item.text) ?? output;
    }
    if (event.type === "agent_message") output = asString(event.message ?? event.text) ?? output;
  }
  return output;
}

function extractCodexUsage(
  events: readonly Record<string, unknown>[],
  durationMs: number,
): UsageRecord {
  let usage = emptyUsage(durationMs);
  for (const event of events) {
    const direct = asRecord(event.usage);
    const payload = asRecord(event.payload);
    const info = asRecord(payload?.info);
    const nested = asRecord(info?.total_token_usage);
    const candidate = direct ?? nested;
    if (!candidate) continue;
    usage = providerTokenUsage(
      {
        inputTokens: candidate.input_tokens,
        outputTokens: candidate.output_tokens,
        reasoningTokens: candidate.reasoning_tokens ?? candidate.reasoning_output_tokens,
        cachedInputTokens: candidate.cached_input_tokens,
      },
      durationMs,
      candidate.cost_usd,
    );
  }
  return usage;
}

function extractArtifacts(events: readonly Record<string, unknown>[]): string[] {
  const artifacts = new Set<string>();
  for (const event of events) {
    const item = asRecord(event.item);
    const changes = item?.changes;
    if (!Array.isArray(changes)) continue;
    for (const change of changes) {
      const path = asString(asRecord(change)?.path);
      if (path) artifacts.add(path);
    }
  }
  return [...artifacts];
}
