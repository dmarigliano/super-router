import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "../config.ts";
import { providerId, type TeamPolicy } from "./credentials.ts";
import { gatewayHandler } from "./server.ts";
import { GatewayStore } from "./store.ts";

const help = `Super Router • Intelligent AI Gateway & Token Optimization Engine

super-router-api init --state DIR --key-file FILE
super-router-api team-create --team ID --providers openai-api,anthropic-api [--models provider/model,...] [--regions region,...] [--rpm 60] [--concurrency 4] [--agents-file FILE] [--grant-read-input]
super-router-api team-policy --team ID --providers LIST [--models LIST] [--regions LIST] [--rpm N] [--concurrency N] [--agents-file FILE] [--grant-read-input]
super-router-api issue-admin --team ID
super-router-api revoke --team ID --id ACCESS_KEY_ID
super-router-api serve --config FILE [--port 8787] [--circuit-threshold 3] [--cooldown-ms 30000]

All commands require --state and --key-file. Put the private key outside the database directory. Commands that issue an access credential print it once. Serve binds to loopback for a local client or an HTTPS reverse proxy.`;
function number(v: string | undefined, fallback: number, min: number, max: number) {
  const n = v === undefined ? fallback : Number(v);
  if (!Number.isSafeInteger(n) || n < min || n > max)
    throw new Error("Numeric option outside supported range");
  return n;
}
function required(s: string | undefined, label: string) {
  if (!s) throw new Error(`Missing --${label}`);
  return s;
}
async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === "help" || command === "--help") {
    console.log(help);
    return;
  }
  const { values: o } = parseArgs({
    args,
    options: {
      state: { type: "string" },
      "key-file": { type: "string" },
      config: { type: "string" },
      team: { type: "string" },
      providers: { type: "string" },
      models: { type: "string" },
      regions: { type: "string" },
      "agents-file": { type: "string" },
      "grant-read-input": { type: "boolean" },
      rpm: { type: "string" },
      concurrency: { type: "string" },
      port: { type: "string" },
      id: { type: "string" },
      "circuit-threshold": { type: "string" },
      "cooldown-ms": { type: "string" },
    },
  });
  const store = new GatewayStore(
    required(o.state, "state"),
    required(o["key-file"], "key-file"),
    command === "init",
  );
  let serving = false;
  try {
    switch (command) {
      case "init":
        console.log(JSON.stringify({ initialized: true }));
        break;
      case "team-create":
      case "team-policy": {
        const team = required(o.team, "team");
        const policy: TeamPolicy = {
          providers: required(o.providers, "providers").split(",").map(providerId),
          models: o.models?.split(",") ?? [],
          regions: o.regions?.split(",") ?? [],
          ...(o["agents-file"]
            ? { agents: JSON.parse(readFileSync(o["agents-file"], "utf8")) }
            : {}),
          ...(o["grant-read-input"] ? { readInput: true } : {}),
          perMinute: number(o.rpm, 60, 1, 100000),
          concurrency: number(o.concurrency, 4, 1, 100000),
        };
        if (command === "team-create") console.log(JSON.stringify(store.createTeam(team, policy)));
        else {
          store.updateTeam(team, policy);
          console.log(JSON.stringify({ updated: true }));
        }
        break;
      }
      case "issue-admin":
        console.log(JSON.stringify(store.issue(required(o.team, "team"), "admin")));
        break;
      case "revoke":
        console.log(
          JSON.stringify({ revoked: store.revoke(required(o.team, "team"), required(o.id, "id")) }),
        );
        break;
      case "serve": {
        const config = loadConfig(process.cwd(), resolve(required(o.config, "config")));
        if (config.dryRun)
          throw new Error("The team gateway requires real HTTP provider execution");
        const circuit = {
          threshold: number(o["circuit-threshold"], 3, 1, 1000),
          cooldownMs: number(o["cooldown-ms"], 30000, 1, 3600000),
        };
        const server = Bun.serve({
          hostname: "127.0.0.1",
          port: number(o.port, 8787, 0, 65535),
          maxRequestBodySize: 256 * 1024,
          idleTimeout: Math.min(
            255,
            Math.max(15, Math.ceil(config.budget.maxDurationMs / 1000) + 5),
          ),
          fetch: gatewayHandler(store, config, circuit),
        });
        serving = true;
        console.log(JSON.stringify({ url: new URL("/v1", server.url).href, policy: "legacy" }));
        const stop = async () => {
          await server.stop();
          store.close();
        };
        process.once("SIGTERM", stop);
        process.once("SIGINT", stop);
        break;
      }
      default:
        throw new Error("Unknown gateway command");
    }
  } finally {
    if (!serving) store.close();
  }
}
main().catch((e) => {
  console.error(e instanceof Error ? e.message : "Gateway startup failed");
  process.exitCode = 1;
});
