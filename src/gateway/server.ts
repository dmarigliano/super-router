import type { FetchLike } from "../adapters/http-client.ts";
import type { RouterConfig } from "../contracts.ts";
import { enroll } from "./catalog.ts";
import { GatewayError, providerId } from "./credentials.ts";
import type { CircuitPolicy, GatewayStore } from "./store.ts";
import { acceptFields, availableModels, completeText, object, parseText } from "./text.ts";

const sizeLimit = 256 * 1024;
function json(status: number, value: unknown, headers: Headers) {
  headers.set("content-type", "application/json");
  return new Response(JSON.stringify(value), { status, headers });
}
async function body(req: Request) {
  if (req.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json")
    throw new GatewayError(415, "application_json_required");
  if (Number(req.headers.get("content-length")) > sizeLimit)
    throw new GatewayError(413, "request_too_large");
  const reader = req.body?.getReader();
  if (!reader) throw new GatewayError(400, "missing_body");
  const chunks: Uint8Array[] = [];
  let len = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      len += value.byteLength;
      if (len > sizeLimit) {
        await reader.cancel();
        throw new GatewayError(413, "request_too_large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return object(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))),
    );
  } catch {
    throw new GatewayError(400, "invalid_json_object");
  }
}
function integer(value: string | null, fallback: number, max: number) {
  if (value === null) return fallback;
  const n = Number(value);
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(n) || n < 1 || n > max)
    throw new GatewayError(400, "invalid_pagination");
  return n;
}
export function gatewayHandler(
  store: GatewayStore,
  config: RouterConfig,
  circuit: CircuitPolicy,
  fetch?: FetchLike,
) {
  return async (req: Request) => {
    const url = new URL(req.url),
      path = url.pathname,
      headers = new Headers({
        "cache-control": "no-store",
        vary: "Authorization",
        "x-content-type-options": "nosniff",
      });
    try {
      const auth = req.headers.get("authorization");
      if (!auth?.startsWith("Bearer ")) throw new GatewayError(401, "invalid_access_key");
      const p = store.authenticate(auth.slice(7));
      if (path === "/v1/models" && req.method === "GET") {
        const models = availableModels(store, p, config);
        return json(
          200,
          {
            object: "list",
            data: models.map((m) => ({
              id: `${m.provider}/${m.model}`,
              object: "model",
              created: 0,
              owned_by: m.provider,
              availability: m.availability,
              context_window: m.contextWindow,
              max_output_tokens: m.maxOutputTokens,
              region: config.providers.find((v) => v.id === m.provider)?.region ?? "unknown",
              capabilities: { text: true, streaming: false, tools: false },
            })),
          },
          headers,
        );
      }
      if (path === "/v1/usage" && req.method === "GET") {
        return json(
          200,
          store.usage(
            p,
            integer(
              url.searchParams.get("before"),
              Number.MAX_SAFE_INTEGER,
              Number.MAX_SAFE_INTEGER,
            ),
            integer(url.searchParams.get("limit"), 25, 100),
          ),
          headers,
        );
      }
      const detail = /^\/v1\/usage\/(chatcmpl-[0-9a-f-]{36})$/u.exec(path);
      if (detail?.[1] && req.method === "GET")
        return json(200, store.detail(p, detail[1]), headers);
      const cred = /^\/v1\/credentials\/([a-z0-9-]+)$/u.exec(path);
      if (cred?.[1]) {
        if (p.role !== "admin") throw new GatewayError(403, "admin_required");
        const provider = providerId(cred[1]);
        if (req.method === "PUT") {
          return json(
            200,
            await enroll(store, p, provider, config, await body(req), req.signal, fetch),
            headers,
          );
        }
        if (req.method === "DELETE") {
          store.dropCredential(p, provider);
          return new Response(null, { status: 204, headers });
        }
        throw new GatewayError(405, "method_not_allowed");
      }
      if (path === "/v1/access-keys" && req.method === "POST") {
        if (p.role !== "admin") throw new GatewayError(403, "admin_required");
        const input = await body(req);
        acceptFields(input, ["role"]);
        store.policy(p);
        if (input.role !== undefined && input.role !== "client" && input.role !== "admin")
          throw new GatewayError(400, "invalid_role");
        return json(201, store.issueFor(p, input.role === "admin" ? "admin" : "client"), headers);
      }
      const access = /^\/v1\/access-keys\/([0-9a-f-]{36})$/u.exec(path);
      if (access?.[1] && req.method === "DELETE") {
        if (p.role !== "admin") throw new GatewayError(403, "admin_required");
        const id = access[1];
        if (!store.revokeFor(p, id)) throw new GatewayError(404, "key_not_found");
        return new Response(null, { status: 204, headers });
      }
      if (path === "/v1/tasks" && req.method === "POST") {
        if (!store.policy(p).readInput) throw new GatewayError(403, "tool_not_granted");
        const spec = await body(req);
        acceptFields(spec, ["operation", "name", "inputs"]);
        const inputs = object(spec.inputs);
        if (
          spec.operation !== "read-input" ||
          typeof spec.name !== "string" ||
          Object.values(inputs).some((value) => typeof value !== "string") ||
          !Object.hasOwn(inputs, spec.name) ||
          typeof inputs[spec.name] !== "string"
        )
          throw new GatewayError(400, "invalid_input_selection");
        const run = store.admit(p, config.budget.maxDurationMs);
        headers.set("x-request-id", run.id);
        try {
          if (req.signal.aborted) throw new GatewayError(499, "client_disconnected");
          store.completeInputRead(p, run);
          return json(
            200,
            {
              id: run.id,
              output: inputs[spec.name],
              verification: "exact-input",
              tool: "read-input",
              usage: { total_tokens: 0, provider_calls: 0 },
            },
            headers,
          );
        } catch (error) {
          store.finish(p.team, run.id, "failed", "input_read_failed");
          throw error;
        }
      }
      if (path === "/v1/chat/completions" && req.method === "POST") {
        const input = parseText(await body(req), config.budget.maxOutputTokens);
        const run = store.admit(p, config.budget.maxDurationMs);
        headers.set("x-request-id", run.id);
        try {
          const result = await completeText(
            store,
            p,
            config,
            input,
            run,
            req.signal,
            circuit,
            fetch,
          );
          return json(200, result, headers);
        } catch (err) {
          const code = err instanceof GatewayError ? err.code : "internal_error";
          store.finish(
            p.team,
            run.id,
            code === "client_disconnected" ? "cancelled" : "failed",
            code,
          );
          throw err;
        }
      }
      throw new GatewayError(404, "not_found");
    } catch (err) {
      const e = err instanceof GatewayError ? err : new GatewayError(500, "internal_error");
      if (e.retryAfter) headers.set("retry-after", String(e.retryAfter));
      if (e.status === 401) headers.set("www-authenticate", "Bearer");
      return json(
        e.status,
        {
          error: {
            code: e.code,
            type: e.status >= 500 ? "gateway_error" : "invalid_request_error",
            message: e.code.replaceAll("_", " "),
          },
        },
        headers,
      );
    }
  };
}
