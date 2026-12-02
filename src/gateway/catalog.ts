import {
  type FetchLike,
  HttpJsonClient,
  HttpProviderError,
  normalizeApiBaseUrl,
} from "../adapters/http-client.ts";
import type { RouterConfig } from "../contracts.ts";
import { GatewayError, type GatewayProvider, type Principal } from "./credentials.ts";
import type { GatewayStore } from "./store.ts";
import { acceptFields, grantedModels, object } from "./text.ts";

// Provider listings can be broader than a team's grants. Only store the configured intersection.
export async function enroll(
  store: GatewayStore,
  p: Principal,
  id: GatewayProvider,
  config: RouterConfig,
  input: Record<string, unknown>,
  signal: AbortSignal,
  fetch?: FetchLike,
) {
  acceptFields(input, ["api_key", "models"]);
  const key = input.api_key;
  if (typeof key !== "string" || !/^[\x21-\x7E]{8,4096}$/u.test(key))
    throw new GatewayError(400, "invalid_provider_key");
  const provider = config.providers.find(
    (v) => v.id === id && v.enabled && v.transport === "http" && v.billingMode === "metered",
  );
  if (!provider?.baseUrl) throw new GatewayError(403, "provider_not_granted");
  const region = provider.region ?? "unknown",
    start = store.registration(p, id, region);
  const configured = grantedModels(config, start.policy)
    .filter((m) => m.provider === id)
    .map((m) => m.model);
  if (!configured.length) throw new GatewayError(403, "provider_not_granted");
  if (input.models !== undefined) {
    if (
      !Array.isArray(input.models) ||
      !input.models.length ||
      input.models.length > 256 ||
      !input.models.every((v: unknown) => typeof v === "string" && configured.includes(v))
    )
      throw new GatewayError(400, "invalid_model_scope");
    return store.putCredential(
      p,
      id,
      key,
      [...new Set<string>(input.models)],
      "team-declared",
      region,
      start.version,
    );
  }
  const client = new HttpJsonClient({ maxResponseBytes: 1024 * 1024, ...(fetch ? { fetch } : {}) });
  const url = new URL(`${normalizeApiBaseUrl(provider.baseUrl)}/v1/models`);
  const available = new Set<string>(),
    cursors = new Set<string>(),
    deadline = Date.now() + Math.min(15000, config.budget.maxDurationMs);
  const headers: Record<string, string> =
    id === "openai-api"
      ? { authorization: `Bearer ${key}` }
      : { "x-api-key": key, "anthropic-version": "2023-06-01" };
  if (id === "anthropic-api") url.searchParams.set("limit", "100");
  for (let page = 0; page < 16; page++) {
    if (store.registration(p, id, region).version !== start.version)
      throw new GatewayError(409, "credential_changed");
    if (signal.aborted || Date.now() >= deadline)
      throw new GatewayError(503, "catalog_unavailable");
    let response: unknown;
    try {
      response = (
        await client.getJson(url.href, {
          headers,
          timeoutMs: deadline - Date.now(),
          signal,
          secrets: [key],
        })
      ).data;
    } catch (err) {
      if (err instanceof HttpProviderError && (err.status === 401 || err.status === 403))
        throw new GatewayError(422, "provider_catalog_access_denied");
      throw new GatewayError(503, "catalog_unavailable");
    }
    if (
      !response ||
      typeof response !== "object" ||
      !("data" in response) ||
      !Array.isArray(response.data)
    )
      throw new GatewayError(502, "invalid_provider_catalog");
    for (const entry of response.data) {
      if (
        entry &&
        typeof entry === "object" &&
        typeof entry.id === "string" &&
        configured.includes(entry.id)
      )
        available.add(entry.id);
    }
    const record = object(response);
    if (
      id !== "anthropic-api" ||
      record.has_more !== true ||
      available.size === configured.length
    ) {
      return store.putCredential(
        p,
        id,
        key,
        [...available],
        "provider-listed",
        region,
        start.version,
      );
    }
    if (
      typeof record.last_id !== "string" ||
      record.last_id.length > 256 ||
      cursors.has(record.last_id)
    )
      throw new GatewayError(502, "invalid_provider_catalog");
    cursors.add(record.last_id);
    url.searchParams.set("after_id", record.last_id);
  }
  throw new GatewayError(503, "catalog_page_limit");
}
