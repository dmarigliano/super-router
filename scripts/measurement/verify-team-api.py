"""Verify a Phase 5 receipt independently, using only the Python standard library."""

import argparse
import hashlib
import json
from collections import Counter
from pathlib import Path


# Expected SDK status and provider dispatch count for each part of the approved experiment.
SCENARIOS = {
    "simultaneous-identical": (200, 1),
    "rotated-provider-key": (200, 1),
    "failed-rotation-preserves-working-key": (200, 1),
    "revoked-provider-key": (503, 0),
    "unaffected-by-other-provider-revocation": (200, 1),
    "revoked-gateway-token": (401, 0),
    "real-upstream-key-rejection": (502, 1),
    "replacement-access-token": (200, 1),
    "authorized-fallback": (200, 2),
    "privacy-before-dispatch": (404, 0),
    "region-revoked-before-fallback": (503, 1),
    "region-restored-circuit-still-open": (503, 0),
    "restore-region": (200, 1),
    "revoked-access-after-dispatch": (401, 1),
    "rotated-provider-after-dispatch": (403, 1),
    "fail-without-foreign-fallback": (503, 1),
    "open-circuit": (503, 1),
    "open-circuit-no-dispatch": (503, 0),
    "healthy-team-during-other-circuit": (200, 1),
    "half-open-probe": (200, 1),
    "concurrency-holder": (200, 1),
    "concurrency-limit": (429, 0),
    "call-rate-limit": (429, 0),
    "other-team-rate-limit": (200, 1),
}
ACCOUNTS = {
    "alpha/openai": "alpha-primary",
    "alpha/rotated": "alpha-primary",
    "alpha/invalid": "alpha-primary",
    "alpha/anthropic": "alpha-secondary",
    "beta/openai": "beta-primary",
}


def sha(value):
    return hashlib.sha256(value).hexdigest()


def verify(data):
    assert data["schema"] == 1 and data["complete"] is True
    rows, details, attempts = data["requests"], data["details"], data["wire"]
    wire = {a["attempt"]: a for a in attempts}
    all_ids = [r["id"] for r in rows if r["id"]]
    assert len(wire) == len(attempts)
    assert len(all_ids) == len(set(all_ids)) and set(all_ids) == set(details)
    counts = Counter(r["scenario"] for r in rows)
    assert counts == Counter(
        {name: 2 if name == "simultaneous-identical" else 1 for name in SCENARIOS}
    )
    seen, fingerprints, result = set(), {}, {}
    for team, report in data["usage"].items():
        assert report["team"] == team
        team_rows = [r for r in rows if r["team"] == team]
        listed = {r["id"]: r["state"] for r in report["requests"]}
        assert set(listed) == {r["id"] for r in team_rows if r["id"]}
        known_input = known_output = unknown = n_calls = delivered = inferred = (
            retries
        ) = 0
        for row in team_rows:
            rid, scenario = row["id"], row["scenario"]
            status, expected_count = SCENARIOS[scenario]
            detail = details[rid] if rid else {"attempts": []}
            assert (
                row["status"] == status and len(detail["attempts"]) == expected_count
            ), scenario
            if rid:
                assert listed[rid] == detail["state"]
                assert (detail["state"] == "completed") == (status == 200)
            for index, att in enumerate(detail["attempts"], 1):
                assert index == att["n"]
                aid = f"{rid}.{index}"
                assert aid not in seen
                seen.add(aid)
                item = wire[aid]
                label = data["credentials"][att["credential_version"]]
                assert label == item["credential"] and label.startswith(team + "/")
                assert item["upstream_account"] == ACCOUNTS[label]
                fingerprint = item["key_fingerprint"]
                assert fingerprints.setdefault(label, fingerprint) == fingerprint
                anthropic = item["upstream_path"] == "/v1/messages"
                assert (item["upstream_path"], att["provider"]) == (
                    ("/v1/messages", "anthropic-api")
                    if label == "alpha/anthropic"
                    else ("/v1/responses", "openai-api")
                )
                native = item["usage"]
                inp, out = native.get("input_tokens"), native.get("output_tokens")
                if anthropic and inp is not None:
                    inp += native.get("cache_read_input_tokens", 0) + native.get(
                        "cache_creation_input_tokens", 0
                    )
                assert (inp, out) == (att["input"], att["output"]), aid
                assert (att["state"] == "completed") == (item["status"] == 200)
                if item["status"] == 200:
                    assert not item["injected"] and inp > 0 and out > 0
                    inferred += 1
                known_input += inp or 0
                known_output += out or 0
                unknown += int(inp is None or out is None)
                n_calls += 1
                retries += int(index > 1)
            if status == 200:
                last = detail["attempts"][-1]
                assert (
                    row["answer"].strip().rstrip(".!") == "4"
                    and last["state"] == "completed"
                )
                assert (row["input"], row["output"]) == (last["input"], last["output"])
                delivered += 1
            else:
                assert "answer" not in row
            if scenario in (
                "rotated-provider-after-dispatch",
                "revoked-access-after-dispatch",
            ):
                assert wire[rid + ".1"]["status"] == 200
            if scenario == "authorized-fallback":
                assert [wire[rid + "." + str(i)]["credential"] for i in (1, 2)] == [
                    "alpha/rotated",
                    "alpha/anthropic",
                ]
        totals = report["totals"]
        metrics = dict(
            requests=len(listed),
            completed=delivered,
            attempts=n_calls,
            retries=retries,
            reported_input_tokens=known_input,
            reported_output_tokens=known_output,
            unknown_usage_attempts=unknown,
        )
        assert all(totals[name] == value for name, value in metrics.items()), team
        assert sum(m["calls"] for m in report["models"]) == n_calls
        assert sum(a["completed"] for a in report["by_primary_route"]) == delivered
        assert all(
            a["tokens_per_completed"] is None
            for a in report["by_primary_route"]
            if a["primary_model"]
        )
        result[team] = dict(
            metrics,
            sdk_requests=len(team_rows),
            native_completions=inferred,
            withheld=inferred - delivered,
        )
    assert set(result) == {"alpha", "beta"} and seen == set(wire)
    assert len(fingerprints) == len(set(fingerprints.values())) == len(ACCOUNTS)
    pair = [r for r in rows if r["scenario"] == "simultaneous-identical"]
    a, b = [wire[r["id"] + ".1"] for r in pair]
    assert {r["team"] for r in pair} == set(result) and a["body_sha256"] == b[
        "body_sha256"
    ]
    overlap = min(a["end_us"], b["end_us"]) - max(a["start_us"], b["start_us"])
    assert overlap > 0 and overlap == data["checks"]["simultaneous"]["overlap_us"]
    assert Counter((x["status"], x["injected"]) for x in attempts) == {
        (200, False): 14,
        (503, True): 4,
        (401, False): 1,
    }
    checks = data["checks"]
    assert all(checks.values()) and checks["sqlite_and_log_secret_scan"]["matches"] == 0
    probes = checks["independent_upstream_accounts"]
    assert len(probes) == 3 and {p["account"] for p in probes} == set(ACCOUNTS.values())
    assert all(
        p["status"] == 401 and ACCOUNTS[p["foreign_key"]] != p["account"]
        for p in probes
    )
    ctl = data["http_controls"]
    for row in pair:
        path = "/usage/" + row["id"]
        assert any(
            e["team"] != row["team"] and e["path"] == path and e["status"] == 404
            for e in ctl
        )
        assert any(
            e["team"] == row["team"]
            and e["path"] == path
            and e.get("state") == "completed"
            for e in ctl
        )
    assert any(
        e["role"] == "client" and e["method"] == "PUT" and e["status"] == 403
        for e in ctl
    )
    assert any(e["method"] == "PUT" and e["status"] == 422 for e in ctl)
    assert (
        sum(
            e["role"] == "client" and e["path"] == "/usage" and e["status"] == 401
            for e in ctl
        )
        >= 2
    )
    for team, values in checks["restart_preserves_data_and_revocation"].items():
        assert (
            values["before"]
            == values["after"]
            == sha(json.dumps(data["usage"][team], sort_keys=True).encode())
        )
    discovery = data["discovery"]
    assert all(e["account"] == ACCOUNTS[e["credential"]] for e in discovery)
    assert Counter(e["status"] for e in discovery) == {200: 6, 401: 1}
    catalogs = data["model_lists"]
    primary, secondary = "openai-api/pilot-text", "anthropic-api/pilot-text"
    assert catalogs[0] == {
        "team": "alpha",
        "models": {primary: "provider-listed", secondary: "provider-listed"},
    }
    assert all(
        e["models"] == {primary: "provider-listed"}
        for e in catalogs
        if e["team"] == "beta"
    )
    assert any(e["team"] == "alpha" and not e["models"] for e in catalogs)
    return {
        "gateway_revision": data["gateway_revision"],
        "sdk": data["sdk"],
        "checks": len(checks),
        "provider_attempts": len(wire),
        "sdk_requests": len(rows),
        "overlap_us": overlap,
        "teams": result,
        "simultaneous_tokens": [[r["input"], r["output"]] for r in pair],
        "catalog_requests": len(discovery),
        "injected_503": 4,
        "native_401": 1,
        "secret_scan": checks["sqlite_and_log_secret_scan"],
    }


def main():
    if not __debug__:
        raise RuntimeError("Run validation with Python assertions enabled")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("receipt", type=Path)
    parser.add_argument("--out", type=Path)
    args = parser.parse_args()
    raw = args.receipt.read_bytes()
    report = verify(json.loads(raw))
    report["receipt_sha256"] = sha(raw)
    encoded = json.dumps(report, indent=2) + "\n"
    if args.out:
        args.out.write_text(encoded)
    else:
        print(encoded, end="")


if __name__ == "__main__":
    main()
