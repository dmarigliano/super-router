# Local routing experiment 1

Protocol fixed before the four new held-out cases were run. The scope is a trusted local SQLite edit with host acceptance, one pinned subscription provider, ephemeral Codex CLI 0.150.1 sessions, project memory and exact cache disabled. Provider prefix usage remains observable. The hidden rows stay outside task workspaces.

## Calibration

Use measured Phase 1 staged calls and Phase 2 single-session calls, including their repairs and failed attempts, for the established gpt-5.6-sol economy route. Keep direct CLI observations separate from router observations. Use Phase 3 to distinguish a zero-dispatch local hit from a cold route; exclude its warm and alternate cache settings from training. Add two repetitions of the original two calibration cases on direct gpt-5.6-luna economy and gpt-5.6-sol balanced. Freeze the resulting profile before executing the new cases. Compare stage and verification overhead, first-pass success and retry cost. Plan and host checks use zero model tokens when executed locally.

## Reserved comparison

Use all four cases in `evals/routing-holdout-v1.json`, two rounds per case. Compare the frozen 0.8 router (454d4eb), direct Codex CLI, the Phase 2 local-edit incumbent with sol/economy, and the calibrated candidate. Rotate the four arms by case and round. A candidate trial runs only the recommended route. In shadow mode the existing route remains active. Versions, prompts, budgets, fixture revisions, provider receipts, cache conditions and external SQLite verdicts are recorded. Count every attempt, including rejected tasks. A missing count or incomplete trial prevents promotion.

Promote only if tokens per externally accepted task fall at least 10% against each original reference, strictly improve over the local-edit incumbent, and match or exceed the best reference acceptance in each category. Restrict the decision to this workload. If any gate fails or is unknown, keep the incumbent. Trial mode is an explicit controlled experiment. Record the selected route, estimates and reasons, and verify switching back to legacy.

## Controlled strategy and recovery checks

On the first fix and first implementation, run staged sol/economy, direct sol/balanced and the luna/economy to sol/balanced escalation strategy on independent copies. These observations are outside the promotion denominator. Exercise a controlled failed verification after an actual first call, recording both real provider receipts and the intervention separately. Interrupt a staged job at a verified boundary and resume from another process, checking the worktree, prior usage, completed nodes and provider dispatch count. A pending operation with uncertain effects must stop for reconciliation. Unsupported external actions remain blocked. Local counters and a benign external-effect stand-in test that work is not applied twice.
