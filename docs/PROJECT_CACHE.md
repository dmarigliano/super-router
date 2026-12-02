# Exact local project cache

Use `--project-cache` for a repeatable task whose inputs and desired end state are local to a trusted Git worktree. To reuse a bug fix or small implementation, combine it with the Phase 2 local edit mode and the project’s host checks.

```sh
super-router run --trust-project --provider codex --local-edit --project-cache \
  "Fix the missing default in src/options.ts"
```

Run the same command again after the fix. The router plans and authorizes the request again, checks the current worktree, reruns the acceptance commands and returns the verified output while avoiding a provider execution. The original edit is evidence for the post-edit state. An incomplete or failed verification sends the request through ordinary execution. The JSON response includes a fresh run ID, `cache.result`, and the original `sourceRunId` on a hit. Check `steps[].verification` for the current local tests. A hit records zero provider attempts, tokens and marginal provider cost. Its wall time includes local validation.

For a local question, name a single relative source file. The router can prepare up to 4 KiB of tracked UTF-8 source with the existing disclosure and redaction checks. A read-only answer can include current uncommitted contents. An edit attaches only a pristine tracked source. A read-only result qualifies for storage when the prepared source fit the prompt, the provider trace confirms a single tool-free answer, and the project checks passed. The initial supported native adapter is Codex CLI. Other adapters can provide a stable effective runtime and authority identity through the library contract.

## Controls

| Option | Behavior |
| --- | --- |
| `--project-cache` | Enable exact local reuse for eligible tasks |
| `--context-cache-only` | Reuse file digests and prepared source while dispatching the task to the provider |
| `--cache-scope <name>` | Partition the current OS user's entries by role or permission generation |
| `--no-project-cache` | Restore normal dispatch and context handling, also the default |
| `--no-memory` | Keep the task ephemeral and disable both project cache and project memory |

The library accepts `projectCache: true`, `projectCache: "context"`, and `cacheScope` in `SuperRouter.run`. Use different OS accounts for mutually untrusted local users. Scope labels let trusted callers subdivide the same account.

## Validity and storage

- The key binds the exact task, worktree, branch, commit, index, acceptance criteria, host commands, route, tools, provider identity, quality floor, budget and relevant scoped memory. Changing the active grant or losing the provider login forces a new authorization decision.
- The snapshot covers tracked, untracked and ignored files, directories and permissions in the worktree. File size, identity, mode, owner, group, modification and status-change times bind a cached SHA-256 digest. The router opens files for reading even when it can reuse a digest. A dirty file, permission change, rename or staged change invalidates the result.
- The cache requires a complete stable snapshot. It falls back for symlinks, submodules, nested repositories, special or inaccessible files, and trees over 8,192 entries, 64 MiB or the scan time limit. Ordinary execution is available on unsupported systems and for tasks with unbounded inputs, human approvals or external effects. Select ordinary execution for a request requiring a new action or fresh external information.
- Router state is outside the workspace under the existing project state directory in `cache-v1/`. Private records use atomic replacement, an exact key, a checksum, a 24-hour validity window and 256 slots per record kind. Timestamp expiry prevents reuse. Storage drops detected secrets and reflected raw task text from result caching. Prepared source and eligible response text are private local data.
- Scoped memory stays tied to the same authorization and workspace state. The router validates source hashes and expiry before reusing text. When a verified observation exceeds the context budget, lexical matching can select a bounded excerpt with source hash and character offsets. Matching a similar prompt does not qualify a result for reuse.

## Measure on a real provider

```sh
bun install --frozen-lockfile
bun run build
bun run measure:cache /absolute/path/to/new-evidence.json
```

The measurement starts a fresh packaged Node CLI process for every scenario. An observing executable counts native `codex exec` starts and original `turn.completed` counters. The SQL answer must pass the independent Phase 1 oracle. A separate file-reading task must return the current marker. Both tasks also run their host checks. Evidence records provider prefix reads and writes, actual calls, elapsed time and marginal subscription cost. Use these counters to distinguish local reuse from provider-side prefix discounts. The router keeps provider sessions ephemeral. A separate two-round experiment measures same-session resumption against a fresh session on the same model and provider in alternating order. Only its synthetic fixture sessions are resumed. The measurement temporarily links the native file-backed login into a private scratch directory and removes the temporary session state at the end.
