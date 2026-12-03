import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderAdapters } from "../src/adapters/factory.ts";
import type { FetchLike } from "../src/adapters/http-client.ts";
import {
  type ChatProvider,
  type ChatProviderId,
  chatProviders,
} from "../src/adapters/http-providers.ts";
import { loadConfig } from "../src/config.ts";
import { gatewayHandler } from "../src/gateway/server.ts";
import { GatewayStore } from "../src/gateway/store.ts";

const ids = Object.keys(chatProviders) as ChatProvider[];
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

type ApiPayload<P extends string> = P extends "/models"
  ? { data: { id: string }[] }
  : P extends `/credentials/${string}`
    ? { models: string[] }
    : P extends `/usage/${string}`
      ? { attempts: { state: string; input: number; cost: number | null }[] }
      : P extends "/chat/completions"
        ? { model: string; choices: [{ message: { content: string } }] }
        : unknown;

function setup(
  ids: ChatProviderId[],
  fetch: FetchLike,
  configure?: (config: ReturnType<typeof loadConfig>) => void,
) {
  const dir = mkdtempSync(join(tmpdir(), "sr-multi-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new GatewayStore(join(dir, "state"), join(dir, "master"), true);
  cleanup.push(() => store.close());
  const grant = { providers: ids, models: [], regions: [], perMinute: 60, concurrency: 4 };
  const admin = store.createTeam("alpha", grant).token;
  const other = store.createTeam("beta", grant).token;
  const cfg = loadConfig(process.cwd(), "examples/team-api.config.json");
  configure?.(cfg);
  for (const p of cfg.providers) p.enabled = ids.some((id) => p.id === id);
  const handler = gatewayHandler(store, cfg, { threshold: 2, cooldownMs: 1000 }, fetch);
  const request = async <P extends string>(
    token: string,
    method: string,
    path: P,
    body?: unknown,
  ) => {
    const response = await handler(
      new Request(`http://localhost/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
    return {
      status: response.status,
      data: (response.status === 204 ? null : await response.json()) as ApiPayload<P>,
      id: response.headers.get("x-request-id"),
    };
  };
  const chat = (token: string, model = "auto") =>
    request(token, "POST", "/chat/completions", {
      model,
      messages: [
        { role: "system", content: "Be precise." },
        { role: "developer", content: "Reply briefly." },
        { role: "user", content: "What is two plus two?" },
      ],
      max_tokens: 32,
      super_router_expected_text: "4",
    });
  return { admin, other, cfg, request, chat, store, grant };
}
const complete = { finish_reason: "stop", message: { role: "assistant", content: "4" } };
const counters = {
  prompt_tokens: 16,
  completion_tokens: 3,
  prompt_tokens_details: { cached_tokens: 4 },
  completion_tokens_details: { reasoning_tokens: 2 },
};

test.each(ids)(
  "catalog, tenant credentials, CLI factory, automatic and pinned text on %s",
  async (id) => {
    const calls: { url: string; key: string | null; body?: Record<string, unknown> }[] = [];
    const f = setup([id], async (url, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({
        url: String(url),
        key: new Headers(init?.headers).get(
          id === "gemini-api" && init?.method === "GET"
            ? "x-goog-api-key"
            : id === "azure-api"
              ? "api-key"
              : "authorization",
        ),
        body,
      });
      if (init?.method === "GET" && id === "gemini-api")
        return Response.json({
          models: [{ name: `models/${model}`, supportedGenerationMethods: ["generateContent"] }],
        });
      if (init?.method === "GET")
        return Response.json({
          data: [{ id: "not-granted" }, { id: id === "gemini-api" ? `models/${model}` : model }],
        });
      return Response.json({
        choices: [
          {
            ...complete,
            message: {
              role: "assistant",
              content: [
                { type: "thinking", thinking: "private" },
                { type: "text", text: "4" },
              ],
            },
          },
        ],
        usage: { ...counters, cost: 0 },
      });
    });
    const p = f.cfg.providers.find((p) => p.id === id);
    if (!p) throw new Error("Missing operator catalog entry");
    const model = p.defaultModel;
    expect(createProviderAdapters(f.cfg).map((a) => a.id)).toEqual([id]);
    expect(
      (
        await f.request(f.admin, "PUT", `/credentials/${id}`, {
          api_key: "alpha-provider-key",
          baseUrl: "https://new.example",
        })
      ).status,
    ).toBe(400);
    const declared = id === "azure-api" || id === "vertex-api";
    if (declared)
      expect(
        (await f.request(f.admin, "PUT", `/credentials/${id}`, { api_key: "alpha-provider-key" }))
          .data,
      ).toMatchObject({ error: { code: "model_scope_required" } });
    expect(
      (
        await f.request(f.admin, "PUT", `/credentials/${id}`, {
          api_key: "alpha-provider-key",
          ...(declared ? { models: [model] } : {}),
        })
      ).data.models,
    ).toEqual([model]);
    const clientModels = (await f.request(f.admin, "GET", "/models")).data.data;
    expect(clientModels.map((m: { id: string }) => m.id)).toEqual([`${id}/${model}`]);
    expect((await f.request(f.other, "GET", "/models")).data.data).toEqual([]);
    expect((await f.chat(f.other)).status).toBe(503);
    for (const requested of ["auto", `${id}/${model}`]) {
      const result = await f.chat(f.admin, requested);
      expect(result.status).toBe(200);
      expect(result.data.model).toBe(`${id}/${model}`);
      expect(result.data.choices[0].message.content).toBe("4");
      const record = (await f.request(f.admin, "GET", `/usage/${result.id}`)).data;
      expect(record.attempts[0]).toMatchObject({
        provider: id,
        input: 16,
        output: 3,
        reasoning: 2,
        cache_read: 4,
        cost_basis: id === "openrouter-api" ? "provider" : "catalog",
      });
      expect((await f.request(f.other, "GET", `/usage/${result.id}`)).status).toBe(404);
    }
    expect(calls.map((c) => c.url)).toEqual([
      ...(!declared
        ? [
            id === "gemini-api"
              ? "https://generativelanguage.googleapis.com/v1beta/models?pageSize=100"
              : p.baseUrl + (id === "openrouter-api" ? "/models/user" : "/models"),
          ]
        : []),
      `${p.baseUrl}/chat/completions`,
      `${p.baseUrl}/chat/completions`,
    ]);
    expect(
      calls.every(
        (c) =>
          c.key ===
          (id === "azure-api" || (id === "gemini-api" && !c.body)
            ? "alpha-provider-key"
            : "Bearer alpha-provider-key"),
      ),
    ).toBe(true);
    expect(calls.at(-1)?.body).toEqual({
      model,
      messages: [
        { role: "system", content: "Be precise.\n\nReply briefly." },
        { role: "user", content: "What is two plus two?" },
      ],
      stream: false,
      [["kimi-api", "azure-api", "groq-api"].includes(id) ? "max_completion_tokens" : "max_tokens"]:
        32,
    });
    await f.request(f.admin, "DELETE", `/credentials/${id}`);
    expect((await f.chat(f.admin)).status).toBe(503);
    expect(calls.length).toBe(declared ? 2 : 3);
  },
);

test.each([
  { finish_reason: "length", message: complete.message },
  { finish_reason: "content_filter", message: complete.message },
  { finish_reason: "stop", message: { ...complete.message, refusal: "refused" } },
  { finish_reason: "stop", message: { ...complete.message, tool_calls: [{ id: "call" }] } },
  {
    finish_reason: "stop",
    message: { ...complete.message, content: [{ type: "thinking", thinking: "4" }] },
  },
])("unusable completions preserve billable usage and fail verification", async (choice) => {
  const f = setup(["kimi-api"], async () =>
    Response.json({
      choices: [choice],
      usage: { ...counters, prompt_tokens_details: { cached_tokens: 4, cache_write_tokens: 5 } },
    }),
  );
  await f.request(f.admin, "PUT", "/credentials/kimi-api", {
    api_key: "alpha-key",
    models: ["kimi-k3"],
  });
  const res = await f.chat(f.admin);
  expect(res.status).toBeGreaterThanOrEqual(400);
  const detail = (await f.request(f.admin, "GET", `/usage/${res.id}`)).data;
  expect(detail.attempts).toHaveLength(1);
  expect(detail.attempts[0]).toMatchObject({
    state: "failed",
    input: 16,
    output: 3,
    cache_write: 5,
    cost: null,
  });
});

test("auto recovers on another enrolled provider with its own key and charges both attempts", async () => {
  const seen: string[] = [];
  const f = setup(["gemini-api", "mistral-api"], async (url, init) => {
    const id = String(url).includes("googleapis") ? "gemini-api" : "mistral-api";
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer team-key-${id}`);
    seen.push(id);
    return seen.length === 1
      ? Response.json({ error: { message: "unavailable" }, usage: counters }, { status: 503 })
      : Response.json({ choices: [complete], usage: counters });
  });
  for (const p of f.cfg.providers.filter((p) => p.enabled))
    expect(
      (
        await f.request(f.admin, "PUT", `/credentials/${p.id}`, {
          api_key: `team-key-${p.id}`,
          models: [p.defaultModel],
        })
      ).status,
    ).toBe(200);
  const res = await f.chat(f.admin);
  expect(res.status).toBe(200);
  expect(new Set(seen).size).toBe(2);
  const row = (await f.request(f.admin, "GET", `/usage/${res.id}`)).data;
  expect(row.attempts.map((a: { state: string }) => a.state)).toEqual(["transient", "completed"]);
  expect(row.attempts.every((a: { input: number }) => a.input === 16)).toBe(true);
});

test.each([
  [0, 0.03, 0.03],
  [0.002, 0.03, 0.032],
  [0, null, null],
] as const)(
  "OpenRouter with external BYOK keeps separate charges and missing cost distinct",
  async (fee, upstream, expected) => {
    const f = setup(["openrouter-api"], async () =>
      Response.json({
        choices: [complete],
        usage: {
          ...counters,
          is_byok: true,
          cost: fee,
          cost_details: { upstream_inference_cost: upstream },
        },
      }),
    );
    const p = f.cfg.providers.find((p) => p.id === "openrouter-api");
    expect(
      (
        await f.request(f.admin, "PUT", "/credentials/openrouter-api", {
          api_key: "alpha-key",
          models: [p?.defaultModel],
        })
      ).status,
    ).toBe(200);
    const res = await f.chat(f.admin);
    expect(res.status).toBe(200);
    const a = (await f.request(f.admin, "GET", `/usage/${res.id}`)).data.attempts[0];
    expect(a?.cost).toBe(expected);
  },
);

test("team-specific Azure deployments keep the endpoint, credential, and model grant bound together", async () => {
  const a = "azure-api--alpha1",
    b = "azure-api--beta2";
  const seen: string[] = [];
  const f = setup(
    [a, b],
    async (url, options) => {
      const host = new URL(String(url)).hostname;
      const key = new Headers(options?.headers).get("api-key");
      expect(key).toBe(host.startsWith("alpha") ? "private-alpha" : "private-beta");
      seen.push(host);
      return Response.json({ choices: [complete], usage: counters });
    },
    (cfg) => {
      const base = cfg.providers.find((p) => p.id === "azure-api");
      if (!base) throw new Error("Missing Azure template");
      for (const [id, name] of [
        [a, "alpha"],
        [b, "beta"],
      ] as const)
        cfg.providers.push({
          ...base,
          id,
          baseUrl: `https://${name}.example/openai/v1`,
          models: base.models.map((m) => ({ ...m, provider: id })),
        });
    },
  );
  for (const [team, token, id, foreign] of [
    ["alpha", f.admin, a, b],
    ["beta", f.other, b, a],
  ] as const) {
    const model = "team-gpt-deployment";
    f.store.updateTeam(team, { ...f.grant, providers: [id], models: [`${id}/${model}`] });
    expect(
      (
        await f.request(token, "PUT", `/credentials/${foreign}`, {
          api_key: "wrong-team-key",
          models: [model],
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await f.request(token, "PUT", `/credentials/${id}`, {
          api_key: `private-${team}`,
          models: [model],
        })
      ).status,
    ).toBe(200);
    expect((await f.chat(token)).data.model).toBe(`${id}/${model}`);
  }
  expect(seen).toEqual(["alpha.example", "beta.example"]);
});

test("Grok disjoint reasoning counts and native USD ticks settle the full call", async () => {
  const f = setup(["xai-api"], async () =>
    Response.json({
      choices: [complete],
      usage: {
        prompt_tokens: 32,
        completion_tokens: 9,
        total_tokens: 151,
        completion_tokens_details: { reasoning_tokens: 110 },
        cost_in_usd_ticks: 37756000,
      },
    }),
  );
  await f.request(f.admin, "PUT", "/credentials/xai-api", {
    api_key: "test-grok-token",
    models: ["grok-4.6"],
  });
  const res = await f.request(f.admin, "POST", "/chat/completions", {
    model: "auto",
    messages: [{ role: "user", content: "What is two plus two?" }],
    max_tokens: 256,
  });
  expect(res.status).toBe(200);
  expect((await f.request(f.admin, "GET", `/usage/${res.id}`)).data.attempts[0]).toMatchObject({
    input: 32,
    output: 119,
    reasoning: 110,
    cost: 0.0037756,
    cost_basis: "provider",
  });
});

test("Gemini catalog pages filter embedding-only models and keep the key on the trusted origin", async () => {
  const calls: URL[] = [];
  const f = setup(["gemini-api"], async (url, options) => {
    const target = new URL(String(url));
    calls.push(target);
    expect(new Headers(options?.headers).get("x-goog-api-key")).toBe("team-google-key");
    const model = { name: "models/gemini-3.5-flash", supportedGenerationMethods: ["embedContent"] };
    return Response.json(
      target.searchParams.has("pageToken")
        ? { models: [{ ...model, supportedGenerationMethods: ["generateContent"] }] }
        : { models: [model], nextPageToken: "https://untrusted.invalid/next" },
    );
  });
  const result = await f.request(f.admin, "PUT", "/credentials/gemini-api", {
    api_key: "team-google-key",
  });
  expect(result.data.models).toEqual(["gemini-3.5-flash"]);
  expect(calls.map((url) => url.origin)).toEqual(
    Array(2).fill("https://generativelanguage.googleapis.com"),
  );
  expect(calls[1]?.searchParams.get("pageToken")).toBe("https://untrusted.invalid/next");
});
