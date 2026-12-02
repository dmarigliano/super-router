"""Run each predeclared case/round in an isolated worktree. Keep partial receipts on failure."""

import argparse
import concurrent.futures
import json
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[2]


def main():
    p = argparse.ArgumentParser()
    p.add_argument("stage", choices=["calibrate", "holdout", "controls", "decision"])
    p.add_argument("out", type=Path)
    p.add_argument("--baseline", type=Path)
    args = p.parse_args()
    dest = args.out.resolve()
    dest.mkdir(mode=0o700, parents=True, exist_ok=True)
    hold = json.loads((ROOT / "evals/routing-holdout-v1.json").read_text())
    if args.stage == "calibrate":
        cases = [
            c
            for c in json.loads((ROOT / "evals/measurement-v1.json").read_text())
            if c["split"] == "calibration"
        ]
        arms = ["luna", "balanced"]
        rounds = 2
    elif args.stage == "holdout":
        cases = hold
        arms = ["incumbent", "candidate", "v08", "cli"]
        rounds = 2
        if args.baseline is None:
            p.error("holdout requires --baseline")
    elif args.stage == "controls":
        cases = hold[:2]
        arms = ["staged", "balanced", "escalate"]
        rounds = 1
    else:
        cases = hold[:1]
        arms = ["shadow", "active", "rollback", "drill"]
        rounds = 1

    def lane(item):
        i, c = item
        for rnd in range(1, rounds + 1):
            offset = (i + rnd - 1) % len(arms) if args.stage != "decision" else 0
            for arm in arms[offset:] + arms[:offset]:
                path = dest / f"{c['id']}.{rnd}.{arm}.json"
                if path.exists():
                    raise RuntimeError(f"Receipt already exists: {path}")
                cmd = [
                    "bun",
                    "run",
                    "scripts/measurement/routing-trial.ts",
                    "run",
                    c["id"],
                    arm,
                    str(rnd),
                    str(path),
                ]
                if args.baseline:
                    cmd.append(str(args.baseline.resolve()))
                subprocess.run(cmd, cwd=ROOT, check=True, timeout=290)

    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(lane, enumerate(cases)))


if __name__ == "__main__":
    main()
