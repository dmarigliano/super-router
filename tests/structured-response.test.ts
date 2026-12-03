import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyUsage } from "../src/adapters/shared.ts";
import { classifyPrompt, defaultConfig, SuperRouter } from "../src/index.ts";
import { matchesJsonContract, suppliedJsonContract } from "../src/structured-response.ts";

const prompt =
  'Count the entries. Place the count in the field total.\n["repair","debug","a  b"]\nReturn JSON inside <result> and </result>. Use only the supplied data.';
test("preserves significant whitespace, restricts tools, and distinguishes delivered from independently verified", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "response-contract-"));
  try {
    for (const reviewed of [false, true]) {
      const config = structuredClone(defaultConfig);
      const provider = config.providers[0];
      if (!provider) throw new Error("Missing fixture model catalog");
      config.providers = [
        {
          ...provider,
          id: "test-provider",
          enabled: true,
          models: provider.models.map((m) => ({
            ...m,
            provider: "test-provider",
            qualityPrior: 0.99,
          })),
        },
      ];
      config.telemetry.enabled = false;
      config.memory.enabled = false;
      let calls = 0;
      const router = new SuperRouter({
        cwd,
        trustProject: true,
        config,
        memory: false,
        ...(reviewed
          ? {
              independentReviewer: async ({ step }: { step: { output: string } }) => ({
                passed: step.output === '<result>{"total":3}</result>',
                details: "independent count",
              }),
            }
          : {}),
        adapters: [
          {
            id: "test-provider",
            isAvailable: async () => true,
            execute: async (ctx) => {
              expect(ctx.prompt).toContain('"a  b"');
              expect(ctx.route.tools).toEqual([]);
              calls++;
              return { output: '<result>{"total":3}</result>', usage: emptyUsage(), artifacts: [] };
            },
          },
        ],
      });
      const result = await router.run(prompt, { requiredProvider: "test-provider" });
      expect(result.state).toBe(reviewed ? "verified" : "needs-escalation");
      expect(calls).toBe(1);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
test("format checks reject malformed or ambiguous envelopes and extra text", () => {
  const contract = suppliedJsonContract(prompt);
  if (!contract) throw new Error("Missing response contract");
  expect(contract.tag).toBe("result");
  expect(matchesJsonContract("extra <result>{}</result>", contract)).toBe(false);
  expect(matchesJsonContract("<result>ok</result>", contract)).toBe(false);
  expect(matchesJsonContract("<result>{}</result><result>{}</result>", contract)).toBe(false);
  expect(suppliedJsonContract("Deploy the application. Return JSON.")).toBeUndefined();
  expect(
    classifyPrompt("Fix app.py. Edit only app.py. Then test the module.").intentSequence,
  ).toContain("test");
  expect(
    classifyPrompt(`Fix app.py. Then deploy to production.\n${prompt}`).requiresHumanApproval,
  ).toBe(true);
});
