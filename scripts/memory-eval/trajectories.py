"""Convert the public V2 Small haystacks to a question-blind, text-only history.

No tools are invoked from a trace. Action and page text are inert strings.
Screenshots, private reasoning, labels and evaluation specs are never indexed.
"""

import argparse
import gzip
import hashlib
import json
import re
import subprocess
from collections import defaultdict
from pathlib import Path

from assets import sha
from v2 import FILES, ROOT, checked, questions, rows


CLIENT_SAMPLE = "f37b3d901d4f12141a1fdbfcc52f5d2a506ef26c8bbdbeea535922f775c404cf"


# Electron's composer strips whitespace immediately before a newline.
# Normalize the same characters on both clients before input verification.
# The fixed reader and source files continue to use the original wording.
CLIENT_TEXT = "cfa19e64b9ea505bf897e7237182ec3bcf52393673fec2a6ce11b028e0e32be5"


def client_text(value):
    return re.sub(r"[ \t]+(?=\r?\n)", "", value)


def client_sample():
    groups = defaultdict(list)
    for item in questions():
        groups[item["domain"], item["question_type"]].append(item)
    def rank(item):
        return hashlib.sha256(("worldbase-trajectory-clients-v1/" + item["id"]).encode()).digest()
    items = {q["id"]: q for key in sorted(groups) for q in sorted(groups[key], key=rank)[:20]}
    if len(items) != 120 or hashlib.sha256("\n".join(items).encode()).hexdigest() != CLIENT_SAMPLE:
        raise ValueError("Wrong text subset")
    prompts = [(key, client_text(q["question"])) for key, q in items.items()]
    wire = json.dumps(prompts, ensure_ascii=False, separators=(",", ":")).encode()
    if hashlib.sha256(wire).hexdigest() != CLIENT_TEXT:
        raise ValueError("Changed client questions")
    return {key: dict(items[key], question=text) for key, text in prompts}


PREPARED = {
    "web": "c301279edf9f838c933fa2baf493078b446ef43df3e1c505b7d091d3c95b3dab",
    "enterprise": "3bd2c6d66f03f85e97040d29f2a4f23ac8046a981dc1dc582a18b88e5b6dc856",
}
BY_TASK = {
    "web": "03427692fe03ff054fc28aabff7cb8cf91500051f4e5aedbfab181015b21ebc3",
    "enterprise": "f2352de14309ec8e5b2855781c076878fa91f7ea4c0f4d7ea45341f29c7fa3d2",
}


LABEL = re.compile(r"^(?:\[([^]]+)] )?(\w+) '(.*?)'(?=, | value=|$)")
TARGET = re.compile(r"^(\w+)\(['\"]([\w-]+)['\"]")
VALUE = re.compile(r"\bvalue='(.*?)'(?=, |$)")
# Keep observable UI state. Decorative private-use icon glyphs and tree IDs
# are poor retrieval features and count against the fixed reader budget.
STATE = re.compile(r"(?:^|, )(selected=True|checked=(?:True|False|mixed)|disabled(?:=True)?|"
                   r"expanded=(?:True|False)|pressed=(?:True|False)|current=(?:True|page|step))(?=, |$)")
ICON = re.compile(r"(?:[\ue000-\uf8ff]|\\u[eEfF][0-9a-fA-F]{3})")
NOISE = {"generic", "listitem", "none", "group", "separator", "presentation"}


def page(text):
    labels, items = {}, {}
    last_label = ""
    for line in text.splitlines():
        line = line.strip()
        match = LABEL.match(line)
        if not match:
            continue
        key, kind, label = match.groups()
        label = " ".join(ICON.sub(" ", label).split())
        suffix = line[match.end():]
        value = VALUE.search(suffix)
        state = STATE.findall(suffix)
        if kind in NOISE or (not label and not value):
            continue
        if key and label:
            labels[key] = label
        if kind == "StaticText" and label == last_label:
            continue
        last_label = label
        if value and value.group(1) != label:
            label += " = " + " ".join(value.group(1).split())
        if state:
            label += " (" + ", ".join(state) + ")"
        if kind in ("StaticText", "cell", "rowheader", "columnheader", "option", "row"):
            items[label] = True
        else:
            items[f"{kind} {label}"] = True
    return labels, list(items)


def operation(action, labels):
    if not action:
        return ""
    match = TARGET.match(action)
    if match and match[2] in labels:
        return action[:match.start(2)] + labels[match[2]][:120] + action[match.end(2):]
    return action


def chunks(lines, limit=920):
    part = ""
    for line in lines:
        for pos in range(0, len(line), limit):
            item = line[pos:pos + limit]
            if len(part) + len(item) + 3 > limit and part:
                yield part
                part = ""
            part += (" | " if part else "") + item
    if part:
        yield part


def history(trace, seen, by_task=False):
    # The original flat adapter treated page headings and commands as
    # separate requests. In the task view only the goal is a user message.
    goal = " ".join(trace["goal"].split())
    if by_task:
        yield "user", goal
    prior, labels, actions = set(), {}, []
    for state in trace["states"]:
        action = operation(state.get("action"), labels)
        labels, lines = page(state.get("accessibility_tree") or "")
        title = lines[0] if lines else ""
        if action:
            actions.append(f"{len(actions) + 1}. {action}")
        delta = [line for line in lines[1:] if line not in prior]
        prior = set(lines)
        for fragment in chunks(delta):
            key = title, fragment
            if key in seen:
                continue
            seen.add(key)
            header = f"{title}\n{action}"
            if by_task:
                yield "assistant", header.rstrip() + "\n" + fragment
            else:
                yield "user", header or "Page"
                yield "assistant", fragment
    for fragment in chunks(actions):
        if not by_task:
            yield "user", goal or "Page"
        yield "assistant", f"Steps ({trace['outcome']}): {fragment}"


def retrieval_query(question):
    # Ignore formatting boilerplate and tool schemas for *search* only.
    # The reader is always asked the original unmodified question.
    prefix = re.split(r"\n\s*Action Space:\s*\n|(?:^|\s)(?:Mark your final answer|"
                      r"Put your final answer|Your final answer should)\b", question, maxsplit=1)[0]
    return prefix.strip() or question


def prepared(domain, by_task):
    stem = "task" if by_task else "v2"
    return ROOT / f"{stem}-{domain}.jsonl", (BY_TASK if by_task else PREPARED)[domain]


def load_history(wanted):
    # A local compressed copy saves over a GB. Verify the uncompressed
    # source before letting it replace either prepared history.
    name = "v2-trajectories.jsonl"
    if (ROOT / name).exists():
        return {t["id"]: t for t in rows(checked(name)) if t["id"] in wanted}
    _, size, digest = FILES[name]
    data, length, checksum = {}, 0, hashlib.sha256()
    with gzip.open(ROOT / (name + ".gz"), "rb") as stream:
        for line in stream:
            length += len(line)
            if length > size:
                raise ValueError("Unexpected trajectory size")
            checksum.update(line)
            t = json.loads(line)
            if t["id"] in wanted:
                data[t["id"]] = t
    if length != size or checksum.hexdigest() != digest:
        raise ValueError("Unexpected trajectory data")
    return data


def build(by_task=False):
    tasks = questions()
    haystacks = json.loads(checked("v2-lme_v2_small.json").read_text())
    by_domain = defaultdict(list)
    for item in tasks:
        by_domain[item["domain"]].append(item)
    wanted = {k for item in tasks for k in haystacks[item["id"]]}
    data = load_history(wanted)
    for domain, group in by_domain.items():
        order = haystacks[group[0]["id"]]
        if len(order) != 100 or any(haystacks[q["id"]] != order for q in group):
            raise ValueError("Use the V2 Small question-specific haystacks")
        path, digest = prepared(domain, by_task)
        seen = set()
        with path.open("w", encoding="utf-8") as stream:
            def emit(**values):
                stream.write(json.dumps(values, ensure_ascii=False) + "\n")

            for key in order:
                if data[key]["domain"] != domain:
                    raise ValueError("Cross-domain input")
                emit(session=key)
                for i, (role, text) in enumerate(history(data[key], seen, by_task)):
                    emit(message=i, role=role, text=text)
            for item in group:
                emit(id=item["id"], query=retrieval_query(item["question"]))
        if sha(path) != digest:
            raise ValueError(f"Unexpected {domain} history")
        print(f"{domain}  {len(group)} questions  {len(seen)} unique UI excerpts")


def retrieve(exe, destination, by_task=False, steps=False, live=False):
    if steps and not by_task:
        raise ValueError("Step search requires intact task boundaries")
    if live and not steps:
        raise ValueError("Live task replay needs the step strategy")
    args = [str(exe), "--evidence"] + (["--steps"] if steps else []) + (["--live"] if live else [])
    with destination.open("xb") as output:
        for domain in ("web", "enterprise"):
            path, digest = prepared(domain, by_task)
            if sha(path) != digest:
                raise ValueError(f"Unexpected {domain} history")
            with path.open("rb") as stream:
                subprocess.run(args, stdin=stream, stdout=output, check=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--by-task", action="store_true", help="Group all observations under the original task")
    parser.add_argument("--live", action="store_true", help="Verify step evidence via real SQLite and source checks")
    parser.add_argument("--steps", action="store_true", help="Use step-aware search on complete tasks")
    parser.add_argument("--exe", type=Path, default=ROOT / "target/release/examples/recall_eval")
    parser.add_argument("--retrieve", type=Path, help="Retrieve from already prepared histories")
    args = parser.parse_args()
    if args.retrieve:
        retrieve(args.exe, args.retrieve, args.by_task, args.steps, args.live)
    elif args.steps or args.live:
        parser.error("Use --steps with --by-task --retrieve DESTINATION")
    else:
        build(args.by_task)
