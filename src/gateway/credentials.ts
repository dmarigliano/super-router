import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import {
  type ChatProvider,
  chatProviders,
  type HttpProvider,
  isHttpProvider,
} from "../adapters/http-providers.ts";

export class GatewayError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly retryAfter?: number,
  ) {
    super(code);
  }
}

export function stateFiles(directory: string, keyFile: string, initialize: boolean) {
  if (initialize) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const root = realpathSync(directory),
    state = lstatSync(directory);
  if (!state.isDirectory() || (state.mode & 0o077) !== 0 || state.uid !== process.getuid?.())
    throw new Error("The gateway state directory must be private and owner-controlled");
  const keyPath = join(realpathSync(dirname(resolve(keyFile))), basename(keyFile));
  if (keyPath === root || keyPath.startsWith(root + sep))
    throw new Error("Keep the encryption key outside the database directory");
  const db = join(root, "gateway.sqlite");
  if (initialize) {
    // Generate once. Refuse to overwrite a key or initialize on top of an existing database.
    try {
      lstatSync(db);
      throw new Error("Gateway already initialized");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    writeFileSync(keyPath, randomBytes(32), { mode: 0o600, flag: "wx" });
  }
  const fd = openSync(keyPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let key: Buffer;
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.size !== 32 || s.uid !== process.getuid?.() || (s.mode & 0o077) !== 0)
      throw new Error("Invalid private encryption key file");
    key = readFileSync(fd);
  } finally {
    closeSync(fd);
  }
  if (initialize) writeFileSync(db, "", { mode: 0o600, flag: "wx" });
  const s = lstatSync(db);
  if (!s.isFile() || s.uid !== process.getuid?.() || (s.mode & 0o077) !== 0)
    throw new Error("Invalid private gateway database");
  return { db, key };
}

export class Secrets {
  constructor(private readonly key: Buffer) {}
  digest(text: string) {
    return createHmac("sha256", this.key).update(text).digest("hex");
  }
  encrypt(team: string, provider: string, version: string, value: string) {
    const iv = randomBytes(12),
      cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(JSON.stringify([team, provider, version])));
    const bytes = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString("base64");
  }
  decrypt(team: string, provider: string, version: string, record: string) {
    const bytes = Buffer.from(record, "base64"),
      cipher = createDecipheriv("aes-256-gcm", this.key, bytes.subarray(0, 12));
    cipher.setAAD(Buffer.from(JSON.stringify([team, provider, version])));
    cipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString("utf8");
  }
}

export const gatewayProviders: readonly HttpProvider[] = [
  "openai-api",
  "anthropic-api",
  ...(Object.keys(chatProviders) as ChatProvider[]),
];
export type GatewayProvider = HttpProvider;
export function providerId(value: string): GatewayProvider {
  if (typeof value !== "string" || !isHttpProvider(value))
    throw new GatewayError(400, "unsupported_provider");
  return value;
}
export interface TeamAgent {
  id: string;
  instructions: string;
}
export interface TeamPolicy {
  agents?: TeamAgent[];
  readInput?: boolean;
  providers: GatewayProvider[];
  /** Empty lists allow any model or region within the granted providers. */
  models: string[];
  regions: string[];
  perMinute: number;
  concurrency: number;
}
export function validateTeam(id: string, p: TeamPolicy) {
  if (
    !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(id) ||
    (p.readInput !== undefined && typeof p.readInput !== "boolean") ||
    (p.agents !== undefined &&
      (!Array.isArray(p.agents) ||
        p.agents.length > 4 ||
        p.agents.some(
          (a) =>
            !a ||
            typeof a.id !== "string" ||
            !/^[a-z][a-z0-9_-]{0,63}$/u.test(a.id) ||
            typeof a.instructions !== "string" ||
            !a.instructions.trim() ||
            a.instructions.length > 4096,
        ) ||
        new Set(p.agents.map((a) => a.id)).size !== p.agents.length)) ||
    !Array.isArray(p.providers) ||
    !p.providers.length ||
    p.providers.some((x) => typeof x !== "string" || !isHttpProvider(x)) ||
    !Array.isArray(p.models) ||
    p.models.some(
      (x) =>
        typeof x !== "string" ||
        !/^([a-z0-9-]+)\/[A-Za-z0-9][A-Za-z0-9@._:/+-]{0,126}$/u.test(x) ||
        !p.providers.some((v) => x.startsWith(`${v}/`)),
    ) ||
    !Array.isArray(p.regions) ||
    p.regions.some((x) => !/^([a-z0-9][a-z0-9.-]{0,63})$/u.test(x)) ||
    ![p.perMinute, p.concurrency].every((x) => Number.isSafeInteger(x) && x > 0 && x <= 100000)
  )
    throw new GatewayError(400, "invalid_team_policy");
}
export interface Principal {
  team: string;
  id: string;
  role: "admin" | "client";
}
