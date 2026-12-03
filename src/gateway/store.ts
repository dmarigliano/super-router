import { Database } from "bun:sqlite";
import { randomBytes, randomUUID } from "node:crypto";
import type { RouteDecision, UsageRecord } from "../contracts.ts";
import {
  GatewayError,
  type GatewayProvider,
  type Principal,
  Secrets,
  stateFiles,
  type TeamAgent,
  type TeamPolicy,
  validateTeam,
} from "./credentials.ts";
import { gatewaySchema } from "./schema.ts";

type Row = Record<string, string | number | null>;
interface Credential {
  models: string;
  version: string;
  secret: string;
  invalid: number;
  failures: number;
  until_ms: number;
  epoch: number;
}
export interface Dispatch {
  agent?: TeamAgent;
  team: string;
  request: string;
  n: number;
  provider: string;
  version: string;
  epoch: number;
  key: string;
}
export interface Reservation {
  input: number;
  output: number;
  cost: number;
}
export type Outcome = "completed" | "unauthorized" | "transient" | "failed" | "cancelled";
export interface CircuitPolicy {
  threshold: number;
  cooldownMs: number;
}
const invalidAccess = () => new GatewayError(401, "invalid_access_key");

export class GatewayStore {
  readonly #db: Database;
  readonly #secrets: Secrets;
  constructor(directory: string, keyFile: string, initialize = false) {
    const files = stateFiles(directory, keyFile, initialize);
    const db = new Database(files.db, { strict: true, readwrite: true });
    this.#db = db;
    this.#secrets = new Secrets(files.key);
    try {
      db.exec(
        "PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;",
      );
      const seal = this.#secrets.digest("super-router/gateway/v1");
      if (initialize)
        db.transaction(() => {
          db.exec(gatewaySchema);
          db.query("INSERT INTO metadata VALUES('v1',?)").run(seal);
        }).immediate();
      const saved = db.query<Row, (string | number)[]>("SELECT v FROM metadata WHERE k='v1'").get();
      if (saved?.v !== seal) throw new Error("Gateway database and encryption key do not match");
    } catch (error) {
      db.close();
      throw error;
    }
  }
  close() {
    this.#db.close();
  }
  createTeam(team: string, policy: TeamPolicy) {
    validateTeam(team, policy);
    return this.#db
      .transaction(() => {
        this.#db.query("INSERT INTO teams VALUES(?,?)").run(team, JSON.stringify(policy));
        return this.issue(team, "admin");
      })
      .immediate();
  }
  updateTeam(team: string, policy: TeamPolicy) {
    validateTeam(team, policy);
    if (
      !this.#db.query("UPDATE teams SET policy=? WHERE id=?").run(JSON.stringify(policy), team)
        .changes
    )
      throw new GatewayError(404, "unknown_team");
  }
  issue(team: string, role: Principal["role"]) {
    const id = randomUUID(),
      token = `sr_${randomBytes(32).toString("base64url")}`;
    this.#db
      .query("INSERT INTO access_keys VALUES(?,?,?,?)")
      .run(id, team, role, this.#secrets.digest(`access/${token}`));
    return { id, token, team, role };
  }
  revoke(team: string, id: string) {
    return (
      this.#db.query("DELETE FROM access_keys WHERE team=? AND id=?").run(team, id).changes > 0
    );
  }
  authenticate(token: string) {
    if (!/^sr_[A-Za-z0-9_-]{43}$/u.test(token)) throw invalidAccess();
    const row = this.#db
      .query<Principal, [string]>("SELECT id,team,role FROM access_keys WHERE digest=?")
      .get(this.#secrets.digest(`access/${token}`));
    if (!row) throw invalidAccess();
    return row;
  }
  policy(p: Principal): TeamPolicy {
    const row = this.#db
      .query<Row, (string | number)[]>(
        "SELECT policy FROM teams t JOIN access_keys a ON a.team=t.id WHERE t.id=? AND a.id=? AND a.role=?",
      )
      .get(p.team, p.id, p.role);
    if (!row) throw invalidAccess();
    return JSON.parse(String(row.policy));
  }
  private asAdmin<T>(p: Principal, operation: (policy: TeamPolicy) => T): T {
    return this.#db
      .transaction(() => {
        if (p.role !== "admin") throw new GatewayError(403, "admin_required");
        return operation(this.policy(p));
      })
      .immediate();
  }
  issueFor(p: Principal, role: Principal["role"]) {
    return this.asAdmin(p, () => this.issue(p.team, role));
  }
  revokeFor(p: Principal, id: string) {
    return this.asAdmin(p, () => this.revoke(p.team, id));
  }
  registration(p: Principal, provider: GatewayProvider, region: string) {
    return this.asAdmin(p, (policy) => {
      if (
        !policy.providers.includes(provider) ||
        (policy.regions.length && !policy.regions.includes(region))
      )
        throw new GatewayError(403, "provider_not_granted");
      const row = this.#db
        .query<{ version: string }, [string, string]>(
          "SELECT version FROM credentials WHERE team=? AND provider=?",
        )
        .get(p.team, provider);
      return { policy, version: row?.version ?? null };
    });
  }
  putCredential(
    p: Principal,
    provider: GatewayProvider,
    key: string,
    models: readonly string[],
    source: "provider-listed" | "team-declared",
    region: string,
    previous: string | null,
  ) {
    return this.asAdmin(p, (policy) => {
      if (
        !policy.providers.includes(provider) ||
        (policy.regions.length && !policy.regions.includes(region))
      )
        throw new GatewayError(403, "provider_not_granted");
      if (this.registration(p, provider, region).version !== previous)
        throw new GatewayError(409, "credential_changed");
      const granted = models.filter(
        (m) => !policy.models.length || policy.models.includes(`${provider}/${m}`),
      );
      if (
        !granted.length ||
        !granted.every((m) => typeof m === "string" && m.length > 0 && m.length <= 128)
      )
        throw new GatewayError(422, "no_authorized_models");
      if (typeof key !== "string" || !/^[\x21-\x7E]{8,4096}$/u.test(key))
        throw new GatewayError(400, "invalid_provider_key");
      const version = randomUUID();
      this.#db
        .query(
          "INSERT OR REPLACE INTO credentials(team,provider,version,secret,models,source) VALUES(?,?,?,?,?,?)",
        )
        .run(
          p.team,
          provider,
          version,
          this.#secrets.encrypt(p.team, provider, version, key),
          JSON.stringify(granted),
          source,
        );
      return { provider, version, models: granted, source };
    });
  }
  dropCredential(p: Principal, provider: GatewayProvider) {
    this.asAdmin(p, () =>
      this.#db.query("DELETE FROM credentials WHERE team=? AND provider=?").run(p.team, provider),
    );
  }
  available(p: Principal, now = Date.now()): Map<string, "provider-listed" | "team-declared"> {
    const grants = new Map<string, "provider-listed" | "team-declared">();
    const rows = this.#db
      .query<
        { provider: string; models: string; source: "provider-listed" | "team-declared" },
        [string, number]
      >("SELECT provider,models,source FROM credentials WHERE team=? AND invalid=0 AND until_ms<=?")
      .all(p.team, now);
    for (const row of rows)
      for (const model of JSON.parse(row.models) as string[])
        grants.set(`${row.provider}/${model}`, row.source);
    return grants;
  }
  #expire(team: string, now: number) {
    this.#db
      .query(
        "UPDATE attempts SET state='unknown',finished=? WHERE team=? AND state='dispatched' AND request IN (SELECT id FROM requests WHERE team=? AND state='running' AND deadline<=?)",
      )
      .run(now, team, team, now);
    this.#db
      .query(
        "UPDATE requests SET state='interrupted',reason='deadline',finished=? WHERE team=? AND state='running' AND deadline<=?",
      )
      .run(now, team, now);
  }
  admit(p: Principal, durationMs: number) {
    return this.#db
      .transaction(() => {
        const policy = this.policy(p),
          now = Date.now();
        this.#expire(p.team, now);
        const counts = this.#db
          .query<Row, (string | number)[]>(
            "SELECT COUNT(*) AS recent,MIN(started) AS oldest FROM requests WHERE team=? AND started>?",
          )
          .get(p.team, now - 60000);
        if (Number(counts?.recent) >= policy.perMinute)
          throw new GatewayError(
            429,
            "team_rate_limit",
            Math.max(1, Math.ceil((Number(counts?.oldest) + 60000 - now) / 1000)),
          );
        const active = this.#db
          .query<Row, (string | number)[]>(
            "SELECT COUNT(*) AS n FROM requests WHERE team=? AND state='running'",
          )
          .get(p.team);
        if (Number(active?.n) >= policy.concurrency)
          throw new GatewayError(429, "team_concurrency_limit", 1);
        const id = `chatcmpl-${randomUUID()}`,
          deadline = now + durationMs;
        this.#db
          .query(
            "INSERT INTO requests(id,team,access_id,started,deadline,seq) SELECT ?,?,?,?,?,COALESCE(MAX(seq),0)+1 FROM requests WHERE team=?",
          )
          .run(id, p.team, p.id, now, deadline, p.team);
        return { id, started: now, deadline };
      })
      .immediate();
  }
  dispatch(
    p: Principal,
    request: string,
    n: number,
    route: RouteDecision,
    region: string,
    reserve: Reservation,
    agent?: TeamAgent,
  ): Dispatch | undefined {
    return this.#db
      .transaction(() => {
        const policy = this.policy(p),
          qualified = `${route.provider}/${route.model}`;
        if (
          route.agent !== agent?.id ||
          (agent &&
            !policy.agents?.some(
              (a) => a.id === agent.id && a.instructions === agent.instructions,
            )) ||
          !policy.providers.some((id) => id === route.provider) ||
          (policy.models.length && !policy.models.includes(qualified)) ||
          (policy.regions.length && !policy.regions.includes(region))
        )
          return;
        const now = Date.now();
        const run = this.#db
          .query<Row, (string | number)[]>(
            "SELECT deadline FROM requests WHERE team=? AND id=? AND access_id=? AND state='running' AND deadline>?",
          )
          .get(p.team, request, p.id, now);
        if (!run) throw new GatewayError(504, "request_expired");
        const cred = this.#db
          .query<Credential, [string, string]>(
            "SELECT * FROM credentials WHERE team=? AND provider=?",
          )
          .get(p.team, route.provider);
        if (
          !cred ||
          cred.invalid ||
          cred.until_ms > now ||
          !(JSON.parse(cred.models) as string[]).includes(route.model)
        )
          return;
        // One probe per credential generation after the circuit opens, even with multiple workers.
        if (cred.until_ms > 0) {
          cred.epoch++;
          this.#db
            .query("UPDATE credentials SET epoch=?,until_ms=? WHERE team=? AND provider=?")
            .run(cred.epoch, Number(run.deadline), p.team, route.provider);
        }
        const key = this.#secrets.decrypt(p.team, route.provider, cred.version, cred.secret);
        this.#db
          .query(
            "UPDATE requests SET primary_model=COALESCE(primary_model,?),expected_input=COALESCE(expected_input,?),expected_output=COALESCE(expected_output,?) WHERE team=? AND id=?",
          )
          .run(qualified, reserve.input, reserve.output, p.team, request);
        this.#db
          .query(
            "INSERT INTO attempts(team,request,n,provider,model,effort,version,epoch,started,expected_input,expected_output,expected_cost) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
          )
          .run(
            p.team,
            request,
            n,
            route.provider,
            route.model,
            route.effort,
            cred.version,
            cred.epoch,
            now,
            reserve.input,
            reserve.output,
            reserve.cost,
          );
        return {
          team: p.team,
          request,
          n,
          provider: route.provider,
          version: cred.version,
          epoch: cred.epoch,
          ...(agent ? { agent } : {}),
          key,
        };
      })
      .immediate();
  }
  settle(d: Dispatch, outcome: Outcome, usage: UsageRecord | undefined, circuit: CircuitPolicy) {
    this.#db
      .transaction(() => {
        const u = usage?.reported,
          now = Date.now();
        const settled = this.#db
          .query(
            "UPDATE attempts SET state=?,finished=?,input=?,output=?,cache_read=?,cache_write=?,reasoning=?,cost=?,cost_basis=? WHERE team=? AND request=? AND n=? AND state IN ('dispatched','unknown')",
          )
          .run(
            outcome,
            now,
            u?.inputTokens ?? null,
            u?.outputTokens ?? null,
            u?.cachedInputTokens ?? null,
            u?.cacheWriteInputTokens ?? null,
            u?.reasoningTokens ?? null,
            usage?.costFinal ? usage.costUsd : null,
            usage?.costBasis ?? null,
            d.team,
            d.request,
            d.n,
          );
        if (!settled.changes) return;
        const args = [d.team, d.provider, d.version, d.epoch] as const;
        if (outcome === "unauthorized") {
          this.#db
            .query(
              "UPDATE credentials SET invalid=1,epoch=epoch+1 WHERE team=? AND provider=? AND version=?",
            )
            .run(d.team, d.provider, d.version);
        } else if (outcome === "transient") {
          this.#db
            .query(
              "UPDATE credentials SET failures=failures+1,until_ms=CASE WHEN failures+1>=? OR until_ms>0 THEN ? ELSE 0 END,epoch=epoch+CASE WHEN failures+1>=? OR until_ms>0 THEN 1 ELSE 0 END WHERE team=? AND provider=? AND version=? AND epoch=?",
            )
            .run(circuit.threshold, now + circuit.cooldownMs, circuit.threshold, ...args);
        } else if (outcome === "completed") {
          this.#db
            .query(
              "UPDATE credentials SET failures=0,until_ms=0 WHERE team=? AND provider=? AND version=? AND epoch=?",
            )
            .run(...args);
        }
      })
      .immediate();
  }
  private current(p: Principal, d: Dispatch, model: string, region: string) {
    const policy = this.policy(p);
    return (
      (!d.agent ||
        policy.agents?.some(
          (a) => a.id === d.agent?.id && a.instructions === d.agent?.instructions,
        )) &&
      policy.providers.some((v) => v === d.provider) &&
      (!policy.models.length || policy.models.includes(`${d.provider}/${model}`)) &&
      (!policy.regions.length || policy.regions.includes(region)) &&
      !!this.#db
        .query<Row, (string | number)[]>(
          "SELECT 1 AS ok FROM credentials WHERE team=? AND provider=? AND version=? AND invalid=0",
        )
        .get(p.team, d.provider, d.version)
    );
  }
  completeInputRead(p: Principal, run: { id: string; deadline: number }) {
    this.#db
      .transaction(() => {
        if (!this.policy(p).readInput) throw new GatewayError(403, "tool_not_granted");
        const now = Date.now();
        const ok = this.#db
          .query(
            "UPDATE requests SET state='completed',reason='read-input',finished=? WHERE team=? AND id=? AND access_id=? AND state='running' AND deadline>?",
          )
          .run(now, p.team, run.id, p.id, now);
        if (!ok.changes) throw new GatewayError(504, "request_expired");
      })
      .immediate();
  }
  complete(p: Principal, d: Dispatch, model: string, region: string) {
    this.#db
      .transaction(() => {
        if (!this.current(p, d, model, region))
          throw new GatewayError(403, "provider_authorization_changed");
        const now = Date.now();
        const ok = this.#db
          .query(
            "UPDATE requests SET state='completed',finished=? WHERE team=? AND id=? AND access_id=? AND state='running' AND deadline>?",
          )
          .run(now, p.team, d.request, p.id, now);
        if (!ok.changes) throw new GatewayError(504, "request_expired");
      })
      .immediate();
  }
  finish(
    team: string,
    id: string,
    state: "completed" | "failed" | "cancelled",
    reason: string | null,
  ) {
    return (
      this.#db
        .query(
          "UPDATE requests SET state=?,reason=?,finished=? WHERE team=? AND id=? AND state='running'",
        )
        .run(state, reason, Date.now(), team, id).changes === 1
    );
  }
  detail(p: Principal, id: string) {
    this.policy(p);
    this.#expire(p.team, Date.now());
    const request = this.#db
      .query<Row, (string | number)[]>(
        "SELECT id,started,finished,state,reason,primary_model,expected_input,expected_output FROM requests WHERE team=? AND id=?",
      )
      .get(p.team, id);
    if (!request) throw new GatewayError(404, "request_not_found");
    const attempts = this.#db
      .query<Row, (string | number)[]>(
        "SELECT n,provider,model,effort,version AS credential_version,state,started,finished,expected_input,expected_output,expected_cost,input,output,cache_read,cache_write,reasoning,cost,cost_basis FROM attempts WHERE team=? AND request=? ORDER BY n",
      )
      .all(p.team, id);
    return { ...request, attempts };
  }
  usage(p: Principal, before: number, limit: number) {
    return this.#db.transaction(() => this.readUsage(p, before, limit)).immediate();
  }
  private readUsage(p: Principal, before: number, limit: number) {
    this.policy(p);
    this.#expire(p.team, Date.now());
    const requests = this.#db
      .query<Row, (string | number)[]>(
        "SELECT seq AS cursor,id,state,started,finished,primary_model FROM requests WHERE team=? AND seq<? ORDER BY seq DESC LIMIT ?",
      )
      .all(p.team, before, limit + 1);
    const totals = this.#db
      .query<Row, (string | number)[]>(
        "SELECT COUNT(*) AS attempts,COALESCE(SUM(input),0) AS reported_input_tokens,COALESCE(SUM(output),0) AS reported_output_tokens,COUNT(CASE WHEN input IS NULL OR output IS NULL THEN 1 END) AS unknown_usage_attempts,COALESCE(SUM(cost),0) AS known_cost_usd,COUNT(CASE WHEN cost IS NULL THEN 1 END) AS unknown_cost_attempts,COUNT(CASE WHEN n>1 THEN 1 END) AS retries,COALESCE(SUM(expected_input),0) AS estimated_input_tokens,COALESCE(SUM(expected_output),0) AS reserved_output_tokens FROM attempts WHERE team=?",
      )
      .get(p.team);
    const completed = this.#db
      .query<Row, (string | number)[]>(
        "SELECT COUNT(*) AS requests,COUNT(CASE WHEN state='completed' THEN 1 END) AS completed FROM requests WHERE team=?",
      )
      .get(p.team);
    const models = this.#db
      .query<Row, (string | number)[]>(
        "SELECT provider,model,effort,COUNT(*) AS calls,SUM(input) AS reported_input_tokens,SUM(output) AS reported_output_tokens,SUM(cost) AS known_cost_usd,COUNT(CASE WHEN input IS NULL OR output IS NULL THEN 1 END) AS unknown_usage_attempts FROM attempts WHERE team=? GROUP BY provider,model,effort ORDER BY provider,model,effort",
      )
      .all(p.team);
    const byPrimaryRoute = this.#db
      .query<Row, [string]>(`WITH per_run AS (
      SELECT r.id,r.primary_model,r.state,COUNT(a.n) AS calls,
        COUNT(CASE WHEN a.n IS NOT NULL AND (a.input IS NULL OR a.output IS NULL) THEN 1 END) AS missing_counts,
        COUNT(CASE WHEN a.n IS NOT NULL AND a.cost IS NULL THEN 1 END) AS missing_cost,
        COALESCE(SUM(a.input+a.output),0) AS tokens,COALESCE(SUM(a.cost),0) AS cost,
        SUM(a.input-a.expected_input) AS input_delta
      FROM requests r LEFT JOIN attempts a ON a.team=r.team AND a.request=r.id
      WHERE r.team=? AND r.primary_model IS NOT NULL AND r.state!='running' GROUP BY r.id)
      SELECT primary_model,COUNT(*) AS requests,SUM(state='completed') AS completed,
        SUM(MAX(calls-1,0)) AS retries,0 AS orchestration_model_tokens,
        CASE WHEN SUM(missing_counts)=0 THEN 1.0*SUM(tokens)/NULLIF(SUM(state='completed'),0) END AS tokens_per_completed,
        CASE WHEN SUM(missing_cost)=0 THEN SUM(cost)/NULLIF(SUM(state='completed'),0) END AS usd_per_completed,
        SUM(input_delta) AS observed_minus_estimated_input_tokens
      FROM per_run GROUP BY primary_model ORDER BY primary_model`)
      .all(p.team);
    const page = requests.slice(0, limit);
    return {
      team: p.team,
      totals: { ...completed, ...totals },
      models,
      by_primary_route: byPrimaryRoute,
      requests: page,
      next_before: requests.length > limit ? page.at(-1)?.cursor : null,
    };
  }
}
