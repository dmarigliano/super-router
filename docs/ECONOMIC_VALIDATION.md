# Economic validation of the local router

On a fixed set of 500 tasks, the final measured local revision used **31,211.65 tokens per externally accepted task**. It matched or exceeded the higher reference acceptance rate in all eight categories. The reduction was **at least 87.04% against Super Router 0.8** and **48.10% against direct Codex CLI**. The release contains the measured revision and subsequent multivendor integrations. [Per-task records](../evals/evidence/economic-500/tarefas-medidas.csv) · [Exact comparisons](../evals/evidence/economic-500/comparacao.json)

| Local execution path | External acceptances | Codex invocations | Observed input + output tokens | Tokens per acceptance |
| --- | ---: | ---: | ---: | ---: |
| Super Router 0.8 | 300/500 | 1,648 | 72,301,808 | ≥241,006.02 |
| Direct Codex CLI | 378/500 | 500 | 22,732,250 | 60,138.23 |
| Final measured local revision | 434/500 | 533 | 13,545,857 | 31,211.65 |

The numerator includes every recorded attempt, including failed tasks, retries and model-based verification. Cached inputs already count toward input tokens. One 0.8 attempt lacked a complete native counter, so the 0.8 saving is a lower bound. Across the 499 fully measured pairs the reductions were 87.09% and 48.11%, respectively. Twelve subscription observations showed zero additional credit charged during the final run. The observed marginal subscription cost was USD 0 per acceptance. The experiment did not allocate the subscription fee, hardware or electricity to tasks.

## External acceptance by category

| Category | Tasks | Super Router 0.8 | Direct Codex CLI | Final measured local revision |
| --- | ---: | ---: | ---: | ---: |
| Extraction | 50 | 29 | 42 | 48 |
| Writing | 50 | 9 | 15 | 25 |
| Customer support | 50 | 41 | 50 | 50 |
| Research | 50 | 15 | 24 | 49 |
| Implementation | 100 | 100 | 100 | 100 |
| Bug fixes | 75 | 75 | 75 | 75 |
| Review | 75 | 0 | 22 | 37 |
| Multi-agent objective | 50 | 31 | 50 | 50 |

The external oracle compared returned data with the expected result or executed the submitted SQL against independent cases. The final router marked 175 outputs as verified. All 175 passed the external oracle. Another 259 correct deliveries lacked internal confirmation, and 66 deliveries failed the oracle. [Failure breakdown](../evals/evidence/economic-500/entregas-reprovadas.json)

## Scope and reproduction

The direct reference ran `codex exec`. All three paths used the same Sol model and low effort. The final local run used fresh project state for each task. The checks reused the original, fingerprinted reference receipts, collected at a different time, and the cohort had already informed development. These measurements do not establish savings on unseen production workloads, commercial APIs or against competing gateways. The historical revisions are [Super Router 0.8](https://github.com/dmarigliano/super-router/commit/454d4ebc49ba97abaee9a1d359de6fbde2eb32ab) and the [measured local router](https://github.com/dmarigliano/super-router/commit/343206f82ddc4061bf10c596684feda81dcf2f1b).

The downloadable evidence contains the task definitions, oracle, per-attempt records, original fingerprints, two intermediate runs and Phase 1–3 pilot evidence. Extract it into an empty directory, change to the extracted directory containing `analisar.py`, then run the commands below. No model calls are needed for replay. [Download the evidence](https://github.com/dmarigliano/super-router/releases/download/v0.9.0/economic-evidence-500.tar.gz)

```sh
python3 -B analisar.py
shasum -a 256 -c recibos.sha256
```

## Multi-provider gateway coverage

The subsequent [multivendor revision](https://github.com/dmarigliano/super-router/commit/325a7bdfe2bbc923aeb3be6f18d26a6cadfa77e5) passed 404 tests, including 27 multivendor contract cases, and 51 evaluations. One live, encrypted local call routed automatically to Qwen2.5, returned the exact required answer and reported 42 input tokens and 2 output tokens. The second team could neither invoke the model without its own credential nor retrieve the first team's usage. Commercial cloud inference was outside this run. [Gateway receipt](../evals/evidence/multivendor-local.json) · [Routing policy experiment](ROUTING_EXPERIMENT.md) · [Team API acceptance and replay](TEAM_API_ACCEPTANCE.md)
