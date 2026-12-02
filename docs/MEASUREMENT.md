# Local measurement

The measurement command checks whether we can observe the work needed for an accepted task. It runs the same versioned cases through a frozen Super Router 0.8, a direct Codex CLI, and the candidate router. The calibration set has one bug fix and one small implementation. Two separately versioned cases are reserved for later evaluation. These small SQLite tasks exercise actual workspace editing and independent behavioral checks.

## Run and reproduce

Run from a committed candidate checkout with Bun, Git, Python 3 with SQLite, and a Codex CLI signed in via a subscription. The model is pinned in the source catalog. This opt-in command makes real provider calls. The regular test suite uses offline fixtures.

```bash
git worktree add --detach ../super-router-v0.8 454d4ebc49ba97abaee9a1d359de6fbde2eb32ab
bun install --frozen-lockfile
bun run measure run --baseline ../super-router-v0.8 --out ../measurement-run
bun run measure report --out ../measurement-run
bun run measure verify --out ../measurement-run
```

The calibration protocol pins the CLI to `codex-cli 0.150.1`. To define another protocol, supply the full expected version with `--cli-version`. Use a new output directory for every run. Set `--repetitions N` to repeat the versioned protocol. The default is one calibration round. `--split holdout` is an explicit, separate evaluation. Each trial starts from the same Git revision for its case, with an ephemeral CLI session. Arm order rotates across cases and repetitions. Provider-managed cache warmth and model updates can still vary between calls. The manifest identifies both source commits, CLI version, model, effort, prices, limits, dataset and oracle hashes, and the scheduled order. The candidate and reference use their own library entry points, scheduler and Codex adapter; the observer wraps only the process runner. The direct arm sends the original request to Codex in workspace-write mode. Router steps keep their ordinary tool-specific sandbox.

Acceptance is checked externally by running the submitted query against multiple isolated in-memory databases. The fixture includes one visible example with a normal npm test command, so the router can verify its own work. The evaluator checks the integrity of its control files and runs the independent full oracle, which must reject the initial query before each trial. It records the verdict independently of the engine state and never executes generated package scripts as the acceptance test.

## Read the evidence

The manifest and per-trial JSONL journals are the inputs to the offline report. A start is appended before dispatch. A finish retains the original numeric usage fields, exit status and elapsed time without saving prompts, tool output, or credentials. For these synthetic fixtures the trial verdict also retains the bounded final SQL submission and whether its control files passed the integrity check. The offline `verify` command reruns the pinned independent oracle against each saved submission and checks the recorded verdict. A reported zero is a measurement. Missing fields remain unknown. A killed process may leave an unmatched start or a torn final record. Re-run the report command on the directory to recover the evidence without issuing new calls.

Sum `input_tokens + output_tokens` from the single terminal turn of each fresh Codex process, including retries and calls in rejected trials. Cached input and reasoning are subsets. Session snapshots overlap terminal usage. Partial snapshots remain in the journal but cannot establish a final total. Multiple terminal turns are treated as ambiguous. Divide by the number of externally accepted cases per arm and repetition. Zero acceptances, incomplete measurement, and candidate reconciliation discrepancies produce a null result. The report also separates accepted counts by category, retries, observed cache reads and terminal counter coverage.

The estimate of extra submitted tokens is the sum of estimated provider prompts minus one original objective per dispatched trial. It measures visible prompt expansion and repeated submissions. The difference between estimated visible input and provider-reported input also contains internal CLI context. It cannot identify the provider's internal orchestration overhead in isolation.

The pilot uses subscription billing. Incremental API spend under that boundary is zero. Allocated subscription cost, market-equivalent cost and infrastructure costs require separate data. A prediction error percentage with a zero monetary denominator is undefined. The versioned catalog is a measurement input, not an invoice.

## Runtime accounting

Real router attempts emit redacted `provider.started` and `provider.settled` events keyed by run, step and attempt. They distinguish the prompt estimate, budget reservation, provider-reported counters, and values charged to the budget. An unmatched start denotes missing settlement evidence. For metered models, `cacheWriteInputCostPerMillion` sets the configured price for cache creation; read tokens use `cachedInputCostPerMillion`. Write tokens are part of total input. If a write price is missing, cost remains provisional and the scheduler charges at least the reservation and the known cost components. Configure prices for the actual cache policy before drawing monetary conclusions.

## Local-edit pilot protocol

Optimize with the two calibration cases only. Use `--candidate-only --local-edit` during calibration to avoid repeating measured references. Freeze the candidate commit before the first holdout call. The evaluation uses the two existing holdout cases in three repetitions and all three arms. Rotating the arm order places each arm first, middle and last for each case. Both sets, the external oracle, reference commit, CLI, model, effort, sessions, verification and budgets are those of the Phase 1 protocol. The candidate alone receives the public local-edit option. The direct reference receives the original user request. Provider cache warmth remains externally managed.

```sh
bun run measure run --local-edit --split holdout --repetitions 3 --baseline ../super-router-v0.8 --out ../local-edit-pilot
bun run measure verify --out ../local-edit-pilot
bun run measure report --out ../local-edit-pilot
bun run measure compare --out ../local-edit-pilot
```

Compute tokens per externally accepted task from all terminal input and output, including failed attempts. For each reference, the observed reduction is one minus the candidate value divided by the reference value. Require at least 10% for both comparisons and a candidate acceptance rate at least as high as the better reference separately for fixes and implementations. Missing counts, a receipt mismatch or a zero acceptance denominator cannot establish token savings. Report the three rounds separately alongside the aggregate. Do not select rounds or tune on the reserved cases. The result applies only to this local pilot.
