"""Build the frozen empirical profile from complete, replayable input and output receipts."""

import argparse
import hashlib
import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def read(path):
    return json.loads(path.read_text())


def require(value, message):
    if not value:
        raise ValueError(message)


def train(old1, old2, old3, new):
    cases = {c["id"]: c for c in read(ROOT / "evals/measurement-v1.json")}
    records = []
    phase3 = read(old3 / "evidencia.json")
    hits = [r for r in phase3["rows"] if (r.get("cache") or {}).get("result") == "hit"]
    require(
        phase3["complete"]
        and len(hits) == 3
        and all(r["nativeLaunches"] == 0 for r in hits),
        "phase 3 cache boundary",
    )
    for phase, folder, pattern in [
        (1, old1, "*.candidate.jsonl"),
        (2, old2, "*.candidate.jsonl"),
        (4, new, "*.json"),
    ]:
        for path in sorted(folder.glob(pattern)):
            if phase == 4:
                receipt = read(path)
                case = receipt["caseId"]
                strategy = receipt["arm"]
                events = receipt["events"]
                end = receipt
                require(
                    case in {"active-stock", "shelf-counts"}
                    and strategy in {"luna", "balanced"}
                    and receipt["complete"],
                    "new calibration cohort",
                )
            else:
                events = [json.loads(l) for l in path.read_text().splitlines()]
                case = path.name.split(".")[0]
                strategy = "staged" if phase == 1 else "incumbent"
                end = next(e for e in events if e["type"] == "trial.finished")
            submitted = end["submission"]
            accepted = (
                submitted["controlsIntact"]
                and subprocess.run(
                    [
                        sys.executable,
                        "-I",
                        "-S",
                        str(ROOT / "scripts/measurement/oracle.py"),
                    ],
                    input=json.dumps(
                        {"case": cases[case], "query": submitted["query"]}
                    ),
                    text=True,
                    capture_output=True,
                ).returncode
                == 0
            )
            require(accepted == end["accepted"], f"oracle mismatch {path.name}")
            starts = {e["n"]: e for e in events if e["type"] == "attempt.started"}
            ends = [e for e in events if e["type"] == "attempt.finished"]
            settlements = [
                e["payload"]
                for e in events
                if e["type"] == "router.measurement"
                and e["event"] == "provider.settled"
            ]
            require(len(starts) == len(ends) == len(settlements) > 0, path.name)
            counts = {
                "baseIn": 0,
                "baseOut": 0,
                "repairIn": 0,
                "repairOut": 0,
                "preparation": 0,
                "validation": 0,
                "promptEstimate": 0,
                "ms": 0,
                "repairs": 0,
            }
            seen = set()
            for e, settle in zip(ends, settlements):
                a = starts[e["n"]]
                receipt = [
                    v["counts"] for v in e["events"] if v["kind"] == "turn.completed"
                ]
                require(len(receipt) == 1 and a["step"], path.name)
                inp, out = receipt[0]["input_tokens"], receipt[0]["output_tokens"]
                require(
                    settle["reported"]["inputTokens"] == inp
                    and settle["reported"]["outputTokens"] == out,
                    path.name,
                )
                which = "repair" if a["step"] in seen else "base"
                counts[which + "In"] += inp
                counts[which + "Out"] += out
                counts["ms"] += e["durationMs"]
                if which == "repair":
                    counts["repairs"] += 1
                else:
                    counts["promptEstimate"] += a["estimatedInputTokens"]
                    suffix = a["step"].split("-", 1)[-1]
                    if suffix in ["inspect", "plan"]:
                        counts["preparation"] += inp + out
                    if suffix == "verify":
                        counts["validation"] += inp + out
                seen.add(a["step"])
            records.append(
                {
                    "case": case,
                    "category": cases[case]["category"],
                    "strategy": strategy,
                    "accepted": accepted,
                    "phase": phase,
                    "receipt": path.name,
                    "sha256": sha(path),
                    **counts,
                }
            )
    require(
        len(records) == 16, "expected 2 staged + 6 incumbent + 8 calibration receipts"
    )
    return {
        "version": "local-sql-routing-1",
        "asOf": "2026-12-02",
        "catalog": "2026-12-02.1",
        "cacheReference": {
            "sha256": sha(old3 / "evidencia.json"),
            "zeroDispatchRepeats": len(hits),
            "includedInTraining": False,
        },
        "records": records,
    }


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    for key in ["phase1", "phase2", "phase3", "calibration", "output"]:
        p.add_argument(key, type=Path)
    a = p.parse_args()
    a.output.write_text(
        json.dumps(train(a.phase1, a.phase2, a.phase3, a.calibration), indent=2) + "\n"
    )
