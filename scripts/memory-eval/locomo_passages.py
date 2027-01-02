"""Reproduce the first-five full-passage metric from AgentMemory 0.9.37.

The published SHA covers the serialized inputs and labels, not just the
upstream data file. Check both. Never present references to the retriever.
Only aggregate external scores are published, so do not infer paired wins.
"""
import argparse
from collections import Counter
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import random
import re
import subprocess
import tempfile

import assets

SOURCE = "locomo10.json"
REPORT = "retrieval-0.9.37.json"
REV = "39f0840aff342e2c2befbdc568b970218456ed40"
URL = f"https://raw.githubusercontent.com/rohitg00/agentmemory/{REV}/website/public/{REPORT}"
DIGEST = "e44d555476fbc6eacd08737de7ab56df95b87decedd6658826b7efe4057838f7"
CASES = "9f710ea4345813015ed84db1fba326e0984a05f95fd7b2b9d1576dae9d99af67"
TYPES = {1: "multi-hop", 2: "temporal", 3: "open-domain", 4: "single-hop"}
MONTHS = ("January February March April May June July August September October "
          "November December").split()


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf8")


def millis(date):
    time, am_pm, _, day, month, year = date.replace(",", "").split()
    hour, minute = map(int, time.split(":"))
    when = dt.datetime(int(year), MONTHS.index(month) + 1, int(day),
                       hour % 12 + 12 * (am_pm.lower() == "pm"), minute, tzinfo=dt.timezone.utc)
    return int(when.timestamp()) * 1000


def covers(texts, labels):
    if not labels or any(not value.strip() for value in labels):
        raise ValueError("Expected nonempty evidence")
    # Case and punctuation are significant. A repeated source text can
    # support multiple labels, but speaker, text and caption must survive.
    context = " ".join("\n".join(texts[:5]).split())
    return all(" ".join(s.split()) in context for s in labels)


def prepare(data):
    groups, inputs, answers = [], [], []
    counts = Counter()
    for entry in data:
        key = entry["sample_id"]
        chat = entry["conversation"]
        sessions, table, records = [], {}, {}
        for name, turns in chat.items():
            if not re.fullmatch(r"session_\d+", name) or not turns:
                continue
            messages, records[name] = [], []
            date = millis(chat[name + "_date_time"])
            for row in turns:
                ident, speaker = row["dia_id"], row["speaker"]
                # The literal wrapper is part of the benchmark serialization.
                caption = row.get("blip_caption")
                body = row["text"] + (f" [shares an image: {caption}]" if caption else "")
                content = f"{speaker}: {body}"
                role = "user" if speaker == chat["speaker_a"] else "assistant"
                table[ident] = content
                counts["turns"] += 1
                counts["captions"] += bool(caption)
                messages.append(dict(content=content, role=role, timestamp=date))
                records[name].append(dict(speaker=speaker, text=body, dia_id=ident))
            sessions.append([name, messages])
        scored, queries = [], []
        for i, q in enumerate(entry["qa"]):
            if q["category"] == 5:
                counts["adversarial"] += 1
                continue
            ids = dict.fromkeys(re.findall(r"[^\s;,]+", " ".join(q.get("evidence", []))))
            if not ids:
                counts["empty"] += 1
                continue
            if not ids.keys() <= table.keys():
                counts["unresolved"] += 1
                continue
            text = q["question"].strip()
            labels = [table[ref] for ref in ids]
            scored.append([f"{key}:{i}", text, labels])
            answers.append((f"{key}:{len(queries)}", TYPES[q["category"]], labels))
            queries.append(dict(question=text, evidence=[], category=0))
        groups.append([key, sessions, scored])
        inputs.append(dict(sample_id=key, conversation=records, qa=queries))
    return groups, inputs, answers, counts


def evaluate(binary, source, external, rows):
    if assets.sha(source) != assets.RETRIEVAL[SOURCE][2] or assets.sha(external) != DIGEST:
        raise ValueError("Unexpected source or external report")
    panel, inputs, answers, counts = prepare(json.loads(source.read_text(encoding="utf8")))
    aligned = hashlib.sha256(compact(panel)).hexdigest()
    peer = json.loads(external.read_text(encoding="utf8"))
    (group,) = (d for d in peer["datasets"] if d["name"] == "LoCoMo")
    if aligned != CASES or group["sha256"] != aligned or group["n"] != len(answers):
        raise ValueError(f"Different comparison questions or evidence: {aligned}")
    profile = assets.sha(binary)
    env = os.environ.copy()
    env.pop("WORLDBASE_EVAL_MODEL_DIR", None)
    with tempfile.TemporaryDirectory() as temp:
        masked = Path(temp) / "queries.json"
        masked.write_bytes(compact(inputs))
        output = subprocess.check_output([str(binary.resolve()), str(masked), "--five-text"], env=env)
    if assets.sha(binary) != profile:
        raise ValueError("Binary changed")
    scored = {name: dict(n=0, covered=0, empty=0) for name in ["overall", *TYPES.values()]}
    for result, (key, name, labels) in zip(output.splitlines(), answers, strict=True):
        row = json.loads(result)
        texts = row["texts"]
        if (row["id"] != key or not isinstance(texts, list) or len(texts) > 5 or
                any(not isinstance(s, str) or not s.strip() for s in texts)):
            raise ValueError("Invalid retrieval response")
        if key in rows:
            raise ValueError("Duplicate passage key")
        rows[key] = covers(texts, labels)
        for label in ("overall", name):
            scored[label]["n"] += 1
            scored[label]["covered"] += rows[key]
            scored[label]["empty"] += not texts
    return dict(dataset_sha256=assets.sha(source), cases_sha256=aligned, published=URL,
                external_sha256=assets.sha(external), peer_revision=peer["candidate"], scope="top5",
                groups=len(panel), counts=dict(counts), search_mode="lexical",
                inputs_sha256=hashlib.sha256(compact(inputs)).hexdigest(),
                results_sha256=hashlib.sha256(output).hexdigest(), binary_sha256=profile,
                scores=scored, external={r["tool"]: r["five"] for r in group["rows"]})


def paired(early, now):
    if not early or early.keys() != now.keys():
        raise ValueError("Mismatched passage questions")
    wins = sum(now[k] and not early[k] for k in now)
    losses = sum(early[k] and not now[k] for k in now)
    groups = {}
    for key, before in early.items():
        block = groups.setdefault(key.rsplit(":", 1)[0], [0, 0])
        block[0] += int(now[key]) - int(before)
        block[1] += 1
    units = list(groups.values())
    rng = random.Random(1739)
    draws = []
    for _ in range(5000):
        sample = rng.choices(units, k=len(units))
        change, n = zip(*sample)
        draws.append(sum(change) * 100 / sum(n))
    draws.sort()
    return dict(n=len(now), wins=wins, losses=losses, conversations=len(units),
                interval95_pp=[round(draws[i], 2) for i in (124, 4874)])


def run(args):
    answers = {}
    current = evaluate(args.bin, args.dataset, args.peers, answers)
    if args.baseline:
        before = {}
        old = evaluate(args.baseline, args.dataset, args.peers, before)
        if old["inputs_sha256"] != current["inputs_sha256"] or old["binary_sha256"] == current["binary_sha256"]:
            raise ValueError("Check the control binary and input")
        current["baseline"] = {k: old[k] for k in ("binary_sha256", "results_sha256", "scores")}
        current["change"] = paired(before, answers)
    return current


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--bin", type=Path, required=True)
    p.add_argument("--baseline", type=Path)
    p.add_argument("--dataset", type=Path, default=assets.ROOT.parent / SOURCE)
    p.add_argument("--peers", type=Path, default=assets.ROOT / REPORT)
    args = p.parse_args()
    print(json.dumps(run(args), indent=2))
