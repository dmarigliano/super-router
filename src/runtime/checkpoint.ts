import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { cacheHash, type ProjectCache } from "../cache/project-cache.ts";
import type { ExecutionPlan, StepResult } from "../contracts.ts";
import { redactText } from "../security/redaction.ts";

export interface CheckpointRequest {
  id: string;
  resume?: boolean;
  pauseAfter?: string;
}

type Transition =
  | { type: "created"; runId: string; contract: string; snapshot: string }
  | { type: "started"; stepId: string }
  | { type: "verified"; step: StepResult; snapshot: string; elapsedMs: number };

const maxBytes = 2 * 1024 * 1024;

function syncDirectory(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function checkDirectory(path: string) {
  const stat = lstatSync(path);
  if (
    realpathSync(path) !== path ||
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0
  )
    throw new Error("Checkpoint directory must be private and owned by the current user");
}

export class LocalCheckpoint {
  readonly #steps: StepResult[] = [];
  readonly #planHash: string;
  readonly runId: string;
  readonly request: CheckpointRequest;
  #elapsedMs = 0;
  get elapsedMs() {
    return this.#elapsedMs;
  }
  #next = 0;
  #hash = "";
  #snapshot: string;
  #directory: string;
  #store: ProjectCache;
  #inFlight: string | undefined;
  readonly #authority: () => Promise<boolean>;

  private constructor(
    request: CheckpointRequest,
    plan: ExecutionPlan,
    directory: string,
    store: ProjectCache,
    snapshot: string,
    runId: string,
    authority: () => Promise<boolean>,
  ) {
    this.request = Object.freeze({ ...request });
    this.#planHash = cacheHash(plan);
    this.#directory = directory;
    this.#store = store;
    this.#snapshot = snapshot;
    this.runId = runId;
    this.#authority = authority;
  }

  static async open(
    request: CheckpointRequest,
    store: ProjectCache,
    contract: string,
    plan: ExecutionPlan,
    authority: () => Promise<boolean>,
  ) {
    if (!/^[A-Za-z0-9_-]{1,80}$/u.test(request.id)) throw new Error("Invalid checkpoint ID");
    if (request.pauseAfter && !plan.nodes.some((n) => n.id === request.pauseAfter))
      throw new Error("Unknown checkpoint pause node");
    if (!(await authority())) throw new Error("Checkpoint route authority unavailable");
    const root = store.checkpointDirectory();
    const directory = join(root, store.scopedState(request.id));
    const snapshot = store.snapshot();
    if (!snapshot) throw new Error("Checkpoint requires a complete local workspace fingerprint");
    if (!request.resume) {
      mkdirSync(directory, { mode: 0o700 }); // A named run can be created only once.
      syncDirectory(root);
      const journal = new LocalCheckpoint(
        request,
        plan,
        directory,
        store,
        snapshot,
        randomUUID(),
        authority,
      );
      journal.#append({ type: "created", runId: journal.runId, contract, snapshot });
      return journal;
    }
    checkDirectory(directory);
    const initial = readRecord(directory, 0, "");
    if (initial?.entry.type !== "created" || initial.entry.contract !== contract)
      throw new Error("Checkpoint task, route, budget or permissions changed");
    const journal = new LocalCheckpoint(
      request,
      plan,
      directory,
      store,
      initial.entry.snapshot,
      initial.entry.runId,
      authority,
    );
    journal.#next = 1;
    journal.#hash = initial.hash;
    const complete = new Set<string>();
    for (;;) {
      const record = readRecord(directory, journal.#next, journal.#hash);
      if (!record) {
        // A missing interior record must never turn previously issued work into a fresh dispatch.
        const later = readdirSync(directory).some(
          (name) => /^\d+\.json$/u.test(name) && Number.parseInt(name, 10) >= journal.#next,
        );
        if (later) throw new Error("Checkpoint journal changed or has missing transitions");
        break;
      }
      const e = record.entry;
      if (e.type === "started") {
        const node = plan.nodes.find((n) => n.id === e.stepId);
        if (
          journal.#inFlight ||
          !node ||
          complete.has(node.id) ||
          !node.dependencies.every((id) => complete.has(id))
        )
          throw new Error("Invalid checkpoint node order");
        journal.#inFlight = e.stepId;
      } else if (
        e.type === "verified" &&
        e.step.stepId === journal.#inFlight &&
        e.step.state === "verified" &&
        e.step.verification?.passed &&
        Number.isSafeInteger(e.elapsedMs) &&
        e.elapsedMs >= journal.elapsedMs
      ) {
        journal.#steps.push(e.step);
        complete.add(e.step.stepId);
        journal.#snapshot = e.snapshot;
        journal.#elapsedMs = e.elapsedMs;
        journal.#inFlight = undefined;
      } else throw new Error("Invalid checkpoint transition");
      journal.#next++;
      journal.#hash = record.hash;
      if (journal.#next > 1 + plan.nodes.length * 2) throw new Error("Invalid checkpoint length");
    }
    if (journal.#inFlight)
      throw new Error(
        `Checkpoint has an unresolved in-flight step (${journal.#inFlight}); reconcile its effects before a new run`,
      );
    if (snapshot !== journal.#snapshot)
      throw new Error("Checkpoint workspace or file permissions changed");
    return journal;
  }

  static async restore(checkpoint: LocalCheckpoint, plan: ExecutionPlan, cwd: string) {
    if (
      checkpoint.#planHash !== cacheHash(plan) ||
      !checkpoint.#store.isWorkspace(cwd) ||
      !(await checkpoint.#authority()) ||
      checkpoint.#store.snapshot() !== checkpoint.#snapshot
    )
      throw new Error("Checkpoint plan, workspace or route authority changed");
    return structuredClone(checkpoint.#steps);
  }

  async begin(stepId: string) {
    if (this.#inFlight || !(await this.#authority()) || this.#store.snapshot() !== this.#snapshot)
      throw new Error("Checkpoint authority or workspace changed before dispatch");
    this.#append({ type: "started", stepId });
    this.#inFlight = stepId;
  }

  async finish(step: StepResult, elapsedMs: number) {
    if (step.state !== "verified") return; // Leave an ambiguous invocation closed to replay.
    const snapshot = this.#store.snapshot();
    if (step.stepId !== this.#inFlight || !snapshot || !(await this.#authority()))
      throw new Error("Cannot seal checkpoint after dispatch");
    const stored = structuredClone(step);
    stored.output = redactText(stored.output);
    stored.artifacts = stored.artifacts.map((a) => redactText(a));
    if (stored.verification) {
      stored.verification.reason = redactText(stored.verification.reason);
      for (const check of stored.verification.checks) check.details = redactText(check.details);
    }
    this.#append({ type: "verified", step: stored, snapshot, elapsedMs });
    this.#snapshot = snapshot;
    this.#inFlight = undefined;
  }

  #append(entry: Transition) {
    checkDirectory(this.#directory);
    const hash = cacheHash([this.#next, this.#hash, entry]);
    const bytes = JSON.stringify({ entry, hash });
    if (Buffer.byteLength(bytes) > maxBytes) throw new Error("Checkpoint record is too large");
    const temp = join(this.#directory, `${randomUUID()}.tmp`);
    const fd = openSync(temp, "wx", 0o600);
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      // A hard link publishes exactly one writer at this ordinal, before effects are allowed.
      linkSync(temp, join(this.#directory, `${this.#next}.json`));
      syncDirectory(this.#directory);
    } finally {
      unlinkSync(temp);
    }
    this.#next++;
    this.#hash = hash;
  }
}

function readRecord(
  directory: string,
  index: number,
  previous: string,
): { entry: Transition; hash: string } | undefined {
  let fd: number;
  try {
    fd = openSync(
      join(directory, `${index}.json`),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o077) !== 0 ||
      stat.size > maxBytes
    )
      throw new Error("Unsafe checkpoint record");
    const record = JSON.parse(readFileSync(fd, "utf8"));
    if (record.hash !== cacheHash([index, previous, record.entry]))
      throw new Error("Invalid checkpoint checksum");
    return record;
  } finally {
    closeSync(fd);
  }
}
