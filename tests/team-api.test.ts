import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FetchLike } from "../src/adapters/http-client.ts";
import { defaultConfig } from "../src/config.ts";
import type { RouteDecision } from "../src/contracts.ts";
import type { GatewayProvider, Principal, TeamPolicy } from "../src/gateway/credentials.ts";
import { gatewayHandler } from "../src/gateway/server.ts";
import { GatewayStore } from "../src/gateway/store.ts";
import { type completeText, parseText } from "../src/gateway/text.ts";
import { createTaskSpec } from "../src/intake/task-spec.ts";
import { optimizeRoute } from "../src/routing/optimizer.ts";
import { estimateTokens } from "../src/utils.ts";

type Completion = Awaited<ReturnType<typeof completeText>>;
type Detail = ReturnType<GatewayStore["detail"]>;
type Usage = ReturnType<GatewayStore["usage"]>;
const remove: (() => void)[] = [];
afterEach(() => {
  for (const fn of remove.splice(0).reverse()) fn();
});
const keyA = "provider-test-alpha",
  keyB = "provider-test-beta",
  keyAlt = "provider-test-other";
const policy: TeamPolicy = {
  providers: ["openai-api", "anthropic-api"],
  models: [],
  regions: ["local"],
  perMinute: 100,
  concurrency: 4,
};
const msg = [{ role: "user", content: "What is two plus two?" }];
function install(store: GatewayStore, p: Principal, provider: GatewayProvider, key: string) {
  return store.putCredential(
    p,
    provider,
    key,
    ["text"],
    "team-declared",
    "local",
    store.registration(p, provider, "local").version,
  );
}
function fixture(
  fetch: FetchLike = async () =>
    Response.json({ output_text: "4", usage: { input_tokens: 18, output_tokens: 2 } }),
) {
  const tmp = mkdtempSync(join(tmpdir(), "sr-team-")),
    dir = join(tmp, "state"),
    key = join(tmp, "key");
  remove.push(() => rmSync(tmp, { recursive: true, force: true }));
  const store = new GatewayStore(dir, key, true);
  remove.push(() => store.close());
  const ak = store.createTeam("alpha", policy),
    bk = store.createTeam("beta", { ...policy, providers: ["openai-api"] });
  const a = store.authenticate(ak.token),
    b = store.authenticate(bk.token);
  const cfg = structuredClone(defaultConfig);
  cfg.providers = cfg.providers
    .filter((p) => p.transport === "http")
    .map((p) => ({
      ...p,
      enabled: true,
      region: "local",
      models: p.models.slice(0, 1).map((m) => ({
        ...m,
        model: "text",
        tools: [],
        enabled: true,
        qualityPrior: 0.97,
        supportedEfforts: ["economy"],
        inputCostPerMillion: 1,
        outputCostPerMillion: 2,
        latencyPriorMs: 1,
      })),
    }));
  cfg.preferredProvider = "openai-api";
  cfg.budget = {
    ...cfg.budget,
    maxInputTokens: 1000,
    maxOutputTokens: 128,
    maxDurationMs: 4000,
    maxAttempts: 2,
    maxCostUsd: 1,
  };
  const handler = gatewayHandler(store, cfg, { threshold: 2, cooldownMs: 150 }, fetch);
  const req = (token: string, method: string, path: string, data?: unknown, signal?: AbortSignal) =>
    handler(
      new Request(`http://localhost/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(data === undefined ? {} : { body: JSON.stringify(data) }),
        ...(signal ? { signal } : {}),
      }),
    );
  const text = (token: string, model = "auto") =>
    req(token, "POST", "/chat/completions", { model, messages: msg, max_tokens: 16 });
  return { dir, key, store, ak, bk, a, b, cfg, req, text };
}
test("only owner-admins can manage provider credentials, access keys and tenant-scoped history", async () => {
  const f = fixture();
  const first = await f.req(f.ak.token, "PUT", "/credentials/openai-api", {
    api_key: keyA,
    models: ["text"],
  });
  expect(first.status).toBe(200);
  expect(await first.text()).not.toContain(keyA);
  const client = f.store.issueFor(f.a, "client");
  install(f.store, f.b, "openai-api", keyB);
  expect((await f.req(client.token, "DELETE", "/credentials/openai-api")).status).toBe(403);
  expect(
    (await f.req(f.bk.token, "PUT", "/credentials/anthropic-api", { api_key: keyAlt })).status,
  ).toBe(403);
  expect((await f.req(f.bk.token, "DELETE", `/access-keys/${client.id}`)).status).toBe(404);
  const a = (await (await f.text(client.token)).json()) as Completion,
    b = (await (await f.text(f.bk.token)).json()) as Completion;
  expect(a.id).not.toBe(b.id);
  expect((await f.req(f.bk.token, "GET", `/usage/${a.id}`)).status).toBe(404);
  await f.req(f.ak.token, "DELETE", "/credentials/openai-api");
  expect((await f.text(client.token)).status).toBe(503);
  expect((await f.req(client.token, "GET", `/usage/${a.id}`)).status).toBe(200);
  await f.req(f.ak.token, "DELETE", `/access-keys/${client.id}`);
  expect((await f.req(client.token, "GET", "/usage")).status).toBe(401);
  expect((await f.text(f.bk.token)).status).toBe(200);
});
test("role-preserving text and usage follow the same legacy optimizer on the permitted catalog", async () => {
  const sent: { url: string; body: Record<string, unknown>; headers: Headers }[] = [];
  const f = fixture(async (url, init) => {
    sent.push({
      url: String(url),
      body: JSON.parse(String(init?.body)),
      headers: new Headers(init?.headers),
    });
    return Response.json({ output_text: "answer", usage: { input_tokens: 18, output_tokens: 2 } });
  });
  install(f.store, f.a, "openai-api", keyA);
  install(f.store, f.a, "anthropic-api", keyAlt);
  const messages = [{ role: "system", content: "Answer briefly" }, ...msg];
  const task = createTaskSpec(messages.map((m) => m.content).join("\n"), { config: f.cfg });
  const ranked = optimizeRoute(
    {
      stepId: "text",
      taskIntent: task.intent,
      domains: task.domains,
      riskLevel: task.riskLevel,
      qualityFloor: task.qualityFloor,
      expectedInputTokens: estimateTokens(JSON.stringify(messages)),
      expectedOutputTokens: 16,
      requiredTools: [],
    },
    {
      models: f.cfg.providers.flatMap((p) => p.models),
      agents: [],
      skills: [],
      discoveredAt: "now",
    },
    f.cfg,
  );
  const result = (await (
    await f.req(f.ak.token, "POST", "/chat/completions", {
      messages,
      model: "auto",
      max_completion_tokens: 16,
    })
  ).json()) as Completion;
  expect(result.model).toBe(`${ranked.primary.provider}/${ranked.primary.model}`);
  expect(sent[0]?.body.input).toEqual(messages);
  expect(sent[0]?.body.store).toBe(false);
  expect(sent[0]?.headers.get("authorization")).toBe(`Bearer ${keyA}`);
  expect(result.usage?.total_tokens).toBe(20);
  const record = (await (await f.req(f.ak.token, "GET", `/usage/${result.id}`)).json()) as Detail;
  expect(record.attempts[0]?.effort).toBe(ranked.primary.effort);
  expect(JSON.stringify(record)).not.toContain("Answer briefly");
});
test("failed and partial counters remain attributed to the original model on authorized fallback", async () => {
  const f = fixture(async (url, init) => {
    const body = JSON.parse(String(init?.body));
    if (String(url).endsWith("/responses"))
      return Response.json(
        { error: { message: "temporary" }, usage: { input_tokens: 7 } },
        { status: 503 },
      );
    expect(new Headers(init?.headers).get("x-api-key")).toBe(keyAlt);
    expect(body.system).toEqual([{ type: "text", text: "Answer briefly" }]);
    return Response.json({
      content: [{ type: "text", text: "ok" }],
      usage: {
        input_tokens: 12,
        cache_read_input_tokens: 3,
        cache_creation_input_tokens: 2,
        output_tokens: 4,
      },
    });
  });
  install(f.store, f.a, "openai-api", keyA);
  install(f.store, f.a, "anthropic-api", keyAlt);
  const res = (await (
    await f.req(f.ak.token, "POST", "/chat/completions", {
      messages: [{ role: "developer", content: "Answer briefly" }, ...msg],
      model: "auto",
      max_tokens: 16,
    })
  ).json()) as Completion;
  expect(res.usage).toMatchObject({ prompt_tokens: 17, completion_tokens: 4 });
  const usage = (await (await f.req(f.ak.token, "GET", "/usage")).json()) as Usage;
  expect(usage.totals).toMatchObject({
    reported_input_tokens: 24,
    reported_output_tokens: 4,
    unknown_usage_attempts: 1,
    retries: 1,
  });
  expect(usage.by_primary_route[0]?.tokens_per_completed).toBeNull();
  expect(usage.by_primary_route[0]?.orchestration_model_tokens).toBe(0);
  const row = (await (await f.req(f.ak.token, "GET", `/usage/${res.id}`)).json()) as Detail;
  expect(row.attempts[0]).toMatchObject({ input: 7, output: null, state: "transient" });
  expect(row.attempts[1]).toMatchObject({ input: 17, output: 4, cache_read: 3, cache_write: 2 });
});
test("unknown usage is kept unknown and an exhausted reservation prevents a paid fallback", async () => {
  let calls = 0,
    fail = false;
  const f = fixture(async () => {
    calls++;
    return fail
      ? Response.json({ error: { message: "temporary" } }, { status: 503 })
      : Response.json({ output_text: "ok" });
  });
  install(f.store, f.a, "openai-api", keyA);
  install(f.store, f.a, "anthropic-api", keyAlt);
  expect(((await (await f.text(f.ak.token)).json()) as Completion).usage).toBeUndefined();
  f.cfg.budget.maxOutputTokens = 16;
  fail = true;
  const res = await f.text(f.ak.token);
  expect(res.status).toBe(422);
  expect(calls).toBe(2);
  const usage = (await (await f.req(f.ak.token, "GET", "/usage")).json()) as Usage;
  expect(usage.totals.unknown_usage_attempts).toBe(2);
  expect(usage.totals.unknown_cost_attempts).toBe(2);
});
test("input options, tools, team selectors, unknown regions and unauthorized models fail before dispatch", async () => {
  let calls = 0;
  const f = fixture(async () => {
    calls++;
    throw Error("unexpected dispatch");
  });
  install(f.store, f.a, "openai-api", keyA);
  for (const extra of [
    { stream: true },
    { store: true },
    { tools: [] },
    { n: 2 },
    { team: "beta" },
    { base_url: "elsewhere" },
    { max_tokens: 300 },
  ])
    expect(
      (
        await f.req(f.ak.token, "POST", "/chat/completions", {
          model: "auto",
          messages: msg,
          ...extra,
        })
      ).status,
    ).toBe(400);
  expect(() =>
    parseText({ model: "auto", messages: [...msg, { role: "system", content: "late" }] }, 32),
  ).toThrow();
  expect((await f.text(f.ak.token, "different-model")).status).toBe(404);
  f.store.updateTeam("alpha", { ...policy, regions: ["eu"] });
  expect(
    ((await (await f.req(f.ak.token, "GET", "/models")).json()) as { data: unknown[] }).data,
  ).toEqual([]);
  expect((await f.text(f.ak.token)).status).toBe(404);
  expect(calls).toBe(0);
});
function route(): RouteDecision {
  return {
    provider: "openai-api",
    model: "text",
    effort: "economy",
    tools: [],
    skills: [],
    expectedCostUsd: 0.01,
    expectedQuality: 0.9,
    expectedLatencyMs: 5,
    reason: "test",
  };
}
const reserve = { input: 12, output: 4, cost: 0.01 };
test("two workers enforce the shared concurrency ceiling, one half-open probe and credential generations", async () => {
  const f = fixture(),
    other = new GatewayStore(f.dir, f.key);
  remove.push(() => other.close());
  f.store.updateTeam("alpha", { ...policy, concurrency: 1 });
  install(f.store, f.a, "openai-api", keyA);
  const run = f.store.admit(f.a, 2000);
  expect(() => other.admit(f.a, 2000)).toThrow("team_concurrency_limit");
  f.store.admit(f.b, 2000);
  const d = f.store.dispatch(f.a, run.id, 1, route(), "local", reserve);
  if (!d) throw Error("no route");
  const circuit = { threshold: 1, cooldownMs: 25 };
  f.store.settle(d, "transient", undefined, circuit);
  expect(other.available(f.a).has("openai-api/text")).toBe(false);
  await Bun.sleep(32);
  expect(other.dispatch(f.a, run.id, 2, route(), "local", reserve)).toBeDefined();
  expect(f.store.dispatch(f.a, run.id, 3, route(), "local", reserve)).toBeUndefined();
  install(f.store, f.a, "openai-api", "new-test-key");
  expect(other.dispatch(f.a, run.id, 3, route(), "local", reserve)?.key).toBe("new-test-key");
});
test("after an overdue dispatch, a new worker exposes unknown consumption and frees the tenant's capacity", async () => {
  const f = fixture();
  install(f.store, f.a, "openai-api", keyA);
  f.store.updateTeam("alpha", { ...policy, concurrency: 1 });
  const run = f.store.admit(f.a, 40);
  expect(f.store.dispatch(f.a, run.id, 1, route(), "local", reserve)).toBeDefined();
  await Bun.sleep(50);
  const worker = new GatewayStore(f.dir, f.key);
  remove.push(() => worker.close());
  const report = worker.usage(f.a, 1000, 10);
  expect(report.totals.unknown_usage_attempts).toBe(1);
  expect(report.requests[0]?.state).toBe("interrupted");
  expect(() => worker.admit(f.a, 4000)).not.toThrow();
});
test("pagination is local to the tenant and exposing a request never exposes a different team's answer", async () => {
  const f = fixture();
  install(f.store, f.a, "openai-api", keyA);
  install(f.store, f.b, "openai-api", keyB);
  for (const t of [f.ak.token, f.bk.token, f.bk.token, f.ak.token]) await f.text(t);
  const page = (await (await f.req(f.ak.token, "GET", "/usage?limit=1")).json()) as Usage;
  expect(page.next_before).toBe(2);
  const next = (await (await f.req(f.ak.token, "GET", "/usage?limit=1&before=2")).json()) as Usage;
  expect(next.requests[0]?.cursor).toBe(1);
  expect(next.next_before).toBeNull();
  expect((await f.req(f.bk.token, "GET", `/usage/${next.requests[0]?.id}`)).status).toBe(404);
});
test("database and vault identity survive reopening, wrong masters and publicly readable files are rejected", () => {
  const f = fixture();
  install(f.store, f.a, "openai-api", keyA);
  const two = new GatewayStore(f.dir, f.key);
  remove.push(() => two.close());
  expect(two.authenticate(f.ak.token)).toEqual(f.a);
  const wrong = join(f.dir, "..", "wrong");
  writeFileSync(wrong, Buffer.alloc(32, 7), { mode: 0o600 });
  expect(() => new GatewayStore(f.dir, wrong)).toThrow(/do not match/);
  chmodSync(f.key, 0o644);
  expect(() => new GatewayStore(f.dir, f.key)).toThrow(/private/);
  for (const name of ["gateway.sqlite", "gateway.sqlite-wal"]) {
    const data = readFileSync(join(f.dir, name));
    expect(data.includes(keyA)).toBe(false);
    expect(data.includes(f.ak.token)).toBe(false);
  }
  const sub = join(f.dir, "nested");
  mkdirSync(sub, { mode: 0o700 });
  expect(() => new GatewayStore(sub, join(sub, "master"), true)).toThrow(/outside/);
});
test("revoked access keys cannot complete management transactions using an earlier principal", () => {
  const f = fixture(),
    other = new GatewayStore(f.dir, f.key);
  remove.push(() => other.close());
  other.revoke("alpha", f.a.id);
  for (const op of [
    () => install(f.store, f.a, "openai-api", keyA),
    () => f.store.issueFor(f.a, "client"),
    () => f.store.dropCredential(f.a, "openai-api"),
    () => f.store.revokeFor(f.a, f.b.id),
  ])
    expect(op).toThrow("invalid_access_key");
  expect(() => f.store.policy({ ...f.b, team: "alpha" } as Principal)).toThrow();
});

test("catalog enrollment intersects the team's grants with the provider listing and preserves the previous key on failure", async () => {
  const wire: string[] = [];
  const f = fixture(async (url, init) => {
    const auth = new Headers(init?.headers).get("authorization");
    wire.push(String(url));
    if (auth === "Bearer rejected-test")
      return Response.json({ error: { message: "key denied" } }, { status: 401 });
    return Response.json({ data: [{ id: "text" }, { id: "ungranted" }] });
  });
  let res = await f.req(f.ak.token, "PUT", "/credentials/openai-api", { api_key: keyA });
  expect(await res.json()).toMatchObject({ source: "provider-listed", models: ["text"] });
  const catalog = (await (await f.req(f.ak.token, "GET", "/models")).json()) as {
    data: { id: string; availability: string }[];
  };
  expect(catalog.data.map((m) => [m.id, m.availability])).toEqual([
    ["openai-api/text", "provider-listed"],
  ]);
  res = await f.req(f.ak.token, "PUT", "/credentials/openai-api", { api_key: "rejected-test" });
  expect(res.status).toBe(422);
  expect(f.store.available(f.a).has("openai-api/text")).toBe(true);
  const before = wire.length;
  f.store.updateTeam("alpha", { ...policy, regions: ["eu"] });
  expect(
    (await f.req(f.ak.token, "PUT", "/credentials/openai-api", { api_key: keyB })).status,
  ).toBe(403);
  expect(wire.length).toBe(before);
});
test("a slow catalog verification cannot supersede a newer credential generation", async () => {
  let started: () => void = () => {},
    answer: () => void = () => {};
  const begin = new Promise<void>((ok) => {
      started = ok;
    }),
    wait = new Promise<void>((ok) => {
      answer = ok;
    });
  const f = fixture(async () => {
    started();
    await wait;
    return Response.json({ data: [{ id: "text" }] });
  });
  install(f.store, f.a, "openai-api", keyA);
  const older = f.req(f.ak.token, "PUT", "/credentials/openai-api", { api_key: "earlier-request" });
  await begin;
  const newer = install(f.store, f.a, "openai-api", "newer-request");
  answer();
  expect((await older).status).toBe(409);
  expect(f.store.registration(f.a, "openai-api", "local").version).toBe(newer.version);
});
test("revoking a model grant after ranking prevents its dispatch even with a matching team key", () => {
  const f = fixture(),
    d = route();
  install(f.store, f.a, "openai-api", keyA);
  const run = f.store.admit(f.a, 4000);
  const updated = { ...policy, models: ["openai-api/different"] };
  f.store.updateTeam("alpha", updated);
  expect(f.store.dispatch(f.a, run.id, 1, d, "local", reserve)).toBeUndefined();
  f.store.updateTeam("alpha", policy);
  d.model = "not-enrolled";
  expect(f.store.dispatch(f.a, run.id, 1, d, "local", reserve)).toBeUndefined();
  expect(f.store.detail(f.a, run.id).attempts).toHaveLength(0);
});

test("team gateway checks the declared JSON envelope and accounts for rejected generations", async () => {
  let output = "not json";
  const f = fixture(async () =>
    Response.json({ output_text: output, usage: { input_tokens: 12, output_tokens: 3 } }),
  );
  install(f.store, f.a, "openai-api", keyA);
  const data = {
    model: "openai-api/text",
    messages: [
      {
        role: "user",
        content: "Return JSON inside <result> and </result>. Use only the supplied data.",
      },
    ],
    max_tokens: 16,
  };
  expect((await f.req(f.ak.token, "POST", "/chat/completions", data)).status).toBe(502);
  output = "```json\n{}\n```";
  const ok = await f.req(f.ak.token, "POST", "/chat/completions", data);
  expect(ok.status).toBe(200);
  expect(await ok.json()).toMatchObject({
    super_router: { verification: "format-only" },
    choices: [{ message: { content: "<result>{}</result>" } }],
  });
  expect(f.store.usage(f.a, Number.MAX_SAFE_INTEGER, 10).totals.attempts).toBe(2);
});

test("granted input lookup verifies exact contents without inference and remains isolated", async () => {
  const f = fixture(async () => {
    throw Error("Unexpected provider call");
  });
  f.store.updateTeam("alpha", { ...policy, readInput: true });
  const body = {
    operation: "read-input",
    name: "subject",
    inputs: { subject: "value\n", other: "private" },
  };
  expect((await f.req(f.bk.token, "POST", "/tasks", body)).status).toBe(403);
  const result = await f.req(f.ak.token, "POST", "/tasks", body);
  expect(result.status).toBe(200);
  const id = result.headers.get("x-request-id");
  expect(await result.json()).toMatchObject({
    output: "value\n",
    verification: "exact-input",
    usage: { total_tokens: 0, provider_calls: 0 },
  });
  expect(f.store.detail(f.a, id ?? "").attempts).toHaveLength(0);
  expect((await f.req(f.ak.token, "POST", "/tasks", { ...body, name: "toString" })).status).toBe(
    400,
  );
});
test("only a granted team's agent reaches the model and revocation prevents release", async () => {
  const agent = { id: "editor", instructions: "Use short paragraphs." };
  let revoke = false,
    calls = 0;
  const f = fixture(async (_url, init) => {
    calls++;
    const input = JSON.parse(String(init?.body)).input;
    expect(input[0].role).toBe("system");
    expect(input[0].content).toBe(agent.instructions);
    if (revoke) f.store.updateTeam("alpha", policy);
    return Response.json({ output_text: "ok", usage: { input_tokens: 36, output_tokens: 1 } });
  });
  f.store.updateTeam("alpha", { ...policy, agents: [agent] });
  install(f.store, f.a, "openai-api", keyA);
  const data = {
    model: "openai-api/text",
    messages: msg,
    max_tokens: 16,
    super_router_agent: "editor",
  };
  expect((await f.req(f.bk.token, "POST", "/chat/completions", data)).status).toBe(403);
  const ok = await f.req(f.ak.token, "POST", "/chat/completions", data);
  expect(ok.status).toBe(200);
  expect(await ok.json()).toMatchObject({ super_router: { agent: "editor" } });
  revoke = true;
  expect((await f.req(f.ak.token, "POST", "/chat/completions", data)).status).toBe(403);
  expect(calls).toBe(2);
});

test("independent exact-text evidence stays on the gateway and rejected attempts are charged", async () => {
  let text = "wrong";
  const f = fixture(async (_url, init) => {
    expect(String(init?.body)).not.toContain("expected deliverable");
    return Response.json({ output_text: text, usage: { input_tokens: 9, output_tokens: 3 } });
  });
  install(f.store, f.a, "openai-api", keyA);
  const data = {
    model: "auto",
    messages: msg,
    max_tokens: 16,
    super_router_expected_text: "expected deliverable",
  };
  expect((await f.req(f.ak.token, "POST", "/chat/completions", data)).status).toBe(502);
  text = "expected deliverable";
  const ok = await f.req(f.ak.token, "POST", "/chat/completions", data);
  expect(ok.status).toBe(200);
  expect(await ok.json()).toMatchObject({ super_router: { verification: "exact-text" } });
  expect(f.store.usage(f.a, Number.MAX_SAFE_INTEGER, 5).totals.attempts).toBe(2);
});
