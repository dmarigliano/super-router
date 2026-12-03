import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  type BigIntStats,
  closeSync,
  constants,
  type Dirent,
  fstatSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { stableHash } from "../utils.ts";

const MAX_RECORD = 2 * 1024 * 1024;
const MAX_FILES = 8192;
const MAX_BYTES = 64 * 1024 * 1024;
const TTL_MS = 24 * 60 * 60 * 1000;
type Kind = "reads" | "source" | "result";
type ReadIndex = Record<string, { stamp: string; digest: string }>;
const digestPattern = /^[a-f0-9]{64}$/u;

export function cacheHash(value: unknown): string {
  return stableHash(JSON.stringify(value));
}

function inside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

function privatePath(info: BigIntStats): boolean {
  return (
    process.getuid !== undefined &&
    info.uid === BigInt(process.getuid()) &&
    (info.mode & 0o077n) === 0n
  );
}

function stamp(info: BigIntStats): string {
  return [
    info.dev,
    info.ino,
    info.mode,
    info.uid,
    info.gid,
    info.size,
    info.mtimeNs,
    info.ctimeNs,
  ].join("/");
}

function readExactly(fd: number, size: number): Buffer {
  const data = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    const count = readSync(fd, data, offset, size - offset, offset);
    if (!count) throw new Error("file changed during read");
    offset += count;
  }
  return data;
}

// One bounded slot per hash prefix and kind. Concurrent writers either publish a complete
// entry or turn an older entry into a miss. A slot collision cannot produce a hit.
export class ProjectCache {
  readonly #cwd: string;
  readonly #directory: string;
  readonly #scope: string;
  #reads: ReadIndex = {};
  readHits = 0;
  contextHits = 0;

  private constructor(cwd: string, directory: string, scope: string) {
    this.#cwd = cwd;
    this.#directory = directory;
    this.#scope = scope;
  }

  static open(cwd: string, stateRoot: string, permissions: unknown): ProjectCache | undefined {
    try {
      if (!constants.O_NOFOLLOW || !process.getuid) return;
      const root = realpathSync(cwd);
      const base = dirname(dirname(dirname(stateRoot)));
      let existing = base;
      for (;;) {
        try {
          lstatSync(existing);
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT" || existing === dirname(existing))
            return;
          existing = dirname(existing);
        }
      }
      const canonicalBase = resolve(realpathSync(existing), relative(existing, base));
      const directory = resolve(canonicalBase, relative(base, stateRoot), "cache-v1");
      if (inside(root, directory) || inside(directory, root) || inside(root, canonicalBase)) return;
      mkdirSync(canonicalBase, { recursive: true, mode: 0o700 });
      // Permit the configured state base to be an OS path alias, but never traverse a symlink
      // or another user's writable directory in the router-owned part of the hierarchy.
      let parent = canonicalBase;
      for (const part of relative(canonicalBase, directory).split(sep)) {
        parent = join(parent, part);
        try {
          mkdirSync(parent, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") return;
        }
        const meta = lstatSync(parent, { bigint: true });
        if (
          !meta.isDirectory() ||
          meta.uid !== BigInt(process.getuid()) ||
          (meta.mode & 0o022n) !== 0n
        )
          return;
        if (parent === directory && !privatePath(meta)) return;
      }
      const scope = cacheHash([
        1,
        root,
        process.getuid(),
        process.getgid?.(),
        process.getgroups?.().sort((a, b) => a - b),
        permissions,
      ]);
      const cache = new ProjectCache(root, directory, scope);
      cache.#reads = cache.get<ReadIndex>("reads", "workspace") ?? {};
      return cache;
    } catch {
      return;
    }
  }

  get<T>(kind: Kind, key: string): T | undefined {
    let fd: number | undefined;
    try {
      const hash = cacheHash([this.#scope, key]);
      if (!this.#privateDirectory()) return;
      fd = openSync(
        join(this.#directory, `${kind}-${hash.slice(0, 2)}.json`),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      const before = fstatSync(fd, { bigint: true });
      if (!before.isFile() || !privatePath(before) || before.size > BigInt(MAX_RECORD)) return;
      const bytes = readExactly(fd, Number(before.size)).toString("utf8");
      if (stamp(before) !== stamp(fstatSync(fd, { bigint: true }))) return;
      const record = JSON.parse(bytes);
      if (
        record.hash !== hash ||
        !Number.isSafeInteger(record.expires) ||
        record.expires <= Date.now() ||
        record.expires > Date.now() + TTL_MS ||
        record.checksum !== cacheHash([hash, record.expires, record.value])
      )
        return;
      return record.value as T;
    } catch {
      return;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  put(kind: Kind, key: string, value: unknown): void {
    const temp = join(this.#directory, `.${randomUUID()}.tmp`);
    let created = false;
    try {
      if (!this.#privateDirectory()) return;
      const hash = cacheHash([this.#scope, key]);
      const expires = Date.now() + TTL_MS;
      const data = JSON.stringify({
        hash,
        expires,
        value,
        checksum: cacheHash([hash, expires, value]),
      });
      if (Buffer.byteLength(data) > MAX_RECORD) return;
      const fd = openSync(temp, "wx", 0o600);
      created = true;
      try {
        writeFileSync(fd, data);
      } finally {
        closeSync(fd);
      }
      renameSync(temp, join(this.#directory, `${kind}-${hash.slice(0, 2)}.json`));
      created = false;
    } catch {
      /* Persistence is optional. */
    } finally {
      if (created) {
        try {
          unlinkSync(temp);
        } catch {
          /* No completed record to reuse. */
        }
      }
    }
  }

  isWorkspace(cwd: string): boolean {
    return realpathSync(cwd) === this.#cwd;
  }

  checkpointDirectory(): string {
    if (!this.#privateDirectory()) throw new Error("Unsafe checkpoint parent directory");
    return this.#directory;
  }

  #privateDirectory(): boolean {
    const meta = lstatSync(this.#directory, { bigint: true });
    return (
      meta.isDirectory() && privatePath(meta) && realpathSync(this.#directory) === this.#directory
    );
  }

  // Only complete trees qualify. Inspect ignored, untracked and dirty files as well as clean
  // files. A symlink, nested repository, special file or exceeded limit needs ordinary execution.
  snapshot(): string | undefined {
    try {
      const started = Date.now();
      const hash = createHash("sha256");
      const next: ReadIndex = {};
      const checked = new Map<string, string>();
      let files = 0,
        bytes = 0,
        hits = 0;
      const walk = (name: string, directory: boolean) => {
        const path = join(this.#cwd, name);
        if (++files > MAX_FILES || Date.now() - started > 4000) throw new Error("workspace limit");
        let signature: string;
        if (directory) {
          const meta = lstatSync(path, { bigint: true });
          if (!meta.isDirectory() || realpathSync(path) !== path)
            throw new Error("unstable directory");
          signature = stamp(meta);
          hash.update(JSON.stringify([name, signature]));
          const dir = opendirSync(path);
          const parts: Dirent[] = [];
          try {
            accessSync(path, constants.R_OK | constants.X_OK);
            for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
              if (parts.length + files >= MAX_FILES || entry.name.includes("\ufffd"))
                throw new Error("incomplete directory");
              parts.push(entry);
            }
          } finally {
            dir.closeSync();
          }
          // Use the same lexicographic order as the original filename-only snapshot.
          parts.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
          for (const entry of parts) {
            if (entry.name === ".git" && name === "") continue;
            if (entry.name === ".git") throw new Error("nested repository");
            if (!entry.isFile() && !entry.isDirectory()) throw new Error("unsupported file");
            walk(join(name, entry.name), entry.isDirectory());
          }
        } else {
          const fd = openSync(
            path,
            constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
          );
          try {
            const meta = fstatSync(fd, { bigint: true });
            if (!meta.isFile() || realpathSync(path) !== path) throw new Error("unstable file");
            signature = stamp(meta);
            hash.update(JSON.stringify([name, signature]));
            bytes += Number(meta.size);
            if (bytes > MAX_BYTES) throw new Error("workspace limit");
            const k = stableHash(name);
            const known = this.#reads[k];
            let digest: string;
            if (known?.stamp === signature && digestPattern.test(known.digest)) {
              digest = known.digest;
              hits++;
            } else {
              digest = createHash("sha256")
                .update(readExactly(fd, Number(meta.size)))
                .digest("hex");
            }
            next[k] = { stamp: signature, digest };
            hash.update(digest);
          } finally {
            closeSync(fd);
          }
        }
        checked.set(path, signature);
        if (signature !== stamp(lstatSync(path, { bigint: true })))
          throw new Error("unstable tree");
      };
      walk("", true);
      const git = spawnSync("git", ["ls-files", "--stage", "-z"], {
        cwd: this.#cwd,
        timeout: 1500,
        maxBuffer: 2 * 1024 * 1024,
        env: { PATH: process.env.PATH, GIT_OPTIONAL_LOCKS: "0" },
      });
      if (git.status !== 0 || git.error || /(?:^|\0)160000 /u.test(git.stdout.toString("latin1")))
        return;
      for (const [path, signature] of checked) {
        if (Date.now() - started > 4000 || signature !== stamp(lstatSync(path, { bigint: true })))
          return;
      }
      hash.update(git.stdout);
      const changed = Object.keys(next).length !== hits || Object.keys(this.#reads).length !== hits;
      this.#reads = next;
      if (changed) this.put("reads", "workspace", next);
      this.readHits += hits;
      return hash.digest("hex");
    } catch {
      return;
    }
  }

  scopedState(workspace: string): string {
    return cacheHash([this.#scope, workspace]);
  }

  source(key: string, prepare: () => string | undefined): string | undefined {
    const cached = this.get<unknown>("source", key);
    if (typeof cached === "string") {
      this.contextHits++;
      return cached;
    }
    const source = prepare();
    if (source !== undefined) this.put("source", key, source);
    return source;
  }
}
