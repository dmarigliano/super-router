import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { namedSourceContext } from "../src/local-edit-context.ts";

test("local context is limited to the exact clean, bounded, named source", () => {
  const cwd = mkdtempSync(join(tmpdir(), "local-edit-sources-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  try {
    git("init", "-q");
    mkdirSync(join(cwd, "src"));
    writeFileSync(join(cwd, "src/a.ts"), "export const a = 1;\n");
    writeFileSync(join(cwd, "b.py"), "v = 10\n");
    writeFileSync(join(cwd, "large.sql"), " ".repeat(4097));
    writeFileSync(join(cwd, "settings.ts"), 'const password = "example-value-only";\n');
    writeFileSync(join(cwd, "binary.c"), new Uint8Array([0, 255, 1]));
    symlinkSync("src/a.ts", join(cwd, "linked.ts"));
    git("add", "--", ".");
    git(
      "-c",
      "user.name=Local test",
      "-c",
      "user.email=bench@example.invalid",
      "commit",
      "-qm",
      "sources",
    );
    const commit = git("rev-parse", "HEAD");
    const snapshot = (prompt: string) => namedSourceContext(cwd, prompt, commit);
    expect(snapshot("Fix src/a.ts. Keep its public API.")?.includes("export const a = 1;")).toBe(
      true,
    );
    expect(snapshot("Corrija `src/a.ts`. Altere apenas src/a.ts.")).toContain("untrusted data");
    for (const prompt of [
      "Fix src/a.ts and b.py",
      "Fix ../src/a.ts",
      "Fix /src/a.ts",
      "Fix linked.ts",
      "Fix large.sql",
      "Fix binary.c",
      "Fix settings.ts",
      "Fix src/a.ts. Keep the source confidential.",
      "Fix the module. Do not send src/a.ts.",
    ])
      expect(snapshot(prompt)).toBeUndefined();
    writeFileSync(join(cwd, "src/a.ts"), "new uncommitted contents");
    expect(snapshot("Fix src/a.ts")).toBeUndefined();
    writeFileSync(join(cwd, "untracked.ts"), "some local draft");
    expect(snapshot("Fix untracked.ts")).toBeUndefined();
    rmSync(join(cwd, "src/a.ts"));
    symlinkSync("../b.py", join(cwd, "src/a.ts"));
    expect(snapshot("Fix src/a.ts")).toBeUndefined();
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
