# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
after the 1.0 release. During `0.x`, minor versions may include breaking changes.

## [0.9.0] - 2026-12-03

Super Router is an independent AI gateway and token optimization engine. This release brings the five implementation phases together with multivendor routing and the expanded local economic evaluation.

### Added

- Share task planning and route selection between local and team clients. Keep team credentials, model grants and usage isolated. Offer 17 catalog integrations, including direct Gemini, Mistral, Qwen, Kimi and optional upstream gateways.
- Verify private exact-answer criteria and account for failed attempts. Publish the 500-task economic evaluation, category-level results and real Qwen gateway evidence. [Results](docs/ECONOMIC_VALIDATION.md)

- Serve non-streaming text through an authenticated team API with encrypted provider keys, scoped catalogs, rate limits, circuit recovery and auditable usage for every dispatched attempt.
- Compare local SQL routes using measured completion costs, run recommendations in shadow or controlled trials, and gate policy promotion on held-out acceptance and native token counts.
- Resume verified local stages from a private journal. Local telemetry reports model calls, full task costs, retries, orchestration and prediction error.

- Add opt-in exact local project caching for file reads, prepared source and verified results. Reuse rechecks the worktree, permissions and acceptance commands. The real CLI pilot records provider calls separately from prefix-cache usage.
- Add an opt-in local Codex edit mode that combines bounded fixes or implementations into one workspace session with host-run verification.
- Add a local three-arm measurement command with versioned editing cases, independent acceptance,
  recoverable attempt journals, and an offline report.
- Record per-attempt provider counters separately from budget reservations, including cache
  creation and its optional configured price.

## [0.8.0] - 2026-08-03

Release-candidate source entry. This changelog does not claim that the npm
package already exists; verify that distribution channel independently before
installation.

The entries below were recorded on 2026-08-01 and then amended on 2026-08-03
with the fixes in the `### Fixed` section, before any tag or release existed.
Because 0.8.0 was never published, those fixes are part of this version rather
than a successor to it.

### Fixed

- Destructive command syntax is classified at intake. `rm -rf`,
  `git reset --hard`, and `mkfs /dev/...` carry no destructive word form, and
  prompt normalization strips the operators they depend on, so they were
  classified `risk: low` with no human approval gate while the policy patterns
  that match them already existed. `classifyPrompt` now applies `classifyAction`
  to the raw prompt: a matched destructive command escalates to `critical`, and
  external-write syntax raises the approval flag. Adds five command-syntax eval
  cases across English, Portuguese, and Spanish; the previous suite's seven
  approval cases were all natural language and shared the classifier's blind
  spot.
- The external/destructive execution refusal is unconditional again. It was
  skipped for any node carrying `requireHumanApproval`, so a caller-supplied plan
  could reach a provider with the human consulted only afterwards. Only an
  approval gate bound to a distinct node through `approvalForNodeId` is exempt.
  The deterministic planner never produced such a node and the CLI could not
  reach the path, but `DagScheduler` is public API.
- `redactText` honors `maxStringLength`. The truncation branch appended its
  marker past the requested bound, so a value stored under a cap could exceed it
  and be permanently refused by its own reader while still holding an index slot.
- An untrusted project-local configuration can no longer disable telemetry or
  memory. `telemetry.enabled` and `memory.enabled` join the trust deny-list;
  silencing the redacted audit trail is authority over evidence, not a routing
  preference. Use a trusted configuration or `--no-memory` instead.
- `integrations` is recognized by the router entry point. The command is served
  by `bin/super-router.js`, so starting the router directly from a source
  checkout fell through to the `run` alias and reported an unknown option or
  demanded workspace trust. It now fails naming both working entry points.

### Changed

- `typescript` moved to `^7.0.2`. All added lockfile entries are the optional
  `@typescript/typescript-<platform>` native binaries and remain
  devDependencies, so the published package is unaffected.
- The `--trust-project` documentation notes that the bundled Codex and Claude
  Code wrappers add the flag to every `run` and `dry-run` and accept no argument
  form that withholds it.
- Adds `examples/priced-demo.config.json`. Subscription adapters carry zero
  incremental price by default, so route economics printed `$0.0000` at every
  stage and could not be observed; the demo catalog prices two routes so the
  selector's decision can be read directly. Its prices are illustrative.
- Test coverage of the provider adapter factory went from 0% to 100% of
  functions. Suite totals: 306 -> 326 tests, eval 46 -> 51 cases.

### Added

- Bootstrap governance and ownership policy, security policy, threat model,
  contribution guidance, issue templates, pull request template, CI, CodeQL,
  and Dependabot setup.
- Contract-first records for tasks, plans, routes, capabilities, execution,
  verification, usage, providers, and configuration.
- Bun-based development, type-checking, linting, evaluation, testing, and build
  gates.
- End-to-end intake, DAG planning, capability discovery, deterministic routing,
  bounded scheduling, verification, telemetry, and verified-memory pipeline.
- Ordered and repeated multi-intent action preservation, including sequential
  `review -> fix -> review` plans and deterministic verification after mutating
  blocks.
- Provider-scoped agent/skill discovery with bounded instruction
  materialization in the provider prompt; provider-native Agent/Skill tools are
  deliberately disabled.
- Claude Code and Codex subscription CLI adapters with ephemeral execution,
  cancellation, bounded output, and normalized usage.
- Anthropic Messages and OpenAI Responses BYOK adapters for bounded,
  non-streaming, text-only fallback stages. They reject provider tools and
  workspace mutation but can consume selected capability instructions as prompt
  text.
- Strict configuration validation and separation between untrusted project
  preferences and trusted explicit provider catalogs.
- Local progressive memory and redacted telemetry under a project namespace
  outside the repository by default; a trusted environment override can change
  the state root.
- Lexical-relevance-gated automatic retrieval of at most two verified
  full-memory documents for a related root step, with non-duplicated residual
  summaries sharing the same 12,000-character/context-budget ceiling and
  untrusted-data prompt framing.
- Task-level acceptance evaluation after step verification, covering required
  command, policy, artifact, and human criteria; incomplete evidence ends in
  `needs-escalation` and is not persisted as a verified memory.
- Interactive one-time human gates for classified
  critical/external/destructive plan nodes. Critical local work may continue
  after approval; real external/destructive nodes are refused before provider
  access in 0.8 because no effect broker or receipt verifier exists.
- Explicit `run` workspace trust gate before the scheduler invokes a provider
  or repository verification command.
- Separate soft `--prefer-provider` and hard `--provider` controls; the hard
  form disables cross-provider fallback.
- Effect-zero `run --dry-run` scheduler simulation with `simulated: true` and
  terminal state `simulated` for structural success, never `verified`. It runs
  no provider, built-in/custom verifier, approval, artifact effect, task-level
  acceptance, telemetry write, or memory write; it creates no acceptance or
  `VerificationResult` evidence, while real planning, prompt, and budget
  failures retain their actual states. `plan` remains a separate structural
  preview.
- Conservative provider-neutral token estimation for admission/reservation and
  fail-closed semantic PASS/FAIL review verdicts.
- Deterministic provider doubles and end-to-end CLI/orchestrator tests.
- Skills-only Codex and Claude Code integration bundles plus a fixed,
  collision-aware installer exposed through `super-router integrations` after
  package installation and through a checked-in Node entry point from source.
- Compatibility evidence for one authenticated live Codex path, including the
  observed token-estimation gap, and explicit acknowledgment/non-affiliation
  documentation for conceptual influences and AI-assisted development.

### Changed

- Public documentation now records the provider-agnostic core,
  subscription-first strategy, text-only BYOK boundary, local state paths,
  critical human gates, and community OSS scope without presenting roadmap work
  as shipped.
- Project state identity now includes the canonical local Git common directory
  plus remote. Linked worktrees share state, while independent clones of one
  remote are isolated. Existing remote-only namespaces are not migrated
  automatically; use `doctor` and back up state. A plain directory copy is
  insufficient because records embed `projectId`, and 0.8 has no migration
  command.
- Selected `@dmarigliano/super-router` as the canonical npm package candidate
  while retaining `super-router` as the CLI binary. The unscoped npm package is
  unrelated, and this entry does not claim the scoped 0.8.0 package is already
  published.

### Security

- Added project capability trust caps, collision namespacing, provider fallback
  reauthorization, workspace/symlink validation, prompt/output bounds,
  credential redaction, clean verification environments, a narrow Claude tool
  allowlist, coarse Codex sandbox flags, generic DAG ceilings, runtime capability/prompt-payload
  revalidation, per-node/plan verification-command and artifact-path ceilings,
  bounded Git probes, bounded memory documents/index reads, bounded telemetry
  stats, and opportunistic telemetry retention pruning.

### Known limitations

- Version 0.8 does not provide durable DAG resume, cryptographically bound
  approval tokens, external/destructive effect execution or receipts,
  effect-level provider mediation,
  provider privacy/residency routing, executable signing,
  encrypted/tamper-evident state, background retention for idle state, a core
  network sandbox, signed releases, or an external security review.
- Multi-intent parsing is deterministic action-signal recognition, not general
  semantic clause understanding. Review nodes may reuse the author
  provider/model unless the caller supplies an independently implemented
  reviewer callback.
- Memory uses bounded linear JSONL scans rather than an indexed/vector store,
  has no aggregate disk quota or deletion/compaction command, and project
  namespace migration is manual.
- Token estimates are not provider tokenizer results. Claude/Codex output uses
  a default 16 MiB transport cap and is only approximately instructed by token
  budget; this is not a hard provider output-token stop.
- Cancellation uses descendant process groups on Unix where possible; the
  Windows runner can signal only the direct child.
- Codex is disabled by default; when enabled, its provider-controlled sandbox
  constrains `read-only` versus `workspace-write`, not an exact command/tool
  allowlist.
- Model prices, identifiers, quality priors, and live adapter compatibility are
  operator-maintained configuration rather than a live certified catalog.

### Historical repository context

- Commits [`180f841`](https://github.com/dmarigliano/super-router/commit/180f8414b3602aaadfb89286cb69add4ca0cabf9)
  and [`4c06f75`](https://github.com/dmarigliano/super-router/commit/4c06f756229d475cd0f953f40a2ee2a17974cd4e)
  are preserved as an unsupported pre-release prototype. They are not a
  supported 0.8 runtime or evidence of a prior public release.
- That prototype's manifest used version `1.0.0`, but
  `@dmarigliano/super-router@1.0.0` was never published to npm. The historical
  manifest number is not a SemVer predecessor or successor of the supported
  package line.

[0.9.0]: https://github.com/dmarigliano/super-router/releases/tag/v0.9.0
[0.8.0]: https://github.com/dmarigliano/super-router/releases/tag/v0.8.0
