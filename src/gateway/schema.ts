export const gatewaySchema = `
CREATE TABLE IF NOT EXISTS metadata (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS teams (id TEXT PRIMARY KEY, policy TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS access_keys (
 id TEXT PRIMARY KEY, team TEXT NOT NULL REFERENCES teams(id), role TEXT NOT NULL CHECK(role IN ('admin','client')),
 digest TEXT UNIQUE NOT NULL);
CREATE TABLE IF NOT EXISTS credentials (
 team TEXT NOT NULL REFERENCES teams(id), provider TEXT NOT NULL, version TEXT NOT NULL, secret TEXT NOT NULL, models TEXT NOT NULL, source TEXT NOT NULL,
 invalid INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0, until_ms INTEGER NOT NULL DEFAULT 0,
 epoch INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(team,provider));
CREATE TABLE IF NOT EXISTS requests (
 id TEXT PRIMARY KEY, team TEXT NOT NULL REFERENCES teams(id), seq INTEGER NOT NULL, access_id TEXT NOT NULL, started INTEGER NOT NULL,
 deadline INTEGER NOT NULL, finished INTEGER, state TEXT NOT NULL DEFAULT 'running', reason TEXT,
 primary_model TEXT, expected_input INTEGER, expected_output INTEGER, UNIQUE(team,id), UNIQUE(team,seq));
CREATE INDEX IF NOT EXISTS team_requests ON requests(team,started);
CREATE TABLE IF NOT EXISTS attempts (
 team TEXT NOT NULL, request TEXT NOT NULL, n INTEGER NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
 effort TEXT NOT NULL, version TEXT NOT NULL, epoch INTEGER NOT NULL, started INTEGER NOT NULL, finished INTEGER,
 state TEXT NOT NULL DEFAULT 'dispatched', expected_input INTEGER NOT NULL, expected_output INTEGER NOT NULL,
 expected_cost REAL NOT NULL, input INTEGER, output INTEGER, cache_read INTEGER, cache_write INTEGER, reasoning INTEGER,
 cost REAL, cost_basis TEXT, PRIMARY KEY(team,request,n), FOREIGN KEY(team,request) REFERENCES requests(team,id));
CREATE INDEX IF NOT EXISTS team_attempts ON attempts(team,provider,model);
`;
