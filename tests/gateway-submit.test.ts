import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { submitToGateway } from "../src/gateway/submit.ts";

test("team CLI uploads only the selected input and rejects oversized files before dispatch", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "sr-submit-"));
  const previousUrl = process.env.SUPER_ROUTER_GATEWAY_URL;
  const previousKey = process.env.SUPER_ROUTER_TEAM_KEY;
  const requests: unknown[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests.push(await request.json());
      return Response.json({ output: "selected value" });
    },
  });
  try {
    process.env.SUPER_ROUTER_GATEWAY_URL = new URL("v1", server.url).href;
    process.env.SUPER_ROUTER_TEAM_KEY = "test-team-key";
    const path = join(tmp, "inputs.json");
    writeFileSync(path, JSON.stringify({ subject: "selected value", unrelated: "local only" }));
    const args = ["--read-input", "subject", "--inputs", path];
    const signal = new AbortController().signal;
    expect(await submitToGateway(args, signal)).toBe("selected value");
    expect(requests).toEqual([
      { operation: "read-input", name: "subject", inputs: { subject: "selected value" } },
    ]);
    writeFileSync(path, JSON.stringify({ subject: "x".repeat(256 * 1024) }));
    await expect(submitToGateway(args, signal)).rejects.toThrow("256 KiB");
    expect(requests).toHaveLength(1);
  } finally {
    server.stop(true);
    if (previousUrl === undefined) delete process.env.SUPER_ROUTER_GATEWAY_URL;
    else process.env.SUPER_ROUTER_GATEWAY_URL = previousUrl;
    if (previousKey === undefined) delete process.env.SUPER_ROUTER_TEAM_KEY;
    else process.env.SUPER_ROUTER_TEAM_KEY = previousKey;
    rmSync(tmp, { recursive: true, force: true });
  }
});
