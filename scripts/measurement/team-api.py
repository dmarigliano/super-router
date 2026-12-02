"""Exercise the packaged BYOK gateway with the official SDK and a real, independently keyed llama.cpp server."""

import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
import hashlib
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import secrets
import socket
import ssl
import subprocess
import tempfile
import threading
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen
import openai

ROOT = Path(__file__).resolve().parents[2]
PROMPT = "What is two plus two? Reply with just the single digit."
MODEL = "pilot-text"


def digest(value):
    return hashlib.sha256(value).hexdigest()


def port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def stop(proc):
    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=8)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)


def api(base, key, method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = Request(
        base + path,
        data=data,
        method=method,
        headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"},
    )
    try:
        with urlopen(req, timeout=30) as r:
            return r.status, json.loads(r.read() or "null")
    except HTTPError as e:
        return e.code, json.loads(e.read() or "null")


def sdk_call(client, model):
    start = time.monotonic_ns()
    try:
        resp = client.chat.completions.create(
            model=model, messages=[{"role": "user", "content": PROMPT}], max_tokens=32
        )
        content = resp.choices[0].message.content.strip()
        assert content.rstrip(".!") == "4", (
            "External arithmetic oracle rejected " + repr(content[:64])
        )
        assert (
            resp.usage
            and resp.usage.prompt_tokens > 0
            and resp.usage.completion_tokens > 0
        )
        return {
            "status": 200,
            "id": resp.id,
            "model": resp.model,
            "answer": content,
            "input": resp.usage.prompt_tokens,
            "output": resp.usage.completion_tokens,
            "elapsed_ms": (time.monotonic_ns() - start) // 1000000,
        }
    except openai.APIStatusError as e:
        return {
            "status": e.status_code,
            "error": e.response.json()["error"]["code"],
            "id": e.response.headers.get("x-request-id"),
            "elapsed_ms": (time.monotonic_ns() - start) // 1000000,
        }


def make_config(tmp, addr):
    cfg = json.loads((ROOT / "examples/providers.config.json").read_text())
    providers = []
    for p in cfg["providers"]:
        if p["id"] not in ("openai-api", "anthropic-api"):
            continue
        m = p["models"][0].copy()
        m.update(
            model=MODEL,
            displayName="Local Qwen inference",
            qualityPrior=0.97,
            latencyPriorMs=100,
            tools=[],
            supportedEfforts=["economy"],
            contextWindow=2048,
            maxOutputTokens=128,
            inputCostPerMillion=0,
            outputCostPerMillion=0,
            cachedInputCostPerMillion=0,
            cacheWriteInputCostPerMillion=0,
        )
        p.update(
            enabled=True,
            models=[m],
            defaultModel=MODEL,
            baseUrl=addr,
            region="local",
            sendEffort=False,
        )
        providers.append(p)
    f = tmp / "router.json"
    f.write_text(
        json.dumps(
            {
                "providers": providers,
                "preferredProvider": "openai-api",
                "budget": {
                    "maxInputTokens": 3000,
                    "maxOutputTokens": 128,
                    "maxCostUsd": 1,
                    "maxAttempts": 2,
                    "maxDurationMs": 18000,
                },
            }
        )
    )
    return f


def perform(args, tmp, stack, out):
    creds = {
        name: "test-" + secrets.token_urlsafe(32)
        for name in [
            "alpha/openai",
            "alpha/rotated",
            "alpha/anthropic",
            "beta/openai",
            "alpha/invalid",
            "ambient",
        ]
    }
    labels = {key: name for name, key in creds.items()}
    accounts = {
        "alpha-primary": ["alpha/openai", "alpha/rotated"],
        "alpha-secondary": ["alpha/anthropic"],
        "beta-primary": ["beta/openai"],
    }
    account_for = {
        label: account for account, grants in accounts.items() for label in grants
    }
    ports = {}
    for account, grants in accounts.items():
        backend = port()
        ports[account] = backend
        keys = tmp / (account + ".keys")
        keys.write_text("\n".join(creds[name] for name in grants) + "\n")
        keys.chmod(0o600)
        log = tmp / (account + ".log")
        logs = stack.enter_context(log.open("wb"))
        cmd = [
            str(args.server),
            "-m",
            str(args.model),
            "--alias",
            MODEL,
            "--host",
            "127.0.0.1",
            "--port",
            str(backend),
            "--api-key-file",
            str(keys),
            "-c",
            "2048",
            "-np",
            "1",
            "--temp",
            "0",
            "--seed",
            "42",
            "-ngl",
            "0",
            "-t",
            "3",
        ]
        engine = subprocess.Popen(cmd, stdout=logs, stderr=logs)
        stack.callback(stop, engine)
        ready = False
        for _ in range(300):
            if engine.poll() is not None:
                raise RuntimeError(
                    "Inference server startup failed: " + log.read_text()[-900:]
                )
            try:
                with urlopen(
                    "http://127.0.0.1:" + str(backend) + "/health", timeout=1
                ) as resp:
                    ready = resp.status == 200
            except OSError:
                pass
            if ready:
                break
            time.sleep(0.2)
        assert ready
    probes = []
    for other, label in [
        ("alpha-primary", "beta/openai"),
        ("beta-primary", "alpha/openai"),
        ("alpha-secondary", "alpha/openai"),
    ]:
        status, _ = api(
            "http://127.0.0.1:" + str(ports[other]), creds[label], "GET", "/v1/models"
        )
        assert status == 401
        probes.append({"account": other, "foreign_key": label, "status": status})
    out["checks"]["independent_upstream_accounts"] = probes
    seen = out["wire"]
    lock = threading.Lock()
    fault = Counter()
    control = {"pair": None, "hold": False}
    entered = threading.Event()
    release = threading.Event()
    start = time.monotonic_ns()

    def tick():
        return (time.monotonic_ns() - start) // 1000

    class Witness(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            raw = self.headers.get("x-api-key") or self.headers.get(
                "authorization", ""
            ).removeprefix("Bearer ")
            label = labels.get(raw, "unexpected")
            account = account_for.get(label, "alpha-primary")
            conn = http.client.HTTPConnection("127.0.0.1", ports[account], timeout=10)
            try:
                conn.request(
                    "GET",
                    self.path,
                    headers={
                        k: v
                        for k, v in self.headers.items()
                        if k.lower()
                        in ("x-api-key", "authorization", "anthropic-version")
                    },
                )
                r = conn.getresponse()
                status, data = r.status, r.read()
            finally:
                conn.close()
            catalog = json.loads(data)
            with lock:
                out["discovery"].append(
                    {
                        "credential": label,
                        "account": account,
                        "status": status,
                        "models": [m["id"] for m in catalog.get("data", [])],
                    }
                )
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_POST(self):
            body = self.rfile.read(int(self.headers.get("content-length", "0")))
            secret = self.headers.get("x-api-key") or self.headers.get(
                "authorization", ""
            ).removeprefix("Bearer ")
            label = labels.get(secret, "unexpected")
            account = account_for.get(label, "alpha-primary")
            attempt = self.headers.get("x-client-request-id")
            started = tick()
            with lock:
                barrier = control["pair"]
                inject = fault[label] > 0
                if inject:
                    fault[label] -= 1
                hold = control["hold"] == label
            if barrier:
                barrier.wait(timeout=10)
            if hold:
                entered.set()
                release.wait(timeout=10)
            if inject:
                status, data = (
                    503,
                    b'{"error":{"message":"controlled transient failure"}}',
                )
            else:
                conn = http.client.HTTPConnection(
                    "127.0.0.1", ports[account], timeout=15
                )
                try:
                    headers = {
                        k: v
                        for k, v in self.headers.items()
                        if k.lower()
                        in (
                            "authorization",
                            "x-api-key",
                            "anthropic-version",
                            "content-type",
                            "x-client-request-id",
                        )
                    }
                    conn.request("POST", self.path, body=body, headers=headers)
                    res = conn.getresponse()
                    status, data = res.status, res.read()
                finally:
                    conn.close()
            payload = json.loads(data)
            counts = payload.get("usage") or {}
            row = {
                "attempt": attempt,
                "credential": label,
                "upstream_account": account,
                "key_fingerprint": digest(secret.encode())[:16],
                "upstream_path": self.path,
                "body_sha256": digest(body),
                "status": status,
                "injected": inject,
                "start_us": started,
                "end_us": tick(),
                "usage": {
                    k: v
                    for k, v in counts.items()
                    if k
                    in (
                        "input_tokens",
                        "output_tokens",
                        "cache_read_input_tokens",
                        "cache_creation_input_tokens",
                        "input_tokens_details",
                        "output_tokens_details",
                    )
                },
            }
            with lock:
                seen.append(row)
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    witness = ThreadingHTTPServer(("127.0.0.1", 0), Witness)
    cert = tmp / "cert.pem"
    priv = tmp / "tls-key.pem"
    subprocess.run(
        [
            "openssl",
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "1",
            "-subj",
            "/CN=localhost",
            "-addext",
            "subjectAltName=IP:127.0.0.1,DNS:localhost",
            "-keyout",
            str(priv),
            "-out",
            str(cert),
        ],
        check=True,
        capture_output=True,
    )
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert, priv)
    witness.socket = context.wrap_socket(witness.socket, server_side=True)
    threading.Thread(target=witness.serve_forever, daemon=True).start()
    stack.callback(witness.server_close)
    stack.callback(witness.shutdown)
    config = make_config(tmp, "https://127.0.0.1:" + str(witness.server_address[1]))
    directory = tmp / "state"
    keyfile = tmp / "master"
    baseargs = ["bun", str(ROOT / "bin/super-router-api.js")]
    env = {
        **os.environ,
        "NODE_EXTRA_CA_CERTS": str(cert),
        "OPENAI_API_KEY": creds["ambient"],
        "ANTHROPIC_API_KEY": creds["ambient"],
        "NO_PROXY": "127.0.0.1,localhost",
    }

    def cli(command, *flags):
        return json.loads(
            subprocess.check_output(
                baseargs
                + [
                    command,
                    "--state",
                    str(directory),
                    "--key-file",
                    str(keyfile),
                    *flags,
                ],
                env=env,
                cwd=tmp,
                text=True,
            )
        )

    cli("init")

    def policy(team, create=False, regions="local", rpm=200, concurrency=4):
        return cli(
            "team-create" if create else "team-policy",
            "--team",
            team,
            "--providers",
            "openai-api,anthropic-api" if team == "alpha" else "openai-api",
            "--regions",
            regions,
            "--rpm",
            str(rpm),
            "--concurrency",
            str(concurrency),
        )

    admins = {t: policy(t, True)["token"] for t in ("alpha", "beta")}
    gwlog = stack.enter_context((tmp / "gateway.log").open("ab"))

    def serve():
        proc = subprocess.Popen(
            baseargs
            + [
                "serve",
                "--state",
                str(directory),
                "--key-file",
                str(keyfile),
                "--config",
                str(config),
                "--port",
                "0",
                "--circuit-threshold",
                "2",
                "--cooldown-ms",
                "3000",
            ],
            env=env,
            cwd=tmp,
            stdout=subprocess.PIPE,
            stderr=gwlog,
            text=True,
        )
        stack.callback(stop, proc)
        line = proc.stdout.readline()
        if not line:
            raise RuntimeError(
                "Gateway startup failed: " + (tmp / "gateway.log").read_text()[-500:]
            )
        return proc, json.loads(line)["url"]

    gw, base = serve()

    def observed(t, role, token, method, path, body=None):
        status, obj = api(base, token, method, path, body)
        event = {"team": t, "role": role, "method": method, "path": path, "status": status}
        if isinstance(obj, dict):
            for field in ("source", "version", "models", "state"):
                if field in obj and not path.startswith("/usage?"):
                    event[field] = obj[field]
            if "error" in obj:
                event["error"] = obj["error"]["code"]
        out["http_controls"].append(event)
        return status, obj

    def endpoint(t, method, path, body=None, status=200):
        s, obj = observed(t, "admin", admins[t], method, path, body)
        assert s == status, (method, path, s, obj)
        return obj

    versions = {}

    def register(t, name, label, declared=False):
        body = {"api_key": creds[label]}
        if declared:
            body["models"] = [MODEL]
        v = endpoint(t, "PUT", "/credentials/" + name, body)
        assert v["source"] == (
            "team-declared" if declared else "provider-listed"
        ) and v["models"] == [MODEL]
        versions[v["version"]] = label

    register("alpha", "openai-api", "alpha/openai")
    register("alpha", "anthropic-api", "alpha/anthropic")
    register("beta", "openai-api", "beta/openai")
    access = {t: endpoint(t, "POST", "/access-keys", {}, 201) for t in admins}
    all_tokens = [*admins.values(), *[k["token"] for k in access.values()]]

    def client(token):
        c = openai.OpenAI(base_url=base, api_key=token, max_retries=0, timeout=25)
        stack.callback(c.close)
        return c

    clients = {t: client(v["token"]) for t, v in access.items()}

    def models(t):
        listed = {m.id: m.availability for m in clients[t].models.list()}
        out["model_lists"].append({"team": t, "models": listed})
        return sorted(listed)

    oa = "openai-api/" + MODEL
    an = "anthropic-api/" + MODEL
    assert models("alpha") == sorted([oa, an]) and models("beta") == [oa]
    rows = out["requests"]
    checks = out["checks"]

    def call(t, scenario, model=oa, expected=200):
        row = sdk_call(clients[t], model)
        rows.append({"team": t, "scenario": scenario, **row})
        assert row["status"] == expected, (scenario, row)
        return row

    control["pair"] = threading.Barrier(2)
    with ThreadPoolExecutor(max_workers=2) as pool:
        pair = list(
            pool.map(lambda t: call(t, "simultaneous-identical"), ["alpha", "beta"])
        )
    control["pair"] = None
    paired = seen[:2]
    assert (
        len(paired) == 2
        and paired[0]["body_sha256"] == paired[1]["body_sha256"]
        and max(r["start_us"] for r in paired) < min(r["end_us"] for r in paired)
    )
    assert pair[0]["id"] != pair[1]["id"]
    checks["simultaneous"] = {
        "overlap_us": min(r["end_us"] for r in paired)
        - max(r["start_us"] for r in paired),
        "identical_body": True,
        "separate_result_ids": True,
    }
    for i, t in enumerate(["alpha", "beta"]):
        assert (
            observed(t, "client", access[t]["token"], "GET", "/usage/" + pair[1 - i]["id"])[0]
            == 404
        )
    assert (
        observed(
            "beta", "client", access["beta"]["token"],
            "PUT",
            "/credentials/openai-api",
            {"api_key": creds["ambient"]},
        )[0]
        == 403
    )
    checks["result_and_admin_isolation"] = True
    register("alpha", "openai-api", "alpha/rotated")
    call("alpha", "rotated-provider-key")
    endpoint(
        "alpha",
        "PUT",
        "/credentials/openai-api",
        {"api_key": creds["alpha/invalid"]},
        422,
    )
    call("alpha", "failed-rotation-preserves-working-key")
    checks["provider_entitlements_and_failed_rotation"] = True
    endpoint("alpha", "DELETE", "/credentials/openai-api", status=204)
    before = len(seen)
    call("alpha", "revoked-provider-key", expected=503)
    assert len(seen) == before and models("alpha") == [an]
    assert endpoint("alpha", "GET", "/usage/" + pair[0]["id"])["state"] == "completed"
    call("beta", "unaffected-by-other-provider-revocation")
    checks["provider_revocation_preserved_history"] = True
    endpoint("beta", "DELETE", "/access-keys/" + access["beta"]["id"], status=204)
    before = len(seen)
    call("beta", "revoked-gateway-token", expected=401)
    assert (
        observed("beta", "client", access["beta"]["token"], "GET", "/usage")[0] == 401
        and len(seen) == before
    )
    old = access["beta"]
    access["beta"] = endpoint("beta", "POST", "/access-keys", {}, 201)
    all_tokens.append(access["beta"]["token"])
    clients["beta"] = client(access["beta"]["token"])
    assert endpoint("beta", "GET", "/usage/" + pair[1]["id"])["state"] == "completed"
    register("alpha", "openai-api", "alpha/invalid", declared=True)
    call("alpha", "real-upstream-key-rejection", expected=502)
    assert models("alpha") == [an]
    register("alpha", "openai-api", "alpha/rotated")
    call("beta", "replacement-access-token")
    checks["independent_revocation_and_rotation"] = True
    fault["alpha/rotated"] = 1
    fallback = call("alpha", "authorized-fallback", "auto")
    assert fallback["model"] == an
    policy("alpha", regions="eu-only")
    before = len(seen)
    assert models("alpha") == []
    call("alpha", "privacy-before-dispatch", "auto", 404)
    assert len(seen) == before
    policy("alpha")
    # Change permissions after the first dispatch but before its failed response can select a fallback.
    control["hold"] = "alpha/rotated"
    fault["alpha/rotated"] = 1
    entered.clear()
    release.clear()
    before = len(seen)
    with ThreadPoolExecutor(max_workers=1) as pool:
        current = pool.submit(
            call, "alpha", "region-revoked-before-fallback", "auto", 503
        )
        assert entered.wait(8)
        policy("alpha", regions="eu-only")
        release.set()
        current.result()
    control["hold"] = False
    assert len(seen) == before + 1
    policy("alpha")
    # Two injected failures opened this primary circuit. A grant change cannot clear its cooldown.
    before = len(seen)
    call("alpha", "region-restored-circuit-still-open", expected=503)
    assert len(seen) == before
    time.sleep(3.05)
    call("alpha", "restore-region")
    checks["scope_revalidated_between_attempts"] = True
    # A request already dispatched may incur usage. Never deliver its text to a revoked principal.
    temporary = endpoint("beta", "POST", "/access-keys", {}, 201)
    all_tokens.append(temporary["token"])
    short_client = client(temporary["token"])
    control["hold"] = "beta/openai"
    entered.clear()
    release.clear()
    with ThreadPoolExecutor(max_workers=1) as pool:
        current = pool.submit(sdk_call, short_client, oa)
        assert entered.wait(8)
        endpoint("beta", "DELETE", "/access-keys/" + temporary["id"], status=204)
        release.set()
        cancelled = current.result()
    assert cancelled["status"] == 401 and "answer" not in cancelled
    rows.append(
        {"team": "beta", "scenario": "revoked-access-after-dispatch", **cancelled}
    )
    control["hold"] = False
    control["hold"] = "alpha/rotated"
    entered.clear()
    release.clear()
    with ThreadPoolExecutor(max_workers=1) as pool:
        current = pool.submit(call, "alpha", "rotated-provider-after-dispatch", oa, 403)
        assert entered.wait(8)
        register("alpha", "openai-api", "alpha/rotated")
        release.set()
        current.result()
    control["hold"] = False
    checks["inflight_revocation_withheld_results"] = True
    fault["beta/openai"] = 2
    call("beta", "fail-without-foreign-fallback", "auto", 503)
    call("beta", "open-circuit", "auto", 503)
    before = len(seen)
    call("beta", "open-circuit-no-dispatch", "auto", 503)
    assert len(seen) == before
    call("alpha", "healthy-team-during-other-circuit")
    time.sleep(3.05)
    call("beta", "half-open-probe")
    assert models("beta") == [oa]
    checks["fallback_privacy_and_circuit"] = True
    policy("beta", concurrency=1)
    entered.clear()
    release.clear()
    control["hold"] = "beta/openai"
    with ThreadPoolExecutor(max_workers=1) as pool:
        first = pool.submit(call, "beta", "concurrency-holder")
        assert entered.wait(8)
        call("beta", "concurrency-limit", expected=429)
        release.set()
        first.result()
    control["hold"] = False
    policy("beta", rpm=1)
    before = len(seen)
    call("beta", "call-rate-limit", expected=429)
    assert len(seen) == before
    call("alpha", "other-team-rate-limit")
    policy("beta")
    checks["team_rate_and_concurrency_limits"] = True
    raw_usage = {t: endpoint(t, "GET", "/usage?limit=100") for t in admins}
    details = {}
    for team, report in raw_usage.items():
        reported = [0, 0]
        unknown = 0
        attempts = 0
        for request in report["requests"]:
            detail = endpoint(team, "GET", "/usage/" + request["id"])
            details[request["id"]] = detail
            assert (request["id"], team) in [
                (row.get("id"), row["team"]) for row in rows
            ]
            for att in detail["attempts"]:
                attempts += 1
                matches = [
                    s
                    for s in seen
                    if s["attempt"] == request["id"] + "." + str(att["n"])
                ]
                assert len(matches) == 1, (request, att, matches)
                w = matches[0]
                assert w["upstream_account"] == account_for.get(
                    w["credential"], "alpha-primary"
                )
                assert (
                    w["credential"].startswith(team + "/")
                    and versions[att["credential_version"]] == w["credential"]
                )
                u = w["usage"]
                inp = u.get("input_tokens")
                if inp is not None and w["upstream_path"] == "/v1/messages":
                    inp += u.get("cache_read_input_tokens", 0) + u.get(
                        "cache_creation_input_tokens", 0
                    )
                assert (inp, u.get("output_tokens")) == (att["input"], att["output"])
                reported[0] += inp or 0
                reported[1] += u.get("output_tokens") or 0
                unknown += int(inp is None or "output_tokens" not in u)
        tot = report["totals"]
        assert (reported[0], reported[1], unknown, attempts) == (
            tot["reported_input_tokens"],
            tot["reported_output_tokens"],
            tot["unknown_usage_attempts"],
            tot["attempts"],
        )
        assert report["by_primary_route"] and report["models"]
    assert sum(r["totals"]["attempts"] for r in raw_usage.values()) == len(seen)
    f = details[fallback["id"]]["attempts"]
    assert [versions[v["credential_version"]] for v in f] == [
        "alpha/rotated",
        "alpha/anthropic",
    ]
    assert not any(s["credential"] in ("ambient", "unexpected") for s in seen)
    out["usage"] = raw_usage
    out["details"] = details
    checks["all_attempts_reconciled"] = True
    stop(gw)
    gw, base = serve()
    persistence = {}
    for t, report in raw_usage.items():
        reopened = endpoint(t, "GET", "/usage?limit=100")
        assert reopened == report
        persistence[t] = {
            "before": digest(json.dumps(report, sort_keys=True).encode()),
            "after": digest(json.dumps(reopened, sort_keys=True).encode()),
        }
    assert observed("beta", "client", old["token"], "GET", "/usage")[0] == 401
    stop(gw)
    checks["restart_preserves_data_and_revocation"] = persistence
    raw_files = [*directory.glob("gateway.sqlite*"), tmp / "gateway.log"]
    assert all(
        v.encode() not in path.read_bytes()
        for path in raw_files
        for v in [*creds.values(), *all_tokens, PROMPT]
    )
    checks["sqlite_and_log_secret_scan"] = {
        "files": len(raw_files),
        "provider_and_access_secrets": len(creds) + len(all_tokens),
        "matches": 0,
    }
    out["credentials"] = {v: k for v, k in versions.items()}
    out["complete"] = True


def main():
    if not __debug__:
        raise RuntimeError("Run validation with Python assertions enabled")
    p = argparse.ArgumentParser()
    p.add_argument("--server", type=Path, required=True)
    p.add_argument("--model", type=Path, required=True)
    p.add_argument("--out", type=Path, required=True)
    a = p.parse_args()
    a.server = a.server.resolve()
    a.model = a.model.resolve()
    out = {
        "schema": 1,
        "complete": False,
        "gateway_revision": subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=ROOT, text=True
        ).strip(),
        "sdk": "openai-python " + openai.__version__,
        "inference_build": subprocess.check_output(
            [str(a.server), "--version"], stderr=subprocess.STDOUT, text=True
        )
        .strip()
        .splitlines()[-2:],
        "model_sha256": digest(a.model.read_bytes()),
        "provider": "local llama.cpp inference via independently authenticated TLS witness",
        "billing": "local infrastructure; commercial accounts and invoices not measured",
        "checks": {},
        "requests": [],
        "wire": [],
        "discovery": [],
        "http_controls": [],
        "model_lists": [],
    }
    with a.out.open("x") as f:
        f.write(json.dumps(out))
    try:
        with (
            tempfile.TemporaryDirectory(prefix="team-api-proof-") as tmp,
            ExitStack() as stack,
        ):
            perform(a, Path(tmp), stack, out)
    finally:
        a.out.write_text(json.dumps(out, indent=2) + "\n")
    print(
        "Verified", len(out["checks"]), "checks,", len(out["wire"]), "provider attempts"
    )


if __name__ == "__main__":
    main()
