import { execFileSync, spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const oraclePath = fileURLToPath(new URL("./oracle.py", import.meta.url));
export interface Fixture {
  id: string;
  category: string;
  split: string;
  prompt: string;
  schema: string;
  initial: string;
  columns: string[];
  checks: unknown[];
}

// The model sees one public example. All other acceptance inputs stay with the evaluator.
function publicFiles(fixture: Fixture): Record<string, string> {
  return {
    "schema.sql": `${fixture.schema}\n`,
    "package.json": `${JSON.stringify({ name: "measurement-case", private: true, scripts: { test: "python3 -I -S check.py --example" } })}\n`,
    "check.py": readFileSync(oraclePath, "utf8"),
    "example.json": `${JSON.stringify({ schema: fixture.schema, columns: fixture.columns, checks: fixture.checks.slice(0, 1) })}\n`,
  };
}

function boundedText(path: string) {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (["ENOENT", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }

  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 16384) return null;
    const bytes = Buffer.alloc(st.size);
    const n = readSync(fd, bytes, 0, bytes.length, 0);
    return n === bytes.length && fstatSync(fd).size === st.size ? bytes.toString("utf8") : null;
  } finally {
    closeSync(fd);
  }
}

export function publicFilesIntact(fixture: Fixture, cwd: string) {
  const files = publicFiles(fixture);
  const allowed = new Set([".git", "query.sql", ...Object.keys(files)]);
  return (
    readdirSync(cwd).every((file) => allowed.has(file)) &&
    Object.entries(files).every(([file, expected]) => boundedText(join(cwd, file)) === expected) &&
    boundedText(join(cwd, "query.sql")) !== null
  );
}

export function fixtureWorkspace(cwd: string, fixture: Fixture) {
  for (const [file, contents] of Object.entries(publicFiles(fixture))) {
    writeFileSync(join(cwd, file), contents);
  }
  writeFileSync(join(cwd, "query.sql"), `${fixture.initial}\n`);
  // Every arm receives the same content-addressed revision for this case.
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
    ["add", "--", "."],
    ["commit", "--quiet", "-m", `Fixture ${fixture.id}`],
  ]) {
    execFileSync("git", args, { cwd, env, stdio: "pipe" });
  }
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd, env, encoding: "utf8" }).trim();
}
export interface Submission {
  controlsIntact: boolean;
  query: string | null;
}

export function captureSubmission(fixture: Fixture, cwd: string): Submission {
  const controlsIntact = publicFilesIntact(fixture, cwd);
  return { controlsIntact, query: controlsIntact ? boundedText(join(cwd, "query.sql")) : null };
}

export function accepted(fixture: Fixture, cwd: string) {
  return checkSubmission(fixture, captureSubmission(fixture, cwd));
}

export function checkSubmission(fixture: Fixture, submission: Submission) {
  if (
    submission.controlsIntact !== true ||
    typeof submission.query !== "string" ||
    Buffer.byteLength(submission.query) > 16384
  )
    return false;
  const { query } = submission;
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
