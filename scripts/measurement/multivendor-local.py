"""Run an exact-answer acceptance check through the packaged team gateway and a real llama.cpp HTTPS server."""
import argparse
from contextlib import ExitStack
import json
import os
from pathlib import Path
import secrets
import socket
import ssl
import subprocess
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[2]


def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def spawn(stack, command, folder, name, env):
    log = stack.enter_context((folder / (name + ".log")).open("wb"))
    proc = subprocess.Popen(command, cwd=folder, env=env, stdout=log, stderr=log)

    def stop():
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=8)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
    stack.callback(stop)
    return proc


def ready(url, proc, context=None):
    for _ in range(120):
        if proc.poll() is not None:
            raise RuntimeError("Service exited before becoming ready")
        try:
            with urlopen(url, timeout=1, context=context):
                return
        except HTTPError as exc:
            if exc.code in (401, 404):
                return
        except (TimeoutError, URLError, ConnectionError):
            pass
        time.sleep(0.2)
    raise RuntimeError("Service readiness timed out")


def run(args, tmp, stack):
    key = secrets.token_urlsafe(32)
    keyfile = tmp / "provider.key"
    keyfile.write_text(key + "\n")
    keyfile.chmod(0o600)
    cert = tmp / "cert.pem"
    tlskey = tmp / "tls.key"
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                    "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost",
                    "-keyout", str(tlskey), "-out", str(cert)], check=True, capture_output=True)
    env = {**os.environ, "NODE_EXTRA_CA_CERTS": str(cert), "NO_PROXY": "127.0.0.1,localhost"}
    backend = port()
    root = "https://127.0.0.1:" + str(backend)
    llm = spawn(stack, [str(args.server.resolve()), "-m", str(args.model.resolve()), "--alias", "qwen-local",
                        "--host", "127.0.0.1", "--port", str(backend), "--api-key-file", str(keyfile),
                        "--ssl-cert-file", str(cert), "--ssl-key-file", str(tlskey),
                        "-c", "2048", "-np", "1", "--temp", "0", "--seed", "42", "-ngl", "0", "-t", "3"],
                tmp, "llama", env)
    ready(root + "/health", llm, ssl.create_default_context(cafile=str(cert)))
    cfg = json.loads((ROOT / "examples/team-api.config.json").read_text())
    for p in cfg["providers"]:
        p["enabled"] = p["id"] == "local-api"
        if p["enabled"]:
            p["baseUrl"] = root + "/v1"
    cfg["preferredProvider"] = "local-api"
    cfgpath = tmp / "router.json"
    cfgpath.write_text(json.dumps(cfg))
    opts = ["--state", str(tmp / "state"), "--key-file", str(tmp / "master")]
    cli = ["bun", str(ROOT / "bin/super-router-api.js")]

    def admin(cmd, *extra):
        return json.loads(subprocess.check_output(cli + [cmd, *opts, *extra], cwd=tmp, env=env))

    admin("init")
    alpha, beta = (admin("team-create", "--team", name, "--providers", "local-api")["token"]
                   for name in ("alpha", "beta"))
    gateway_port = port()
    base = "http://127.0.0.1:" + str(gateway_port) + "/v1"
    gateway = spawn(stack, cli + ["serve", *opts, "--config", str(cfgpath), "--port", str(gateway_port)], tmp, "gateway", env)
    ready(base + "/models", gateway)

    def request(token, method, path, body=None):
        req = Request(base + path, method=method, headers={"Authorization": "Bearer " + token,
                      "Content-Type": "application/json"}, data=json.dumps(body).encode() if body is not None else None)
        try:
            with urlopen(req, timeout=45) as res:
                return res.status, json.loads(res.read() or "null")
        except HTTPError as exc:
            return exc.code, json.loads(exc.read() or "null")

    status, grant = request(alpha, "PUT", "/credentials/local-api", {"api_key": key})
    assert status == 200 and grant["models"] == ["qwen-local"], (status, grant.get("error"))
    _, models = request(alpha, "GET", "/models")
    assert [m["id"] for m in models["data"]] == ["local-api/qwen-local"]
    body = {"model":"auto", "messages":[{"role":"user","content":"What is two plus two? Reply with just the single digit."}],
            "super_router_expected_text":"4","max_tokens":32}
    client_status, client = request(alpha, "POST", "/access-keys", {"role": "client"})
    assert client_status in (200, 201)
    start = time.monotonic_ns()
    status, res = request(client["token"], "POST", "/chat/completions", body)
    ms = (time.monotonic_ns() - start) // 1_000_000
    assert status == 200 and res["choices"][0]["message"]["content"] == "4", (status, res)
    assert res["super_router"]["verification"] == "exact-text"
    u = res["usage"]
    _, detail = request(client["token"], "GET", "/usage/" + res["id"])
    attempt, = detail["attempts"]
    assert attempt["state"] == "completed" and attempt["provider"] == "local-api"
    assert attempt["input"] == u["prompt_tokens"] > 0 and attempt["output"] == u["completion_tokens"] > 0
    _, beta_models = request(beta, "GET", "/models")
    denied, _ = request(beta, "POST", "/chat/completions", body)
    hidden, _ = request(beta, "GET", "/usage/" + res["id"])
    removed, _ = request(alpha, "DELETE", "/credentials/local-api")
    after_revoke, _ = request(client["token"], "POST", "/chat/completions", body)
    assert beta_models["data"] == [] and (denied, hidden, removed, after_revoke) == (503, 404, 204, 503)
    return {"backend":"llama.cpp over verified TLS", "weights":args.model.name, "route":res["model"],
            "availability":models["data"][0]["availability"], "selection":"auto", "client_role":"client",
            "answer":res["choices"][0]["message"]["content"], "verification":res["super_router"]["verification"],
            "attempts":1,"usage":u, "elapsed_ms":ms,"cost_usd":attempt["cost"],"cost_basis":attempt["cost_basis"],
            "cost_scope":"Configured local rate, excludes electricity and hardware.",
            "team_without_key":{"available_models":0,"generation_http":denied,"foreign_usage_http":hidden},
            "after_revocation_http":after_revoke,"commercial_cloud_inferences":0}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", type=Path, required=True)
    parser.add_argument("--server", type=Path, required=True)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as folder, ExitStack() as stack:
        print(json.dumps(run(args, Path(folder), stack), indent=2))
