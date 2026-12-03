import {
  type FetchLike,
  HttpJsonClient,
  HttpProviderError,
  normalizeApiBaseUrl,
} from "../adapters/http-client.ts";
import {
  chatProviderKind,
  credentialHeaders,
  isChatProvider,
  requiresDeploymentScope,
} from "../adapters/http-providers.ts";
import { asRecord } from "../adapters/shared.ts";
import type { RouterConfig } from "../contracts.ts";
import { GatewayError, type GatewayProvider, type Principal } from "./credentials.ts";
import type { GatewayStore } from "./store.ts";
import { acceptFields, grantedModels } from "./text.ts";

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
  if (requiresDeploymentScope(id)) throw new GatewayError(400, "model_scope_required");
  const kind = chatProviderKind(id);
  const client = new HttpJsonClient({
    maxResponseBytes: kind === "openrouter-api" ? 16 * 1024 * 1024 : 1024 * 1024,
    ...(fetch ? { fetch } : {}),
  });
  const root = normalizeApiBaseUrl(provider.baseUrl);
  const googleCatalog = kind === "gemini-api" && root.endsWith("/openai");
  const url = googleCatalog
    ? new URL(root.replace(/\/openai$/u, "/models"))
    : new URL(
        `${root}${isChatProvider(id) ? "/models" : "/v1/models"}${kind === "openrouter-api" ? "/user" : ""}`,
      );
  const available = new Set<string>(),
    cursors = new Set<string>(),
    deadline = Date.now() + Math.min(15000, config.budget.maxDurationMs);
  const headers = googleCatalog ? { "x-goog-api-key": key } : credentialHeaders(id, key);
  if (googleCatalog) url.searchParams.set("pageSize", "100");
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
    const record = asRecord(response);
    const entries = googleCatalog ? record?.models : record?.data;
    if (!record || !Array.isArray(entries)) throw new GatewayError(502, "invalid_provider_catalog");
    for (const value of entries) {
      const entry = asRecord(value);
      if (
        googleCatalog &&
        (!Array.isArray(entry?.supportedGenerationMethods) ||
          !entry.supportedGenerationMethods.includes("generateContent"))
      )
        continue;
      const id = googleCatalog ? entry?.name : entry?.id;
      if (typeof id !== "string") continue;
      const name =
        kind === "gemini-api" && !configured.includes(id) ? id.replace(/^models\//u, "") : id;
      if (configured.includes(name)) available.add(name);
    }
    const hasNext = googleCatalog
      ? Boolean(record.nextPageToken)
      : id === "anthropic-api" && record.has_more === true;
    if (!hasNext || available.size === configured.length) {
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
    const cursor = googleCatalog ? record.nextPageToken : record.last_id;
    if (typeof cursor !== "string" || !cursor || cursor.length > 2048 || cursors.has(cursor))
      throw new GatewayError(502, "invalid_provider_catalog");
    cursors.add(cursor);
    url.searchParams.set(googleCatalog ? "pageToken" : "after_id", cursor);
  }
  throw new GatewayError(503, "catalog_page_limit");
}
