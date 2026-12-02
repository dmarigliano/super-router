# Local routing experiment 1

Protocol fixed before the four new held-out cases were run. The scope is a trusted local SQLite edit with host acceptance, one pinned subscription provider, ephemeral Codex CLI 0.150.1 sessions, project memory and exact cache disabled. Provider prefix usage remains observable. The hidden rows stay outside task workspaces.

## Calibration

Use measured Phase 1 staged calls and Phase 2 single-session calls, including their repairs and failed attempts, for the established gpt-5.6-sol economy route. Keep direct CLI observations separate from router observations. Use Phase 3 to distinguish a zero-dispatch local hit from a cold route; exclude its warm and alternate cache settings from training. Add two repetitions of the original two calibration cases on direct gpt-5.6-luna economy and gpt-5.6-sol balanced. Freeze the resulting profile before executing the new cases. Compare stage and verification overhead, first-pass success and retry cost. Plan and host checks use zero model tokens when executed locally.

## Reserved comparison

Use all four cases in `evals/routing-holdout-v1.json`, two rounds per case. Compare the frozen 0.8 router (454d4eb), direct Codex CLI, the Phase 2 local-edit incumbent with sol/economy, and the calibrated candidate. Rotate the four arms by case and round. A candidate trial runs only the recommended route. In shadow mode the existing route remains active. Versions, prompts, budgets, fixture revisions, provider receipts, cache conditions and external SQLite verdicts are recorded. Count every attempt, including rejected tasks. A missing count or incomplete trial prevents promotion.

Promote only if tokens per externally accepted task fall at least 10% against each original reference, strictly improve over the local-edit incumbent, and match or exceed the best reference acceptance in each category. Restrict the decision to this workload. If any gate fails or is unknown, keep the incumbent. Trial mode is an explicit controlled experiment. Record the selected route, estimates and reasons, and verify switching back to legacy.

## Controlled strategy and recovery checks

On the first fix and first implementation, run staged sol/economy, direct sol/balanced and the luna/economy to sol/balanced escalation strategy on independent copies. These observations are outside the promotion denominator. Exercise a controlled failed verification after an actual first call, recording both real provider receipts and the intervention separately. Interrupt a staged job at a verified boundary and resume from another process, checking the worktree, prior usage, completed nodes and provider dispatch count. A pending operation with uncertain effects must stop for reconciliation. Unsupported external actions remain blocked. Local counters and a benign external-effect stand-in test that work is not applied twice.

## December 2, 2026 results

The eight paired runs per arm are two repetitions of four previously unseen SQL problems. Each arm passed all four fixes and all four implementations. Tokens per accepted task include the input and output of every attempt. Native prefix reads are already part of input. Host checks take time and consume zero model tokens.

| Arm | Accepted | Provider calls | Total tokens | Tokens per accepted task |
|---|---:|---:|---:|---:|
| Frozen 0.8 | 8/8 | 26 | 2,230,049 | 278,756.13 |
| Direct CLI | 8/8 | 8 | 680,216 | 85,027.00 |
| Phase 2 local edit, sol/economy | 8/8 | 8 | 341,264 | 42,658.00 |
| Frozen candidate | 8/8 | 8 | 364,170 | 45,521.25 |

Both original thresholds passed, with reductions of 83.67% and 46.46%. The candidate consumed 6.71% more than the Phase 2 local edit, so the promotion gate retained the existing policy. The four fix runs account for 22,649 of the 22,906 extra tokens. The candidate predicted 368,340 tokens across the eight trials. Actual consumption was 364,170. This is evidence for the measured local SQL workload, with marginal subscription cost of USD 0 per call. Subscription price, metered costs, retention and region are unknown. The broader economic evaluation remains a separate milestone.

All six controlled strategy runs passed. A deliberately failed host check triggered one real recovery from luna/economy to sol/balanced. The two calls consumed 35,031 and 77,202 tokens. The packaged CLI switched from luna/economy to sol/balanced and back to luna/economy on three fresh copies of the same task. Its local stats reconciled all three runs. The incumbent in the promotion table pins the Phase 2 model. For the separate rollback drill the existing optimizer selected freely from both configured models.

## Use and rollback

The optional subscription configuration enables the two measured models and local telemetry. From a checkout, set `cfg="$PWD/examples/calibrated-local.config.json"` and use the actual worktree as the argument to `--cwd`.

```sh
node bin/super-router.js plan --cwd "$project" --config "$cfg" --trust-project --provider codex --local-edit --routing-policy shadow --json "Fix query.sql to return the total for paid rows."
node bin/super-router.js run --cwd "$project" --config "$cfg" --trust-project --provider codex --local-edit --routing-policy legacy "Fix query.sql to return the total for paid rows."
node bin/super-router.js stats --cwd "$project" --config "$cfg" --json
```

The JSON plan lists feasible estimates, eliminated alternatives, configured capabilities and the reason for the recommendation. `trial` is explicit experimental execution. `calibrated` checks the stored gate, catalog version and profile. `legacy` selects the previous rule. Pinned capabilities, budget and approval checks apply on every dispatch. The catalog records its observation date, source and expiry. Recalibrating or changing the catalog invalidates the recorded release.

Use `--checkpoint job1 --pause-after <node-id>` on a staged run. Start the next process with `--resume job1` and identical task and routing options. The CLI stores a private journal outside the trusted Git worktree. It binds the plan to the file fingerprint, effective provider identity, capability instructions, permissions and budget. Completed steps carry their verified outputs, attempts and usage forward. An in-flight step whose completion is unknown requires manual reconciliation before starting another run. The ordinary approval policy applies throughout. In the operational drill the external receipt was a real local HTTP POST to the evaluator on loopback.

Task telemetry groups the complete run by its primary provider, model, effort and strategy. A separate list attributes every settled call to its actual model, including fallback. The denominator is the number of host-verified tasks and the numerator includes the unsuccessful tasks in that group. Prediction error is observed minus predicted tokens on the same completed runs. The benchmark uses its independent SQLite oracle for acceptance.

## Offline reproduction

The archive contains the original counters, submitted SQL, calibration references, and checkpoint and switchback observations. The evaluator reconstructs each fixture revision, replays the hidden SQLite checks, rebuilds the calibration profile, reconciles every native turn with router usage and applies the promotion criteria.

```sh
bun install --frozen-lockfile
audit_dir=$(mktemp -d)
tar -xzf evals/evidence/routing-v1.tar.gz -C "$audit_dir"
bun run scripts/measurement/routing-report.ts "$audit_dir/fase-4" "$audit_dir/comparison.json"
```

Archive SHA-256 `3300e0552ae972d51a12c2ef1f17e06c3ca5820b75bc48dd7dde1f6003e00dfe`. A new live study uses `routing-study.py` with fresh output directories and a clean checkout of the baseline for the `holdout` stage. The packaged probes `routing-resume.ts` and `routing-switchback.ts` require a build and the identified subscription CLI.
