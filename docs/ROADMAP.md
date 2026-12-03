# Roadmap

## Product direction

Super Router is an independent, open-source AI gateway and token optimization engine competing with OpenRouter and LiteLLM. The objective is to minimize total cost per accepted task within the caller's permissions and quality, security and reliability requirements. The CLI and team API share task planning and route selection.

This is a living prioritization document, not a promise of dates, compatibility,
or hosted services. Source, tests, and release notes are authoritative for the
current implementation.

## Decisions that are not roadmap experiments

- Claude Code and Codex subscription CLIs are the preferred coding runtimes.
- Teams supply their provider credentials. The shared gateway offers bounded, non-streaming text execution across the [operator catalog](TEAM_API.md).
- Memory remains local-first, progressive, project-scoped, and outside the
  repository by default.
- Critical local actions retain human gates. External and destructive intents
  retain bound gates but their real effects remain refused until a broker and
  receipt verifier ship.
- Deterministic routing stays the safe default. A learned policy may only enter
  shadow evaluation after reproducible evidence.
- The local OSS core must remain useful without a hosted control plane.

## Shipped in 0.8 — executable local MVP

- [x] Strict task, plan, route, capability, usage, verification, provider, and
      configuration contracts.
- [x] Configuration precedence and separation between untrusted project
      preferences and trusted explicit provider catalogs.
- [x] Multilingual deterministic intake with risk, ambiguity, privacy, quality,
      and budget classification.
- [x] Token-aware single-node/DAG planning with dependency and budget
      validation.
- [x] Bounded local agent/skill discovery with trust caps and deterministic
      collision handling.
- [x] Quality-floor and predicted primary-call-cost route filtering inside the
      bounded candidate space, explanation, overrides, and bounded fallbacks.
- [x] Claude Code and Codex CLI adapters with structured argv, ephemeral
      sessions, time/output bounds, cancellation, and normalized usage.
- [x] Anthropic Messages and OpenAI Responses BYOK adapters with bounded,
      non-streaming, text-only execution and credential redaction.
- [x] DAG scheduling with concurrency, global attempts/budgets, fallback
      reauthorization, cancellation, and fail-closed verification states.
- [x] Generic execution-plan ceilings: 64 nodes, depth 16, fan-out 16, and 256
      dependency edges, validated before adapter access.
- [x] Allowlisted deterministic project checks, workspace-change evidence,
      optional independent review, and interactive critical-action gates.
- [x] Redacted JSONL telemetry and progressive verified memory in a trusted
      project namespace outside the repository, with opportunistic retention
      pruning.
- [x] End-to-end orchestration/CLI tests with deterministic provider doubles.
- [x] Bootstrap OSS governance/ownership, contribution, support, security,
      threat-model, CI, CodeQL, and dependency-update files.

Version 0.8 is not production hardened, a fully autonomous agent, a hosted
control plane, or evidence of guaranteed token savings.

## Shipped in 0.9

The release includes the local edit flow, permission-scoped project cache, resumable stages, controlled routing experiments and a team API. Each team has separate credentials, grants and usage. The example catalog contains 17 integrations. The commercial-cloud adapters have contract coverage, and the local gateway was exercised with real Qwen inference. [Team API guide](TEAM_API.md)

The extended validation used 500 paired local tasks and an external acceptance oracle. The report identifies each measured revision, the historical baselines, native token counts and evidence limits. [Economic validation](ECONOMIC_VALIDATION.md)

## Reliability and security work after 0.9

- [x] Durable checkpoints and verified-stage resume for supported local runs.
- [ ] Exact-action approval tokens bound to operation, target, parameters,
      workspace revision, expiry, and one-time consumption.
- [ ] Effect-level mediation or a documented enforceable sandbox boundary for
      filesystem, process, network, and remote mutations inside each CLI
      runtime.
- [ ] Idempotent external/destructive effect executor with before/after policy
      checks and machine-verifiable receipts.
- [ ] Stronger executable identity/path policy for CLI runtimes.
- [ ] Provider adapter conformance suite with opt-in live tests and sanitized
      fixtures.
- [x] Team API rate limits, credential-scoped circuits and authorized cross-provider fallback.
- [ ] Plan-wide cost-budget rebalancing that preserves retry and fallback
      reservations while allowing a stage to consume another stage's proven
      unused share.
- [ ] Enforced provider privacy/residency policy so task privacy constrains
      transmission, fallback, and retention boundaries rather than only local
      memory.
- [ ] More deterministic verifiers for security, compatibility, performance,
      and non-code artifacts.
- [ ] Prompt-injection, path/symlink, cancellation, memory-poisoning,
      confused-deputy, and late-effect adversarial evals.
- [ ] Memory export/deletion UX, background retention operations for idle state,
      and documented recovery/backup behavior.
- [ ] Reproducible package contents, provenance attestations, and signed release
      artifacts.
- [ ] Published compatibility matrix for supported Claude Code, Codex, Bun,
      Node.js, and operating-system versions.

## 0.10 focus — prove economic routing

The objective is evidence that routing lowers accepted-task cost without a
material quality or safety regression.

- [ ] Versioned pricing/capability metadata with freshness checks.
- [ ] Provider-reported input, output, reasoning, and cached-token
      reconciliation against run reservations.
- [ ] Calibrated route scoring from eval outcomes rather than configured priors
      alone.
- [ ] Champion/challenger evaluation for feedback, effort, model, specialist,
      and replan escalation choices.
- [ ] Measured Ponytail-style minimum-sufficient-solution policy.
- [ ] Measured Caveman-style compression enabled only when net token savings are
      positive and approvals/errors remain visible.
- [ ] Deeper Claude-Mem-style progressive retrieval with poisoning/staleness
      tests and explicit full-record selection.
- [ ] Local report for accepted-task cost, pass rate, orchestration overhead,
      cache rate, retries, and quality deltas.
- [x] A published 500-task Portuguese and English diagnostic cohort with externally checked outcomes.
- [ ] New held-out workloads measuring commercial providers and competing gateways.

Targets are hypotheses until reproduced:

- Median accepted-task cost at least 25% below an always-premium baseline.
- No more than a two percentage-point success-rate reduction per task category.
- Median orchestration overhead below 10% of total tokens.
- Zero silent budget overruns, authority expansion, or nonexistent capability
  selection in the evaluation suite.

## Toward 1.0 — stable community core

- [ ] Stable, versioned public contracts and migration policy.
- [ ] External security review of policy, execution, adapters, and memory.
- [ ] Incident response and credential-rotation runbooks exercised in a drill.
- [ ] Reliability, cancellation, recovery, and resource benchmarks.
- [ ] Evidence-backed quality/cost report with reproducible methodology.
- [ ] Maintainer and reviewer path for trusted adapters and capability
      manifests.
- [ ] Documented release, deprecation, and vulnerability-support policy.

## Possible post-1.0 work

Only with evidence and community demand:

- Policy learning in shadow mode with category guardrails and instant rollback.
- Team policy packs and opt-in shared capability registries.
- Sandboxed remote workers and distributed scheduling.
- Optional hosted observability that remains compatible with and unnecessary
  for the local OSS runtime.

## How to influence the roadmap

Open a focused feature request describing:

- user outcome and concrete acceptance criteria;
- security, privacy, and human-approval impact;
- quality floor and failure behavior;
- cost/token hypothesis and a reproducible measurement plan;
- why the capability belongs in core, an adapter, or a separate integration.

Community contributions are welcome, but a checkbox is completed only with
implementation, deterministic tests, failure handling, and documentation. See
[CONTRIBUTING.md](../CONTRIBUTING.md) before proposing an implementation.
