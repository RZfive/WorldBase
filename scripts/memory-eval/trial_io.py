"""Shared validation for the local-learning trials. No raw prompts or responses."""
from hashlib import sha256
import json
from pathlib import Path
import re

import assets


def protocol(script):
    path = Path(script)
    sources = {path, Path(__file__), path.with_name("summarize.py")}
    if path.stem == "feedback_clients":
        sources.add(path.with_name("revisions.py"))
    if path.stem == "project_workflow":
        sources.add(path.with_name("handover.py"))
    if path.stem in ("transfer_clients", "recovery_clients", "followup_clients", "situation_clients", "project_workflow"):
        sources.add(path.with_name("reflection_clients.py"))
    return sha256(json.dumps(sorted((f.name, assets.sha(f)) for f in sources)).encode()).hexdigest()


def records(path, script):
    rows = [json.loads(line) for line in path.read_text().splitlines()]
    signature = protocol(script)
    if not rows or any(r["protocol"] != signature or not re.fullmatch(r"[0-9a-f]{64}", r["build"])
                       or type(r["calls"]) is not int or r["calls"] < 1 for r in rows):
        raise ValueError("Missing or incompatible trial, build or model call")
    if len({r["build"] for r in rows}) != 1:
        raise ValueError("Mixed application builds")
    for r in rows:
        for flag in ("correct", "hint", "hinted", "exposure", "injection_ok", "db_ok", "wire_ok", "tool_ok",
                     "state_ok", "receipt", "visible", "read", "expected", "disclosed", "expected_hint"):
            if flag in r and not isinstance(r[flag], bool) and not (
                    flag in ("correct", "exposure", "injection_ok") and r[flag] is None):
                raise ValueError("Invalid trial metric: " + flag)
    return rows


def require_order(observed, planned):
    # Test items are not exchangeable. Teaching must precede a blind read.
    # Each complete directional run can be retried and concatenated.
    def by_arm(values):
        return {arm: [r for r in values if r[0] == arm] for arm in {r[0] for r in values}}
    if by_arm(observed) != by_arm(planned):
        raise ValueError("Missing, reordered or modified conditions within a trial")
