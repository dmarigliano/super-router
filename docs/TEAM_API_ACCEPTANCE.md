# Team API acceptance protocol

Run two independent clients against the packaged text API. Provision a different gateway credential and provider test credential for each team, with separate grants. Use the same prompt and model concurrently. Match gateway request IDs, observed credential identities and upstream token receipts to each team's usage. Preserve the Phase 4 legacy ranking on the eligible catalog. Exclude subscription CLIs, project tools, shared memory and exact result caches from this text interface.

Exercise independent gateway-token revocation, provider-key rotation, locally removed and upstream-rejected keys, retained usage history, foreign request lookup, permitted same-team fallback, denied fallback, regional restrictions, a calls-per-minute limit and a temporary circuit with a successful recovery probe. Reopen the service with its private database and key file. Check the SQLite files and the service log for the generated secrets. Use real inference for successful calls and label injected upstream failures separately. Report unknown usage separately from reported counts and from reservations. Commercial billing statements and the expanded economic benchmark are outside this acceptance experiment.


## Measured on 2 December 2026

Two independent official OpenAI Python SDK clients (1.109.1) called the compiled gateway. Three separately authenticated llama.cpp processes held the primary accounts for Alpha and Beta and Alpha's alternative account. Each process ran Qwen2.5-0.5B-Instruct Q4_K_M with its own prompt cache. A TLS observer routed each request by the actual presented key, recorded its fingerprint and correlation ID and captured upstream usage. Cross-account probes returned three native 401 responses. Account catalog reads, probes and chat dispatches have separate counters.

| Team | SDK requests | Admitted | Provider dispatches | Answers delivered | Input tokens reported | Output tokens reported | Attempts with unknown usage |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Alpha | 13 | 13 | 11 | 7 | 336 | 16 | 3 |
| Beta | 12 | 9 | 8 | 5 | 252 | 12 | 2 |

The two identical requests overlapped by 98.119 ms on the provider side. Both returned the expected digit and individually reported 42 input and 2 output tokens. All 12 delivered answers passed the same external arithmetic check. Two more inferences completed after an access key was revoked or a provider key rotated. The gateway withheld both answers and attributed their native usage to the originating teams. The 19 dispatches include four deliberately injected HTTP 503 responses and one native HTTP 401 with no token receipt. The 616 reported tokens cover the other 14 dispatches. Seven model-list requests included one rejected enrollment. The trial ran on local hardware; commercial invoices and cost savings require separate evidence.

The protocol verified the permitted Alpha fallback to the Anthropic Messages adapter, a denied foreign fallback, changes of region grant between attempts, independent rate and concurrency limits, single-team circuit recovery, persistence across a restart and a clean search for all 12 test credentials in the gateway database files and log. Each team received HTTP 404 for the other's request ID. A client token received HTTP 403 on credential management. Comparisons against the Phase 4 selector use the same task, catalog and budgets; policy promotion remains gated independently.

## Reproduce

Replay the sanitized receipt using Python 3 and its standard library. The verifier compares the HTTP records with each tenant ledger and checks the arithmetic answer, grant changes, native statuses, routing, missing-usage counts and concurrency interval. The archive records the exact gateway revision and model digest. [Measured receipt](../evals/evidence/team-api-v1.json)

```sh
python3 scripts/measurement/verify-team-api.py evals/evidence/team-api-v1.json
```

For a new live run, use Python 3.11 or later, Bun 1.3.14, OpenSSL, a llama.cpp server with Responses and Messages support, and the pinned GGUF. The measured server was build 12931, Git revision `cdaf1d9e8`. The model SHA-256 was `74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db`. The output path must be new. The harness creates and stops its own temporary servers, independent credentials and validation workspace. [llama.cpp build b12931](https://github.com/ggml-org/llama.cpp/releases/tag/b12931) · [Pinned Qwen model](https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/tree/9217f5db79a29953eb74d5343926648285ec7e67)

```sh
bun install --frozen-lockfile
bun run build
python3 -m venv /tmp/super-router-api-sdk
/tmp/super-router-api-sdk/bin/pip install 'openai==1.109.1'
/tmp/super-router-api-sdk/bin/python scripts/measurement/team-api.py \
  --server /path/to/llama-server --model /path/to/qwen2.5-0.5b-instruct-q4_k_m.gguf \
  --out /tmp/new-team-api-run.json
python3 scripts/measurement/verify-team-api.py /tmp/new-team-api-run.json
```
