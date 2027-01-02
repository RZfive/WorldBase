"""Re-evaluate public user-side session and turn rankings on identical corpora.

Protocol: MythologIQ-Labs-LLC/agent-memory reference/run_longmemeval.py at SOURCE.
Run their fixed 50 and their full controls. Read published ranks, never run
downloaded code. No assistant messages, labels, original IDs or answers reach
the local retriever. No new model calls. No claim of leaderboard acceptance.
"""
import argparse
from collections import Counter
from contextlib import redirect_stdout
import gzip
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

from assets import ROOT, RETRIEVAL, history_items, verified
from summarize import paired

SOURCE = "05f5a38782a3341eea1c5e731f014f82c3d3e960"
ORIGIN = f"https://raw.githubusercontent.com/MythologIQ-Labs-LLC/agent-memory/{SOURCE}/reports/benchmarks/runs/"
DATA = "longmemeval_s_cleaned.json"
SEED = b"agent-memory-longmemeval-subset-v1\0"
COHORTS = {
    50: "5266568e2e883b64e92e0da632d5e24c3fd61d8a447de7e629ebf93ef26a7339",
    500: "7d738ae585fd4014c9d231088ff824864fded501adc07b0e08c2b97a28210c03",
}
REPORTS = {
    "control.gz": ("controls/subset50/controls-50.json.gz", 79948,
                   "673236d9229211f8f9b9570a5fde6e26ef81e6128bfb4a2dfed7985b021082f9"),
    "hind.json": ("640-hindsight/subset50/hindsight-50.json", 429856,
                  "40d1ec0f08c3da97263408856eb7299ca9585487832236aa2019e259e3201345"),
    "mem.gz": ("mem0/subset50/mem0-50.json.gz", 29729,
               "2228053ff7355464a893b938e43c1a02eb7c49806862e6133b8ca403ad6bc44f"),
}


V7 = "a9220f70c4c675ef281ae0b339724e691dac1014"
PARITY = (f"https://raw.githubusercontent.com/MythologIQ-Labs-LLC/agent-memory/{V7}/"
          "reports/benchmarks/longmemeval/longmemeval-s-retrieval-parity-v7/")
FULL = {
    "agent_memory-session": (173055, "23e29b69ebb512b6b671d0a72170f137ad8122daf92e22e7c30a4b218f9d8a72"),
    "agent_memory-turn": (165620, "468cdf930c21b7367858bfa38781a89ac5162416723da859f7410ea5ffdbade7"),
    "lexical_overlap-session": (158899, "4086511b2f6bf630cbb16a707349d2ce74cd198fdc5668eebf12971fd6df4892"),
    "lexical_overlap-turn": (156023, "287dc762e4301baa096b5907120cae19a1ab7386e330c947770087da69716187"),
    "mem0_explicit-session": (62411, "da61b7e2b08ceecdfafca00470d05cb1aa22f7545dea1f8ff9acf5f1285d62a1"),
    "mem0_explicit-turn": (145736, "72099960624ee837d10ccaf501d7646c7598568ad617e27943542bf217549466"),
}


def cohort(keys, n):
    selected = set(sorted(keys, key=lambda k: sha256(SEED + k.encode()).digest())[:n])
    ordered = [k for k in keys if k in selected]
    if len(ordered) != len(selected) or len(ordered) != n or sha256(
            "\n".join(ordered).encode()).hexdigest() != COHORTS[n]:
        raise ValueError("Wrong question split or order")
    return ordered


def documents(row, plane, seq):
    dates, ids, sessions, gold = [], [], [], set()
    for key, date, chat in zip(row["haystack_session_ids"], row["haystack_dates"],
                               row["haystack_sessions"], strict=True):
        user = [(i + 1, m) for i, m in enumerate(chat) if m["role"] == "user"]
        items = [(f"{key}_{i}", [m]) for i, m in user] if plane == "turn" else [
            (key, [m for _, m in user])]
        for doc, messages in items:
            # Freeze a different opaque index for every input document.
            sessions.append([dict(role="user", content=" ".join(m.get("content", "") for m in messages))])
            dates.append(date)
            if not any(m.get("has_answer") for m in messages):
                doc = doc.replace("answer", "noans")
            ids.append(doc)
            if "answer" in doc:
                gold.add(doc)
    status = ("excluded_abstention" if "_abs" in row["question_id"] else
              "scored" if any(m.get("has_answer") for s in row["haystack_sessions"]
                              for m in s if m["role"] == "user") else "excluded_no_user_target")
    query = dict(question_id=str(seq), question_type="", question=row["question"],
                 question_date=row["question_date"], haystack_dates=dates,
                 haystack_sessions=sessions, haystack_session_ids=list(map(str, range(len(ids)))),
                 answer_session_ids=[])
    return query, dict(status=status, ids=ids, gold=sorted(gold))


def local(bin_path, source, plane, anchors_only=False):
    meta = {}
    with tempfile.TemporaryDirectory(prefix="user-docs-") as tmp:
        path = Path(tmp) / "retrieval.json"
        with path.open("w") as f:
            f.write("[")
            for i, row in enumerate(history_items(source)):
                if i:
                    f.write(",")
                x, meta[row["question_id"]] = documents(row, plane, i)
                json.dump(x, f, ensure_ascii=False)
            f.write("]")
        env = dict(os.environ)
        env.pop("WORLDBASE_EVAL_MODEL_DIR", None)
        command = [bin_path, path, "--history", "--dates", "--sessions", "--evidence"]
        if anchors_only:
            command.append("--anchors-only")
        with subprocess.Popen(command, env=env, stdout=subprocess.PIPE, text=True) as p:
            for i, (line, record) in enumerate(zip(p.stdout, meta.values(), strict=True)):
                page = json.loads(line)
                ids = [int(hit["conversationId"]) for hit in page["hits"]]
                if (page["id"] != str(i) or len(ids) != len(set(ids)) or len(ids) > 20
                        or any(not 0 <= j < len(record["ids"]) for j in ids)):
                    raise ValueError("Unexpected search page")
                record["ranked_top"] = [record["ids"][j] for j in ids]
        if p.returncode:
            raise RuntimeError("Could not retrieve user documents")
    return meta


def load_reports(download):
    runs = {n: {} for n in COHORTS}
    for name, (uri, size, digest) in REPORTS.items():
        with redirect_stdout(sys.stderr):
            path = verified(ROOT / ("peer-" + name), ORIGIN + uri, size, digest, download)
        reader = gzip.open if name.endswith(".gz") else open
        with reader(path, "rt", encoding="utf-8") as f:
            payload = json.load(f)
        selection = payload["input"]["selection"]
        n = selection["size"]
        if (selection["question_ids_sha256"] != COHORTS[n]
                or payload["input"]["sha256"] != RETRIEVAL[DATA][2]):
            raise ValueError("Reference uses different inputs")
        for plane in ("session", "turn"):
            current = runs[n].setdefault(plane, {})
            for system, report in payload["planes"][plane]["backends"].items():
                if system in current:
                    raise ValueError("Duplicate reference")
                current[system] = report["rows"]
    for key, (size, digest) in FULL.items():
        label, plane = key.split("-")
        url = PARITY + key + "-6b3c154d6b50/report.rows.json.gz"
        with redirect_stdout(sys.stderr):
            path = verified(ROOT / f"peer-{key}7.gz", url, size, digest, download)
        with gzip.open(path, "rt", encoding="utf8") as f:
            rows = json.load(f)[plane][label]
        runs[500].setdefault(plane, {})[label] = rows
    return runs


def compare(keys, meta, plane, reports):
    k = 5 if plane == "session" else 10
    metric = f"recall_all@{k}"
    counts = Counter(meta[key]["status"] for key in keys)
    marks = {}
    for system, rows in {"worldbase": [meta[key] for key in keys], **reports}.items():
        scores = marks[system] = {}
        for key, row in zip(keys, rows, strict=True):
            m = meta[key]
            if system != "worldbase" and (row["question_id"] != key or row["gold"] != m["gold"]
                    or row["status"] != m["status"] or row["corpus_size"] != len(m["ids"])
                    or row["runtime_error"] or row.get("ingestion_failures") or row["out_of_corpus_returned_count"]):
                raise ValueError(f"Reference eligibility or corpus mismatch: {system}")
            if m["status"] != "scored":
                continue
            if not m["gold"]:
                raise ValueError("Empty target")
            result = set(m["gold"]) <= set(row["ranked_top"][:k])
            if system != "worldbase" and row["metrics"][plane][metric] != int(result):
                raise ValueError("Published score does not match ranked IDs")
            scores[key] = result
    return dict(metric=metric, counts=counts,
                correct={name: sum(t.values()) for name, t in marks.items()},
                worldbase_vs={name: paired(t, marks["worldbase"]) for name, t in marks.items()
                              if name != "worldbase"})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bin", required=True, type=Path)
    parser.add_argument("--source", type=Path, default=ROOT.parent / DATA)
    parser.add_argument("--download", action="store_true")
    parser.add_argument("--anchors-only", action="store_true", help="Disable cross-session ordering")
    args = parser.parse_args()
    runs = load_reports(args.download)
    results = {}
    for plane in ("session", "turn"):
        meta = local(args.bin, args.source, plane, args.anchors_only)
        for n in COHORTS:
            results.setdefault(n, {})[plane] = compare(cohort(list(meta), n), meta, plane, runs[n][plane])
    print(json.dumps(dict(source=SOURCE, full_source=V7, cohorts=COHORTS, dataset_sha256=RETRIEVAL[DATA][2],
                          reference_sha256={uri: sha for uri, _, sha in REPORTS.values()},
                          full_sha256={key: sha for key, (_, sha) in FULL.items()},
                          anchors_only=args.anchors_only,
                          protocol="User messages only. Opaque documents. Dated lexical index.",
                          scores=results), indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
