import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { providerProcessEnvironment } from "../../src/adapters/provider-environment.ts";

// Two counterbalanced pairs. Only sessions created for this synthetic fixture may be resumed.
export function measureSessionAffinity(
  native: string,
  model: string,
  cwd: string,
  scratch: string,
) {
  const home = join(scratch, "affinity-state");
  mkdirSync(home, { mode: 0o700 });
  const auth = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json");
  const info = lstatSync(auth);
  if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
    throw new Error("Private file-backed Codex login required");
  // The authenticated native CLI reads its own login. No credential is copied into evidence.
  symlinkSync(auth, join(home, "auth.json"));
  const env = { ...providerProcessEnvironment("codex", "subscription"), CODEX_HOME: home };
  const rows = [];
  for (const round of [1, 2]) {
    const marker = `LOCAL_${round}468`;
    const question = `Given this complete local JavaScript source, report the value of code. const code = "${marker}"; Return just the value.`;
    let session: string | undefined;
    const order = round === 1 ? ["prime", "fresh", "resume"] : ["prime", "resume", "fresh"];
    for (const arm of order) {
      const common = [
        "--json",
        "--ignore-user-config",
        "--ignore-rules",
        "--model",
        model,
        "-c",
        'model_reasoning_effort="low"',
      ];
      if (arm === "resume" && !session) throw new Error("No measured session to resume");
      const args =
        arm === "resume"
          ? ["exec", "resume", ...common, session as string, "-"]
          : [
              "exec",
              ...common,
              "--sandbox",
              "read-only",
              ...(arm === "fresh" ? ["--ephemeral"] : []),
              "-",
            ];
      const started = Date.now();
      const stdout = execFileSync(native, args, {
        cwd,
        env,
        input: question,
        encoding: "utf8",
        timeout: 120000,
        maxBuffer: 8 * 1024 * 1024,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const events = stdout
        .trim()
        .split("\n")
        .map((s) => JSON.parse(s));
      const thread = events.find((e) => e.type === "thread.started")?.thread_id;
      if (arm === "prime") {
        if (typeof thread !== "string" || !/^[a-f0-9-]{36}$/u.test(thread))
          throw new Error("Unknown measured session");
        session = thread;
      }
      if (arm === "resume" && thread !== session)
        throw new Error("Native resume used a different session");
      const receipt = events.filter((e) => e.type === "turn.completed");
      const answer = events
        .filter((e) => e.type === "item.completed" && e.item?.type === "agent_message")
        .at(-1)?.item.text;
      const u = receipt[0]?.usage;
      if (
        receipt.length !== 1 ||
        !Number.isSafeInteger(u?.input_tokens) ||
        !Number.isSafeInteger(u?.output_tokens) ||
        typeof answer !== "string" ||
        answer.trim() !== marker
      )
        throw new Error(`Unverified affinity observation: ${arm}`);
      rows.push({
        round,
        arm,
        accepted: true,
        nativeLaunches: 1,
        input: u.input_tokens,
        output: u.output_tokens,
        prefixRead: u.cached_input_tokens ?? null,
        prefixWrite: u.cache_write_input_tokens ?? u.cache_creation_input_tokens ?? null,
        wallMs: Date.now() - started,
        costUsd: 0,
      });
    }
  }
  return rows;
}
