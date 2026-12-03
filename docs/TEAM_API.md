# Super Router team API

Each team has its own gateway access tokens, provider keys, eligible models, rate limits and usage history. Calls use that team's provider account. Operators configure trusted HTTPS endpoints, grants, regions, model capabilities and cost estimates. The incumbent `legacy` selector ranks the eligible text routes, including fallbacks, within the request's budgets. The API and the CLI share the HTTP adapters listed below.

## Supported providers

| Route ID for the grant and credential | Account issuing the key | Example upstream model |
| --- | --- | --- |
| `openai-api` | OpenAI Platform | `gpt-5` |
| `anthropic-api` | Anthropic Console | `claude-sonnet-5` |
| `gemini-api` | Google AI Studio / Gemini API | `gemini-3.5-flash` |
| `mistral-api` | Mistral AI Studio | `mistral-small-2603` |
| `qwen-api` | Alibaba Cloud Model Studio (DashScope) | `qwen3.7-plus` |
| `kimi-api` | Moonshot AI / Kimi API Platform | `kimi-k3` |
| `openrouter-api` | OpenRouter | `mistralai/mistral-small-2603` |
| `local-api` | Operator of a self-hosted HTTPS Chat Completions server | `qwen-local` (operator-defined alias) |
| `deepseek-api` | DeepSeek Platform | `deepseek-flash` |
| `xai-api` | xAI | `grok-4.6` |
| `groq-api` | GroqCloud | `openai/gpt-oss-120b` |
| `bedrock-api` | Amazon Bedrock API key, regional Mantle endpoint | `openai.gpt-oss-20b` |
| `azure-api` | Azure OpenAI v1 resource key | Operator's deployment name |
| `vertex-api` | Google Cloud OAuth access token | `google/gemini-3.5-flash` |
| `ollama-api` | Key-enforcing HTTPS proxy in front of Ollama | `llama3.2` |
| `vllm-api` | Key-enforcing HTTPS vLLM installation | Operator's served model name |
| `litellm-api` | LiteLLM Proxy team virtual key | Operator's model alias |

For a direct route, the team enrolls the vendor's key with Super Router. For example, a task routed to `gemini-api` goes from Super Router to Google using that team's key. OpenRouter and LiteLLM are competing gateways. A team that already uses either can enroll its gateway credential and authorize it as an optional route. Meta Llama can run on Ollama or vLLM, or through a hosted route such as `openrouter-api/meta-llama/llama-3.3-70b-instruct`. Self-hosted entries require HTTPS and a server or reverse proxy that actually enforces the key. Standalone Ollama on localhost typically accepts requests without authentication.

### Configure the catalog and team grants

1. The operator sets trusted HTTPS endpoints and eligible model IDs in [the example catalog](../examples/team-api.config.json). OpenAI Responses and Anthropic Messages use the origin. Chat Completions integrations take the full API root, including the version or compatibility prefix. Enable a self-hosted or cloud deployment only after setting its actual hostname, model name, region, prices and access controls.
2. The operator grants a team the provider IDs and optionally qualified model IDs using `team-create` or `team-policy`. To use different resources, regions or projects on one gateway, configure a named instance for each, e.g. `azure-api--alpha` and `azure-api--beta`. Copy the provider entry, set its `id` and every `models[].provider` to that instance ID, and use its specific `baseUrl`. Grants and credentials use the full instance ID. This also works for Alibaba workspace-specific URLs, Vertex projects and independently hosted servers.
3. The team administrator sends a provider credential to the gateway using the endpoint below. For Azure and Vertex, include `models` explicitly with the deployment names or project model IDs. These entries are marked `team-declared`. For Vertex, enroll a Google Cloud OAuth access token and replace it before expiry. The current adapter accepts tokens supplied by the team; it does not issue or refresh them. For Bedrock, use the Mantle API key and model-specific regional prefix. For Alibaba, match the base URL to the key's region and workspace. OpenRouter uses its account-filtered model listing. Gemini uses Google’s paginated model catalog and keeps entries that support text generation.
4. A team client uses its gateway token and `model="auto"` or a qualified `provider/model`. The operators' route policy and the team's grants apply on every attempt. The gateway encrypts provider keys in per-team storage. The environment variable names in the example apply to standalone CLI use. The API uses the credential enrolled by the requesting team.

The catalog contains initial quality, latency and price estimates. The common text profile uses the model's default thinking settings and the requested output limit. Align estimates with the team's agreement, deployment and cache rates before economic comparisons. Local examples assume zero external token charges. Hosting and electricity require separate accounting. New model and provider entries have no validated savings figure.

See the vendor references for [Gemini](https://ai.google.dev/gemini-api/docs/openai), [Mistral](https://docs.mistral.ai/api), [Alibaba](https://www.alibabacloud.com/help/en/model-studio/compatibility-of-openai-with-dashscope), [Kimi](https://platform.kimi.ai/docs/api/chat), [DeepSeek](https://api-docs.deepseek.com/quick_start/pricing/), [xAI](https://docs.x.ai/developers/rest-api-reference/inference/chat) and [Groq](https://console.groq.com/docs/models). Cloud endpoints and hosted options are documented by [Google Cloud](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/start/openai), [Amazon](https://docs.aws.amazon.com/bedrock/latest/userguide/inference-chat-completions.html), [Microsoft](https://learn.microsoft.com/en-us/rest/api/microsoft-foundry/azureopenai/models), [OpenRouter](https://openrouter.ai/docs/client-sdks/typescript/api-reference/models/models), [LiteLLM](https://docs.litellm.ai/docs/proxy/virtual_keys), [Ollama](https://docs.ollama.com/api/openai-compatibility) and [vLLM](https://docs.vllm.ai/en/stable/serving/openai_compatible_server/).

## Start the service

From a reviewed checkout, install Bun (tested with 1.3.14). For this example, run the following in a private operator shell. Initialization creates an owner-only SQLite directory and an independent 32-byte encryption key. Preserve the database and the matching key in your recovery procedure.

```sh
bun install --frozen-lockfile
bun run build
umask 077
private="${XDG_STATE_HOME:-$HOME/.local/state}/super-router"
mkdir -p "$private/keys"
gateway() { bun ./bin/super-router-api.js "$@" --state "$private/state" --key-file "$private/keys/master"; }
gateway init
gateway team-create --team alpha --providers openai-api,anthropic-api,gemini-api,mistral-api,qwen-api,kimi-api,deepseek-api,xai-api,groq-api --rpm 60 --concurrency 4 > "$private/alpha-admin.json"
gateway team-create --team beta --providers openai-api --rpm 30 --concurrency 2 > "$private/beta-admin.json"
gateway serve --config "$PWD/examples/team-api.config.json" --port 8787
```

Keep the private directory outside any versioned or shared workspace. Set `private` to an absolute location on a private volume when using this service beyond a local test. Serve listens on `127.0.0.1`. For remote clients, terminate TLS at an authenticated operator-controlled host and forward to the loopback listener. The included catalog uses example model IDs, rate estimates and capabilities. Align them with the account, region and current vendor agreement before enabling that route. A provider with region `unknown` is excluded when a team requires a named region.

The owner can update a team's full grant with `team-policy`, using the same flags as `team-create`. `--models` takes comma-separated `provider/model` IDs and `--regions` takes comma-separated endpoint regions. Omitting either list allows all within the selected providers. `issue-admin --team ID` issues a recovery token. `revoke --team ID --id KEY_ID` removes a gateway key. New gateway tokens are returned once.

## Enroll a provider and issue a client token

Deliver each bootstrap token privately to that team's administrator. Run this Python 3 example as the team administrator in a separate terminal. It prompts privately for the bootstrap token and the team's provider key. The server ordinarily queries the provider's model listing with the supplied key and retains the intersection with the operator's grant. A failed verification leaves the prior key active.

```python
import getpass, json, os
from urllib.request import Request, urlopen

base = "http://127.0.0.1:8787/v1"
admin = getpass.getpass("Team gateway admin token: ")

def call(method, path, body):
    request = Request(base + path, method=method, data=json.dumps(body).encode(),
                      headers={"Authorization": "Bearer " + admin, "Content-Type": "application/json"})
    with urlopen(request, timeout=30) as response:
        return json.load(response)

provider = input("Provider ID (e.g. gemini-api): ").strip()
provider_key = getpass.getpass("Key issued to this team by that provider: ")
payload = {"api_key": provider_key}
if provider.split("--", 1)[0] in {"azure-api", "vertex-api"}:
    payload["models"] = [s.strip() for s in input("Deployment or model IDs, comma-separated: ").split(",")]
scoped = call("PUT", "/credentials/" + provider, payload)
print("Enrolled models:", scoped["models"])
client = call("POST", "/access-keys", {"role": "client"})
keys = os.path.expanduser("~/.config/super-router")
os.makedirs(keys, mode=0o700, exist_ok=True)
key_path = os.path.join(keys, "client.json")
with open(os.open(key_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as key_file:
    json.dump(client, key_file)
```

For a key restricted to inference, an administrator can explicitly provide `{"api_key":"…","models":["model-id"]}`. The model listing identifies these as `team-declared`; discovered permissions appear as `provider-listed`. Submit the key again to refresh the listing or rotate it. Concurrent credential updates return HTTP 409 when the generation inspected by one writer has changed. `DELETE /v1/credentials/{provider}` revokes only that team's provider credential. To revoke a gateway token independently, use `DELETE /v1/access-keys/{id}`.

## Send text and read usage

Install the official OpenAI Python client in the client environment. The acceptance run used version 1.109.1. The client token grants text generation, model discovery and usage lookup for its own team. A separate team admin token is required to change credentials.

```python
import json, os
from openai import OpenAI
from urllib.request import Request, urlopen

with open(os.path.expanduser("~/.config/super-router/client.json")) as key_file:
    token = json.load(key_file)["token"]
base = "http://127.0.0.1:8787/v1"
with OpenAI(base_url=base, api_key=token, max_retries=0) as client:
    print([model.id for model in client.models.list()])
    result = client.chat.completions.create(
        model="auto", messages=[{"role": "user", "content": "What is two plus two?"}],
        max_completion_tokens=64,
    )
    print(result.id, result.model, result.choices[0].message.content)
request = Request(base + "/usage/" + result.id, headers={"Authorization": "Bearer " + token})
with urlopen(request) as response:
    print(json.load(response))
```

| Endpoint | Access | Behavior |
| --- | --- | --- |
| `GET /v1/models` | Client or admin | Lists eligible models, availability source, region, context and output limits. |
| `POST /v1/chat/completions` | Client or admin | Returns one text answer. Use `auto` for eligible fallback, or a qualified `provider/model` to pin a route. |
| `GET /v1/usage` | Client or admin | Returns team-wide totals and a page of requests. Use `limit` 1–100 and the returned `next_before` as `before`. |
| `GET /v1/usage/{id}` | Client or admin | Returns this team's attempt-by-attempt accounting. An unknown or foreign ID returns 404. |
| `PUT` or `DELETE /v1/credentials/{provider}` | Admin | Enroll, rotate or revoke that team's provider key. |
| `POST /v1/access-keys` or `DELETE /v1/access-keys/{id}` | Admin | Issue a team token or revoke it by its public ID. |

The payload supports up to 128 text messages and 256 KiB of JSON. System and developer messages precede the first user message. Choose one of `max_tokens` and `max_completion_tokens`. Optional `n`, `stream` and `store` support `1`, `false` and `false`, respectively. Model and policy grants, account entitlements and budgets apply before dispatch and on every fallback. An invalid token returns 401. Team rate or concurrency limits return 429. A temporary provider failure opens a circuit scoped to its team and credential generation. After cooldown, one trial request tests recovery. [OpenAPI contract](team-api.openapi.json)

## Interpret the ledger

The gateway stores request IDs, model, effort, estimates, attempts, credential generation, timings and native usage counters. It keeps the text of prompts and responses in request memory only. It does not enable local project memory, tools or project result caching for shared requests. Provider keys are encrypted with AES-256-GCM and associated with their team, provider and generation. Gateway tokens are stored as keyed digests. Provider endpoints come from operator configuration.

Completion `usage` covers the final successful attempt when both native counters are available. The team's ledger includes all dispatched attempts, including retries, reported partial counts and work that finished after revocation. In that last case the gateway withholds the response but settles the original team's usage. A missing counter is recorded as unknown. Estimates and token reservations are reported separately. Costs calculated from configured prices are identified as `catalog`. `by_primary_route` reports tokens and cost per completed text request only when their respective inputs are complete. External task acceptance and provider invoices require their own evidence. [Acceptance protocol and measured result](TEAM_API_ACCEPTANCE.md)

### Submitting from the CLI

Set `SUPER_ROUTER_GATEWAY_URL` to the gateway base URL ending in `/v1` and supply the team's access token via `SUPER_ROUTER_TEAM_KEY`. Run `super-router submit --json "Your task"`. This path uses the same authenticated request, rate limits, provider credentials, model grants, verification and usage ledger as HTTP clients. The local `run` command uses the explicitly trusted workspace and its own capability catalog. A team chat request carries role-preserving messages and authorizes text inference. Repository tools require a trusted workspace.

The shared planner scopes capabilities before selecting a model, provider, effort and fallback. A supplied-data JSON response can use a single tool-free step. Whole, valid JSON in a single Markdown fence can be unwrapped locally. The API identifies format verification in `super_router.verification`. Local callers can supply an independent reviewer for semantic acceptance.

Single-stage plans emit a route-specific `economicKey`. Trusted provider catalogs can attach `economicEvidence` to a model. Each record includes its key, the SHA-256 digest of the paired evaluation cohort, total tasks, externally accepted tasks, total tokens and the four disjoint USD totals `preparationUsd`, `executionUsd`, `verificationUsd` and `recoveryUsd`. Include unsuccessful attempts in these totals. Use observed marginal prices consistently for the cohort. Keys cover the scoped catalog, execution/verification policy, budget and input/output size bands. A qualified challenger with equal or better measured acceptance can replace the incumbent on lower total USD per accepted task, with measured tokens as the tie-breaker. Without matched observations the configured cost and quality policy selects the route. Each multi-stage plan retains its verification and recovery budgets. Published reduction percentages require separate external evaluation.

An operator can give one team a catalog of up to four instruction-based agents with `team-policy --agents-file FILE`. The file is an array of objects with `id` and `instructions`. The same optimizer can choose a granted agent if its quality benefit justifies its context. `super-router submit --agent ID TASK` or the optional HTTP field `super_router_agent` requires that specific grant. An instruction change or revocation during inference prevents release. Existing teams default to an empty catalog.

For exact retrieval from caller-supplied text, grant `--grant-read-input` when creating or updating a team. The typed task `POST /v1/tasks` accepts `{"operation":"read-input","name":"subject","inputs":{"subject":"quarterly results"}}`. It returns the exact string, verification status and zero provider tokens. The CLI equivalent is `super-router submit --read-input subject --inputs inputs.json --json`, where the file contains the name-to-text mapping. The CLI sends only the named value to the configured gateway and accepts regular input files up to 256 KiB. The tool reads only the request body on the server. Usage records the team request with zero provider attempts.

An optional `super_router_expected_text` string lets an application supply an exact acceptance criterion. The gateway checks the delivered text after format normalization and keeps the expected string out of the upstream request. A successful exact match reports `exact-text`. A mismatch returns HTTP 502 and records the provider attempt. The CLI can load the criterion with `--expect-file FILE`.
