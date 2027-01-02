"""Paired offline reader for LongMemEval-V2 text. No tool calls, API keys or judge services."""

import argparse
import ast
import hashlib
import importlib.util
import json
import math
import string
import os
import statistics
import time
from collections import defaultdict
from pathlib import Path

from v2 import FILES, MODEL, ROOT, checked, questions, rows

BUDGET = 4096
GENERATION = 1024
# Identical for both arms. Short, unconstrained generations often stopped
# before the final answer. We keep the official question and parser intact.
OUTPUT_FORMAT = (
    "\nReturn only the final answer in one \\boxed{...}. "
    "Do not include any other text outside that box."
)


def system_prompts():
    tree = ast.parse(checked("v2-official/harness.py").read_text())
    for node in tree.body:
        if isinstance(node, ast.Assign) and any(
            isinstance(t, ast.Name) and t.id == "DOMAIN_SYSTEM_PROMPTS" for t in node.targets
        ):
            return ast.literal_eval(node.value)
    raise ValueError("Missing official system prompts")


def unique_rows(path):
    result = {}
    for row in rows(path):
        key = row["id"]
        if key in result:
            raise ValueError(f"Duplicate {key} in {path}")
        result[key] = row
    return result


def load_model():
    os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", TOKENIZERS_PARALLELISM="false")
    import mlx.core as mx
    import mlx_lm

    if mlx_lm.__version__ != "0.32.2":
        raise ValueError("Use mlx-lm==0.32.2")
    mx.set_cache_limit(300_000_000)
    for name in FILES:
        if name.startswith("models/reader/"):
            checked(name)
    return mlx_lm.load(str(ROOT / "models/reader"), tokenizer_config={"trust_remote_code": False})


BOX_PREFIX = r"\boxed{"


def response_style(path):
    styles = {r.get("answer_style", "direct") for r in rows(path)}
    if len(styles) != 1 or not styles <= {"direct", "boxed-prefix"}:
        raise ValueError("Unknown or mixed reader style")
    return styles.pop()


def reusable(cache, key, fingerprint, style, token_count):
    row = cache.get(key)
    if not row or row.get("fingerprint") != fingerprint:
        return None
    if (row.get("answer_style", "direct") != style or row["evidence_tokens"] != token_count
            or not 0 < row["completion_tokens"] <= GENERATION or not isinstance(row["response"], str)):
        raise ValueError("Inconsistent cached prediction")
    return row


def predict(destination, context, limit, boxed_prefix=False, reuse=None):
    import mlx_lm
    from mlx_lm.sample_utils import make_sampler

    source = unique_rows(context) if context else {}
    items = questions()
    if context and set(source) != {q["id"] for q in items}:
        raise ValueError("Mismatched retrieval keys")
    systems = system_prompts()
    model, tokenizer = load_model()
    sampler = make_sampler(temp=0.0)
    prior = unique_rows(destination) if destination.exists() else {}
    cache = unique_rows(reuse) if reuse else {}
    reused = 0
    style = "boxed-prefix" if boxed_prefix else "direct"
    if prior and response_style(destination) != style:
        raise ValueError("Different answer style. Use a fresh output path.")
    start = time.monotonic()
    with destination.open("a", encoding="utf-8") as stream:
        for i, item in enumerate(items[:limit], 1):
            key = item["id"]
            evidence = source[key]["evidence"] if context else []
            if not isinstance(evidence, list) or any(not isinstance(t, str) for t in evidence):
                raise ValueError(f"Bad evidence for {key}")
            material = "\n\n".join(evidence)
            ids = tokenizer.encode(material, add_special_tokens=False)[:BUDGET]
            text = tokenizer.decode(ids) if ids else "(empty)"
            messages = [
                {"role": "system", "content": systems[item["domain"]] + OUTPUT_FORMAT},
                {"role": "user", "content": "### Memory context:\n" + text
                 + "\n\n### Question to answer:\n" + item["question"]},
            ]
            prompt = tokenizer.apply_chat_template(
                messages, tokenize=False, add_generation_prompt=True, enable_thinking=False
            )
            # Identical format-only assistant prefill in both arms. No
            # correct answers, evaluations or question-specific constraints.
            if boxed_prefix:
                prompt += BOX_PREFIX
            fingerprint = hashlib.sha256(f"{MODEL}/{GENERATION}/{prompt}".encode()).hexdigest()
            if key in prior:
                if prior[key]["fingerprint"] != fingerprint:
                    raise ValueError(f"Different prompt or model for {key}. Use a fresh output path.")
                continue
            # An earlier ablation may have unchanged prompts. Fingerprint the
            # full model/revision, generation limit, instructions, question,
            # rendered evidence and assistant prefill before reusing a reply.
            identical = reusable(cache, key, fingerprint, style, len(ids))
            if identical is not None:
                stream.write(json.dumps(identical, ensure_ascii=False) + "\n")
                reused += 1
                continue
            response = [BOX_PREFIX] if boxed_prefix else []
            depth = 1
            for token in mlx_lm.stream_generate(
                model, tokenizer, prompt=prompt, max_tokens=GENERATION, sampler=sampler, prefill_step_size=512
            ):
                response.append(token.text)
                if boxed_prefix:
                    depth += token.text.count("{") - token.text.count("}")
                    if depth <= 0:
                        break
            record = {
                "id": key, "fingerprint": fingerprint, "evidence_tokens": len(ids),
                "response": "".join(response), "completion_tokens": token.generation_tokens,
            }
            if boxed_prefix:
                record["answer_style"] = style
            stream.write(json.dumps(record, ensure_ascii=False) + "\n")
            stream.flush()
            if i == 1 or i % 10 == 0 or i == len(items[:limit]):
                print(f"{i}/{len(items[:limit])} in {time.monotonic() - start:.1f}s", flush=True)
    if reuse:
        print(f"Identical prompt reuse: {reused}", flush=True)


def predict_choices(questions, out, limit, modes, make_prompt, fingerprint):
    """Rank at most 20 choices, with the same label scoring for every arm."""
    import mlx.core as mx
    from mlx_lm.generate import generate_step

    cases = unique_rows(questions)
    prior = unique_rows(out) if out.exists() else {}
    if prior.keys() - cases.keys():
        raise ValueError("Unrelated output file")
    model, tok = load_model()
    letter_ids = [tok.encode(c, add_special_tokens=False) for c in string.ascii_uppercase[:20]]
    if any(len(tokens) != 1 for tokens in letter_ids):
        raise ValueError("Labels must each use one token")
    labels = mx.array([v[0] for v in letter_ids])
    started = time.monotonic()
    with out.open("a", encoding="utf-8") as dest:
        for i, (key, case) in enumerate(list(cases.items())[:limit]):
            signature = fingerprint(case)
            if key in prior:
                if prior[key]["fingerprint"] != signature:
                    raise ValueError("Changed prompts or weights")
                continue
            files = case["choices"]
            result = {"id": key, "fingerprint": signature}
            # Identical prompts within a task share the same deterministic
            # forward pass, including when policy withholds all suggestions.
            rankings = {}
            for mode in modes:
                forward = make_prompt(case, mode, False)
                reverse = make_prompt(case, mode, True)
                hints = json.dumps([forward, reverse], sort_keys=True)
                if hints in rankings:
                    result[mode] = rankings[hints]
                    continue
                scores = [0.] * len(files)
                # Counterbalance letter/position bias with the reverse order.
                for rev, messages in enumerate((forward, reverse)):
                    rendered = tok.apply_chat_template(messages,
                        tokenize=False, add_generation_prompt=True, enable_thinking=False)
                    ids = tok.encode(rendered + "Answer: ", add_special_tokens=False)
                    _, dist = next(generate_step(mx.array(ids), model, max_tokens=1, prefill_step_size=512))
                    values = mx.take(dist.reshape(-1), labels[:len(files)]).tolist()
                    if not all(map(math.isfinite, values)):
                        raise ValueError("Non-finite model output")
                    for j, value in enumerate(values[::-1] if rev else values):
                        scores[j] += value / 2
                result[mode] = sorted(range(len(files)), key=lambda j: -scores[j])
                rankings[hints] = result[mode]
            print(json.dumps(result), file=dest, flush=True)
            if i == 0 or (i + 1) % 10 == 0 or i + 1 == len(cases):
                print(f"{i+1}/{len(cases)} in {time.monotonic()-started:.1f}s", flush=True)

def official_metrics():
    spec = importlib.util.spec_from_file_location("official", checked("v2-official/qa_eval_metrics.py"))
    metrics = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(metrics)
    return metrics


def judgments(path):
    metrics = official_metrics()
    answers = unique_rows(path)
    items = questions()
    if set(answers) != {q["id"] for q in items}:
        raise ValueError(f"Expected all {len(items)} answers")
    for item in items:
        record = answers[item["id"]]
        value = metrics.extract_boxed_answer(record["response"])
        unknown = metrics.is_unknown(value)
        score_raw = metrics.eval_from_spec(item["eval_function"], value, item["answer"])
        correct = metrics.score_to_bool(score_raw) and not unknown
        if not (0 <= record["evidence_tokens"] <= BUDGET and
                0 < record["completion_tokens"] <= GENERATION):
            raise ValueError(f"Invalid token budget for {item['id']}")
        yield item, (correct, unknown, record["evidence_tokens"], record["completion_tokens"] >= GENERATION)


def score(path):
    results = defaultdict(list)
    for item, outcome in judgments(path):
        for group in ("total", item["domain"], item["question_type"]):
            results[group].append(outcome)
    return {
        group: {
            "n": len(data), "correct": sum(d[0] for d in data), "unknown": sum(d[1] for d in data),
            "median_context": statistics.median(d[2] for d in data),
            "generation_limit": sum(d[3] for d in data),
        } for group, data in results.items()
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["predict", "score"])
    parser.add_argument("output", type=Path)
    parser.add_argument("--evidence", type=Path, help="Omit for the no-memory control")
    parser.add_argument("--reuse", type=Path, help="Cache for identical local greedy predictions only")
    parser.add_argument("--limit", type=int, help="Smoke test only. Incomplete predictions cannot be scored.")
    parser.add_argument("--boxed-prefix", action="store_true",
                        help="Prefill the opening answer box for both control and treatment")
    args = parser.parse_args()
    if args.action == "predict":
        predict(args.output, args.evidence, args.limit, args.boxed_prefix, args.reuse)
    else:
        print(json.dumps(score(args.output), indent=2))
