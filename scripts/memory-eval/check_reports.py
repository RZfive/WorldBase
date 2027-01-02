"""Check the evidence chain across the published aggregate reports.

This reads no user data or raw predictions. It detects a mismatched run or
denominator. It cannot establish the provenance of an untrusted report or an
industry percentile. Use the individual replay commands to regenerate reports.
"""
import argparse
import json
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[2] / "docs/evals/memory-2027-01"


def require(ok, message):
    if not ok:
        raise ValueError(message)


def valid_sha(value):
    return isinstance(value, str) and bool(re.fullmatch("[a-f0-9]{64}", value))


def full_passages(report):
    import locomo_passages as p
    require(report["dataset_sha256"] == p.assets.RETRIEVAL[p.SOURCE][2] and
            report["external_sha256"] == p.DIGEST and report["published"] == p.URL and
            report["groups"] == 10 and report["cases_sha256"] == p.CASES and
            report["scope"] == "top5" and report["search_mode"] == "lexical" and
            report["inputs_sha256"] == "e67c99ba4285c384680e6610c73e8e4b2dc7296651044736a0487f7f84d8dc4e",
            "Changed LoCoMo passages, question set or input fixture")
    require(report["counts"] == dict(adversarial=446, empty=4, unresolved=5, turns=5882, captions=1226)
            and report["external"] == {"AgentMemory": 859, "Mem0": 822, "Supermemory Local": 680,
                "LangGraph": 671, "Hindsight": 350, "SQLite FTS5": 655, "AgentMemory 0.9.36": 758},
            "Changed peer results")
    sizes = {"multi-hop": 279, "temporal": 320, "open-domain": 92, "single-hop": 840}
    n = sum(sizes.values())
    for r in (report, report["baseline"]):
        scores = r["scores"]
        require(valid_sha(r["binary_sha256"]) and valid_sha(r["results_sha256"]) and
                all(0 <= scores[k]["covered"] <= total - scores[k]["empty"] <= scores[k]["n"] == total
                    for k, total in {**sizes, "overall": n}.items()) and
                all(sum(scores[k][metric] for k in sizes) == scores["overall"][metric]
                    for metric in ("empty", "covered")), "Invalid passage counts")
    start = report["baseline"]["scores"]["overall"]["covered"]
    end = report["scores"]["overall"]["covered"]
    change = report["change"]
    require(change["n"] == n and change["conversations"] == 10 and
            0 <= change["wins"] <= min(n - start, end) and 0 <= change["losses"] <= min(start, n - end)
            and end - start == change["wins"] - change["losses"]
            and report["binary_sha256"] != report["baseline"]["binary_sha256"],
            "Inconsistent paired passage change")
    return [start, end]


def compare_retrieval(lme, reference, loco):
    require((lme["questions"], lme["answerable"]["n"], lme["abstentions"]["n"]) ==
            (500, 470, 30), "LongMemEval denominator")
    require(lme["protocol"].endswith("10 distinct sessions"), "Expected session-level retrieval")
    require(reference["n"] == 470 and reference["local_sha256"] == lme["afterSha256"],
            "Engram comparison must use the same dated history run")
    for metric, key in (("any@1", "hit1"), ("any@5", "hit5"), ("all@5", "all5"), ("all@10", "all10")):
        row = reference["scores"][metric]
        require(row["local"] == round(lme["answerable"][key]["after"] * 470)
                and row["local"] - row["published"] == row["wins"] - row["losses"]
                and row["wins"] + row["losses"] + row["ties"] == 470,
                f"Inconsistent paired retrieval metric {metric}")
    require((loco["questions"], loco["answerable"]["n"]) == (1986, 1527), "LoCoMo denominator")


def sessions(read):
    from go_session import DATASET, EVIDENCE, FRESH, MODEL, RANKS, RETRIEVAL, SUPPORTED, SUPPORTED_RANKS, TOKEN_LIMIT
    history, grouped, reviewed = (read(k) for k in ("history-current", "sessions", "reviewed"))
    supported, joint, selection = (read(k) for k in ("supported", "joint", "selection"))
    current = read("selected-expanded")
    split = supported["supportSplit"]
    require(split["splitSha256"] == "d42a283918667101c1b1728723c0f88d0f307fa7007d1fcb1c93e5dbaf48a8b7"
            and [split[group]["n"] for group in ("development", "retest", "clientPanel")] == [358, 112, 48],
            "Session comparison split")
    for metric in ("hit1", "hit5", "all5", "hit10", "all10"):
        for key in ("before", "after"):
            count = sum(round(split[g]["n"] * split[g][metric][key]) for g in ("development", "retest"))
            require(count == round(supported["answerable"][metric][key] * 470), "Unpaired session split")
    for name, before, page in [("sessions", history, grouped), ("reviewed", grouped, reviewed),
                               ("supported", grouped, supported), ("joint", supported, joint),
                               ("selected-expanded", supported, current)]:
        compare_retrieval(page, read("engram-" + name), read("locomo-current"))
        require(page["dates"] and page["beforeProtocol"] == before["protocol"]
                and page["beforeSha256"] == before["afterSha256"], "Wrong session comparison")
        for metric in ("hit1", "hit5", "all5", "hit10", "all10"):
            changes = page["answerable"][metric]
            require(before["answerable"][metric]["after"] == changes["before"]
                    and changes["improved"] - changes["regressed"] ==
                    round(470 * (changes["after"] - changes["before"])), f"Broken session ranks {metric}")
    proof = read("review")
    require(selection == {**proof, "fallback_sha256": SUPPORTED, "ranks_sha256": SUPPORTED_RANKS,
                          "reviewed_sha256": joint["afterSha256"]}
            and SUPPORTED_RANKS == supported["afterSha256"] and joint["supportSplit"]["splitSha256"] == split["splitSha256"],
            "Mismatched citation ballots or fallback positions")
    usage = proof["usage"]
    require(proof["dataset_sha256"] == RETRIEVAL[DATASET][2] and proof["model"] == MODEL
            and proof["temperature"] == 0 and proof["max_tokens"] == TOKEN_LIMIT["review"]
            and proof["evidence_sha256"] == EVIDENCE and proof["ranks_sha256"] == RANKS == grouped["afterSha256"]
            and proof["reviewed_sha256"] == reviewed["afterSha256"], "Wrong selection protocol")
    require(usage["requests"] == 500 == sum(proof["responses"].values()) and usage["catalog_checks"]
            and valid_sha(usage["sha256"]) and usage["tokens"]["input"] > 0
            and usage["tokens"]["output"] > 0, "Missing session selection requests")
    expanded = read("review-expanded")
    require(expanded["dataset_sha256"] == RETRIEVAL[DATASET][2] and expanded["model"] == MODEL
            and expanded["temperature"] == 0 and expanded["max_tokens"] == TOKEN_LIMIT["review"]
            and expanded["evidence_sha256"] == FRESH and expanded["ranks_sha256"] == SUPPORTED_RANKS
            and expanded["reviewed_sha256"] == current["afterSha256"]
            and expanded["candidate_coverage"] == proof["candidate_coverage"]
            and current["supportSplit"]["splitSha256"] == split["splitSha256"]
            and "fallback_sha256" not in expanded, "Current citation candidates changed")
    meter = expanded["usage"]
    require(meter["requests"] == 500 == sum(expanded["responses"].values()) and meter["catalog_checks"]
            and valid_sha(meter["sha256"]) and meter["tokens"]["input"] > 0
            and meter["tokens"]["output"] > 0, "Incomplete current citation run")
    pool = proof["candidate_coverage"]
    for k in ("hit", "all"):
        require(pool[k + "20"] <= pool["n"] == 470 and all(
            round(page["answerable"][k + "10"]["after"] * 470) <= pool[k + "20"]
            for page in (grouped, reviewed, supported, joint, current)), "Selection introduced a new candidate")
    return {k: round(page["answerable"]["all5"]["after"] * 470) for k, page in
            [("sessions", grouped), ("reviewed", reviewed), ("supported", supported), ("joint", joint),
             ("selected-expanded", current)]}


def long_answers(read):
    from go_long import DATASET, EXPANDED, LIMIT, MODEL, PAGE_LIMIT, PAGES, RETRIEVAL, RULES, RUBRICS, SESSION_PAGE
    answer = read("go-long")
    require(answer["model"] == answer["judge"] == MODEL and answer["temperature"] == 0
            and answer["limits"] == LIMIT and answer["page_limit_bytes"] == PAGE_LIMIT
            and answer["dataset_sha256"] == RETRIEVAL[DATASET][2] and answer["evidence"] == PAGES
            and answer["judge_script_sha256"] == RULES, "LongMemEval answer protocol")
    selection = read("review")
    from go_session import SUPPORTED
    require(answer["review"] == {"page_sha256": selection["evidence_sha256"],
                                 "choices_sha256": selection["usage"]["sha256"],
                                 "supported_sha256": SUPPORTED},
            "Answer reader used different candidate sessions")
    require(answer["default_page_sha256"] == SESSION_PAGE
            and answer["strategies"] == {"relevant": 259, "sessions": 241}
            and answer["window_comparison"] == dict(same_ranked_conversations=500, changed_centers=4,
                                                    context_before=5445, context_after=8701),
            "Default tool routing or page budgets changed")
    modes = ("none", *PAGES, "sessions", "reviewed", "supported", "direct", "automatic", "expanded", "deployed")
    for phase in ("predictions", "judgments"):
        usage = answer[phase]
        require(500 <= usage["requests"] <= 500 * len(modes) and valid_sha(usage["sha256"])
                and usage["catalog_checks"] and usage["tokens"]["input"] > 0
                and usage["tokens"]["output"] > 0, f"LongMemEval {phase} incomplete")
    scores = answer["scores"]
    for label, n in (("overall", 500), ("answerable", 470), ("unanswerable", 30)):
        group = scores[label]
        require(group["n"] == n, f"LongMemEval {label} denominator")
        for mode in modes:
            r = group[mode]
            require(0 <= r["correct"] <= n and 0 <= r["mean_evidence_bytes"] <= PAGE_LIMIT
                    and (mode != "none" or r["mean_evidence_bytes"] == 0), f"Wrong {mode} results")
            for target in ("current", "supported", "direct", "automatic", "expanded", "deployed"):
                if mode == target:
                    continue
                change = group[target + "_vs"][mode]
                require(change["wins"] + change["losses"] + change["ties"] == n
                        and change["wins"] - change["losses"] == group[target]["correct"] - r["correct"],
                        f"Wrong {target} {label} comparison with {mode}")
        d = group["reviewed_vs_sessions"]
        require(d["wins"] + d["losses"] + d["ties"] == n and d["wins"] - d["losses"] ==
                group["reviewed"]["correct"] - group["sessions"]["correct"], "Changed candidate pool")
    for mode in modes:
        n = scores["answerable"][mode]["correct"]
        require(sum(scores[t][mode]["correct"] for t in RUBRICS) == n
                and n + scores["unanswerable"][mode]["correct"] == scores["overall"][mode]["correct"],
                f"Incorrect LongMemEval sum for {mode}")
    from excerpt_audit import DEVELOPMENT
    require(answer["expanded_sha256"] == EXPANDED and answer["expanded_windows"] == dict(
        same_ranked_conversations=500, changed_centers=0, context_before=8701, context_after=12952),
        "Expansion changed the retrieved sources or centers")
    audit = answer["excerpt_audit"]
    require(audit["split_sha256"] == DEVELOPMENT, "Different session development split")
    for name, n in [("development", 358), ("retest", 112), ("development_sessions", 172),
                    ("retest_sessions", 51)]:
        rows = audit[name]
        require(rows["n"] == n, "Unexpected passage coverage denominator")
        for arm in ("automatic", "deployed", "current", "expanded", "direct"):
            r = rows[arm]
            require(0 <= r["all_text"] <= r["all_ids"] <= r["any_id"] <= n
                    and r["any_id"] <= r["found"] <= min(r["marked"], r["messages"])
                    and r["all_sessions"] <= n and 0 <= r["correct"] <= n
                    and r["bytes"] <= n * PAGE_LIMIT, f"Bad excerpt count for {arm}/{name}")
            if name.endswith("_sessions"):
                require(rows["expanded"] == rows["deployed"] and rows["direct"] == rows["automatic"],
                        "Session-only row does not match routed reader")
            else:
                require(audit["development"][arm]["correct"] + audit["retest"][arm]["correct"]
                        == scores["answerable"][arm]["correct"], "Answer drift across splits")
        for metric in ("all_ids", "all_text"):
            buckets = rows["answer_by_coverage"][metric]
            require(set(buckets) == {"gained", "lost", "both", "neither"}
                    and sum(r["n"] for r in buckets.values()) == n
                    and all(r["after"] - r["before"] == r["wins"] - r["losses"] for r in buckets.values()),
                    "Unpaired coverage and answer changes")
            for label, side, arm in [("gained", "after", "deployed"), ("lost", "before", "automatic")]:
                require(buckets[label]["n"] + buckets["both"]["n"] == rows[arm][metric]
                        and sum(r[side] for r in buckets.values()) == rows[arm]["correct"],
                        "Coverage does not match answer outcomes")
        for control in ("current", "automatic"):
            for metric in ("correct", "all_ids"):
                change = rows["deployed_vs_" + control][metric]
                require(change["wins"] + change["losses"] + change["ties"] == n
                        and change["wins"] - change["losses"] ==
                        rows["deployed"][metric] - rows[control][metric], "Wrong excerpt pairing")
    return {k: scores["overall"][k]["correct"] for k in modes}


def background(read):
    modes = ("auto", "broad", "auto-semantic", "broad-semantic", "before-archive", "before-labels")
    reports = {k: read("background-" + k) for k in modes}
    for name, info in reports.items():
        require(info["benchmark"] == "PrecisionMemBench"
                and info["commit"] == "61a712a1754e7d27b6dee42da32a2c214b003ece"
                and info["upstream_sha256"] == "b78b2b6be2b8ccdb6000a6253c39acf3bebb1d98c0cc4906c7fb46f32a080c31"
                and info["automatic_background"] == (not name.startswith("broad"))
                and info["device"] == name.endswith("-semantic")
                and valid_sha(info["executable_sha256"]), "Background protocol mismatch")
        single = info["single"]
        require(single["active"] == 43 and single["explicitly_empty"] == 32
                and single["passed"] == single["active_passed"] + single["remaining_passed"]
                and 0 <= single["empty_with_noise"] <= 32 and single["active_passed"] <= 43
                and all(0 <= single[k] <= 1 for k in ("mean_precision", "mean_recall")),
                "Unexpected PrecisionMemBench denominator")
        # The adapter itself short-circuits four blank queries and a zero budget.
        for part, n, searches in (("single", 77, 72), ("session", 12, 12)):
            trial = info[part]
            require(trial["n"] == n and len(set(trial["failures"])) == n - trial["passed"]
                    and trial["provider_calls"]["search"] == searches, f"Missing {part} examples")
    for suffix in ("", "-semantic"):
        require(reports["broad" + suffix]["executable_sha256"] == reports["auto" + suffix]["executable_sha256"],
                "Unpaired prompt filter binaries")
    from reference_audit import DIGEST
    for suffix, run in [("-before", "before-labels"), ("", "auto")]:
        checks = read("reference-audit" + suffix)
        failed = set(checks["missing"] + checks["noise"])
        require(checks["scenarios_sha256"] == DIGEST and checks["n"] == 48
                and checks["executable_sha256"] == reports[run]["executable_sha256"]
                and failed <= set(range(48)) and checks["passed"] + len(failed) == 48,
                "Mismatched bilingual regression run")
    return {name: info["single"]["passed"] for name, info in reports.items()}


def peer_retrieval(report):
    require(report["dataset_sha256"] == "d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442"
            and len(report["reference_sha256"]) == 3 and len(report["full_sha256"]) == 6
            and all(valid_sha(digest) for key in ("reference_sha256", "full_sha256", "cohorts")
                    for digest in report[key].values()), "User document inputs")
    for split, n, abstain in (("50", 43, 3), ("500", 419, 30)):
        systems = {"agent_memory", "lexical_overlap", "mem0_explicit"}
        if split == "50":
            systems.add("hindsight_chunks_onnx")
        for plane, k in (("session", 5), ("turn", 10)):
            row = report["scores"][split][plane]
            marks = row["correct"]
            require(row["metric"] == f"recall_all@{k}" and row["counts"] == {
                "scored": n, "excluded_abstention": abstain,
                "excluded_no_user_target": int(split) - n - abstain},
                "Incorrect user-side retrieval metric or denominator")
            require(set(marks) == systems | {"worldbase"} and set(row["worldbase_vs"]) == systems
                    and all(0 <= score <= n for score in marks.values()), "Missing comparison")
            for name, delta in row["worldbase_vs"].items():
                require(delta["wins"] + delta["losses"] + delta["ties"] == n
                        and marks["worldbase"] - marks[name] == delta["wins"] - delta["losses"],
                        "Inconsistent paired result")
    return {k: r["correct"]["worldbase"] for k, r in report["scores"]["500"].items()}


def timing_runs(series, timing):
    order = series["order"]
    keys = order[0]
    final = series["final"]
    require(len(keys) == len(set(keys)) == len(order) == 3 and all(map(valid_sha, keys))
            and order == [keys[i:] + keys[:i] for i in range(3)]
            and set(keys) == series["median_ms"].keys() == series["samples"].keys()
            and keys[-1] == final == timing["executable_sha256"]
            and series["protocol"] == timing["protocol"] and series["inputs_sha256"] == timing["inputs_sha256"]
            and series["samples"][final][0] == timing["groups"], "Timing trials not comparable")
    for k in keys:
        runs = series["samples"][k]
        require(len(runs) == 3 and all(g.keys() == timing["groups"].keys() for g in runs),
                "Incomplete timing trials")
        for group, ref in timing["groups"].items():
            for run in runs:
                sample = run[group]
                times = sample["warm_ms"]
                require(sample["messages"] == ref["messages"] and sample["bytes"] == ref["bytes"]
                        and sample["first_ms"] >= 0 and len(times) == 10 and times == sorted(times)
                        and times[0] >= 0 and times[-1] == sample["max_ms"]
                        and (times[4] + times[5]) // 2 == sample["median_ms"], "Invalid timing sample")
            require(series["median_ms"][k][group] == sorted(g[group]["median_ms"] for g in runs)[1],
                    "Timing statistic is not the median")


def check_interaction_arm(k, r, reference):
    require(r["n"] == 264 and 0 <= r["correct"] <= 264 - r["invalid"] <= 264
            and sum(r["by_order"]) == sum(r["by_user"].values()) == r["correct"]
            and set(r["by_user"]) == set("abcd") and max(r["by_user"].values()) <= 66
            and r["correct"] - 132 <= r["both"] <= min(r["by_order"])
            and 0 <= r["with_evidence"] <= r["quotes"] <= 8*r["with_evidence"]
            and r["with_evidence"] <= 132 and len(r["by_order"]) == 2 and max(r["by_order"]) <= 132
            and min(r["by_order"]) >= r["both"] >= 0 and min(r["by_user"].values()) >= 0,
            f"Invalid interaction metrics in {k}")
    for group in ("before_and_after", "different_contexts"):
        pair = r[group]
        n = pair["pairs"]
        require(n == reference[group]["pairs"] and (n == 20 if group == "before_and_after" else 0 < n <= 56)
                and len(pair["by_order"]) == 2 and max(pair["by_order"]) <= n
                and pair["correct"] == sum(pair["by_order"]) <= n * 2
                and max(0, pair["correct"] - n) <= pair["all_orders"] <= min(pair["by_order"])
                and 2 * pair["correct"] <= r["correct"], f"Invalid paired interaction tests in {k}")


def interaction_change(read):
    import interaction_change as change
    original, report = read("interaction-choices"), read("interaction-change")
    trials = report["trials"]
    require(report["inputs"] == change.PAGES and change.sha(change.SOURCES) == report["sample"] == change.MANIFEST
            and all(report[k] == original[k] for k in
                    ("model", "format", "key_coverage", "orders", "temperature", "max_tokens"))
            and set(trials) == set(change.PAGES) and original["arms"]["feedback"] == trials["first"]
            and report["base_predictions"] == original["predictions_sha256"]
            and valid_sha(report["extra_predictions"]) and report["new_requests"] == 154
            and report["shared_requests"] == original["requests"] + report["new_requests"] == 924
            and all(report["tokens"][k] >= original["tokens"][k] for k in original["tokens"]),
            "Different fixed-history evidence, predictions or budget")
    for k, r in trials.items():
        check_interaction_arm(k, r, trials["first"])
    for a, b in (("first", "review"), ("first", "topics"), ("review", "topics")):
        delta = report["comparisons"][b+"_"+a]
        changed = 132 - delta["identical"]
        require(0 <= changed <= 132 and all(v >= 0 for v in delta.values())
                and delta["new"] + delta["lost"] <= 2*changed
                and delta["stable_new"] + delta["stable_lost"] <= changed
                and trials[b]["correct"] - trials[a]["correct"] == delta["new"] - delta["lost"]
                and trials[b]["both"] - trials[a]["both"] == delta["stable_new"] - delta["stable_lost"]
                and delta["stable_new"] <= delta["new"] and delta["stable_lost"] <= delta["lost"],
                "Invalid paired interaction comparison")
    return {k: r["correct"] for k, r in trials.items()}


def interactions(report, reader):
    import interactions as benchmark
    arms = report["arms"]
    require(report["format"] == benchmark.FORMAT and report["model"] == reader
            and report["key_coverage"] == {"no_memory_plan": 132, "simple_rag_keys": 132,
                                          "no_memory_keys": 131, "missing_no_memory": ["c/fin_13"]}
            and report["public_sha256"] == benchmark.FILES and report["replay_sha256"] == benchmark.PAGES
            and report["participants"] == 4 and report["sessions"] == 396 and report["turns"] == 1721
            and report["n_questions"] == 132 and report["orders"] == 2 and report["requests"] == 770
            and report["requests"] + report["reused"] == 792 and report["temperature"] == 0
            and report["max_tokens"] == benchmark.choices.LIMIT and valid_sha(report["predictions_sha256"])
            and set(arms) == set(benchmark.ARMS), "Unexpected fixed-trace public replay")
    for k, r in arms.items():
        check_interaction_arm(k, r, arms["none"])
        require(r["with_evidence"] == {"none": 0, "relevant": 132, "feedback": 121}[k],
                f"Changed evidence coverage in {k}")
        if k != "feedback":
            delta = report["feedback_vs"][k]
            require(delta["gained"] - delta["lost"] == arms["feedback"]["correct"] - r["correct"]
                    and 0 <= delta["gained"] + delta["lost"] <= 264, f"Mismatched interaction changes {k}")
    return {k: r["correct"] for k, r in arms.items()}


def history_scale(report, small):
    import history_scale as probe
    n = report["answerable"]
    require(report["format"] == probe.FORMAT and n == 470 and report["n"] == 500
            and report["m_bytes"] == probe.SIZE and valid_sha(report["executable"])
            and report["fixtures"] == {"s": probe.RETRIEVAL["longmemeval_s_cleaned.json"][2], "m": probe.CHECKSUM}
            and report["s_ranks"] == [probe.RANKS, probe.SUPPORTED_RANKS]
            == [small["beforeSha256"], small["afterSha256"]], "Changed long-history release or controls")
    delta = report["differing"]
    require(set(delta) == {"kind", "question", "date", "gold"} and delta["kind"] == delta["question"] == 0
            and all(0 <= v <= 500 for v in delta.values()), "Different questions in the scale pair")
    sizes = report["counts"]
    for corpus in ("s", "m"):
        current = sizes[corpus]
        for name in ("turns", "sessions"):
            size = current[name]
            require(1 <= size["minimum"] <= size["median"] <= size["maximum"]
                    and size["minimum"] <= size["total"] / 500 <= size["maximum"]
                    and sizes["m"][name]["total"] > sizes["s"][name]["total"], "Inconsistent history size")
        methods = [("anchor", "before"), ("support", "after")]
        if corpus == "m":
            methods.append(("previous", None))
        for field, stage in methods:
            row = current[field]
            require(0 <= row["hit1"] <= row["hit5"] <= row["hit10"] <= n
                    and 0 <= row["all5"] <= row["all10"] <= row["hit10"]
                    and row["all5"] <= row["hit5"], "Invalid coverage at increasing cutoff")
            if corpus == "s":
                require(all(round(small["answerable"][k][stage]*n) == v for k, v in row.items()),
                        "S ranks disagree with published controls")
    for key, left in (("scale", sizes["s"]["support"]), ("m_change", sizes["m"]["anchor"]),
                      ("large_pool_change", sizes["m"]["previous"])):
        for metric in ("hit5", "all5", "all10"):
            change = report[key][metric]
            after = sizes["m"]["support"][metric]
            require(change["wins"] - change["losses"] == after - left[metric]
                    and change["wins"] + change["losses"] + change["ties"] == n
                    and 0 <= change["wins"] <= min(after, n - left[metric])
                    and 0 <= change["losses"] <= min(left[metric], n - after)
                    and change["delta_pp"] == round(100 * (after - left[metric])/n, 2),
                    "Invalid scale change counts")


def history_noise(r, current):
    import excerpt_audit
    require(r["n"] == 358 and r["sample"] == excerpt_audit.DEVELOPMENT and r["sessions"] == 384
            and r["development_only"] is True and r["generated_dates"] is True
            and r["executable"] == current["executable"] and valid_sha(r["inputs"]), "Noise replay mismatch")
    counts = r["counts"]
    require(set(counts) == {"anchor", "previous", "support"} and
            len({row["hit1"] for row in counts.values()}) == 1, "First result moved")
    for row in counts.values():
        require(0 <= row["hit1"] <= row["hit5"] <= row["hit10"] <= 358
                and 0 <= row["all5"] <= row["all10"] <= row["hit10"]
                and row["all5"] <= row["hit5"], "Inconsistent development recall")
    for metric in ("hit1", "hit5", "hit10", "all5", "all10"):
        change = r["change"][metric]
        require(change["wins"] + change["losses"] + change["ties"] == 358
                and change["wins"] - change["losses"] == counts["support"][metric] - counts["previous"][metric]
                and 0 <= change["wins"] <= counts["support"][metric]
                and 0 <= change["losses"] <= counts["previous"][metric], "Noise pair changed")


def official_recall(report, single):
    import recall_official as ref
    from assets import sha
    require(report["dataset"] == single["evaluation"] == "huggingface/recall-eval"
            and report["reference"] == ref.REVISION and report["bucket"] == ref.BUCKET
            and report["current"] == single["revision"] == ref.recall.REVISION
            and report["manifest"] == sha(ref.MANIFEST)
            and report["scorer"] == ref.recall.FILES["score.py"]["sha256"]
            and report["adapter"] == sha(Path(ref.__file__)) and report["hits"] == single["hits_sha256"]["current"]
            and report["single"] and single["single"] and report["limit"] == 8 and report["reference_models_run"] == 0
            and report["references"].keys() == ref.ARMS.keys(), "Incorrect Recall-Eval reference protocol")
    new = report["worldbase"]["groups"]
    for name, row in single["scores"].items():
        require(row["n"] == new[name]["n"] and all(row["current"][k] == new[name][k]
                for k in ("hit1", "found8", "mrr8", "median_chars")), "Changed one-message results")
    for arm, summary in {**report["references"], "worldbase": report["worldbase"]}.items():
        groups = summary["groups"]
        require(groups.keys() == single["scores"].keys()
                and all(0 <= r["hit1"] <= r["found8"] <= r["n"] == new[k]["n"] for k, r in groups.items())
                and abs(summary["macro_mrr8"] - sum(groups[g]["mrr8"] for g in ref.SETS) / len(ref.SETS)) < .000011,
                f"Wrong Recall-Eval MRR or counts for {arm}")
        for part, keys in (("dev", ref.recall.DEV), ("heldout", ref.recall.TEST), ("overall", ref.SETS)):
            require(all(groups[part][k] == sum(groups[g][k] for g in keys)
                        for k in ("n", "hit1", "found8")), f"Invalid {part} totals")
        if arm in ref.ARMS:
            for part in ("overall", "heldout"):
                delta = summary["paired"][part]
                require(delta["wins"] + delta["losses"] + delta["ties"] == groups[part]["n"]
                        and delta["wins"] - delta["losses"] == new[part]["found8"] - groups[part]["found8"],
                        f"Inconsistent pairs for {arm}")
    return {k: s["groups"]["overall"]["found8"] for k, s in
            {**report["references"], "worldbase": report["worldbase"]}.items()}


def public(read, reader):
    history_scale(read("history-scale"), read("supported"))
    history_noise(read("history-noise"), read("history-scale"))
    before, after = read("peer-anchors"), read("peer-retrieval")
    require(before["anchors_only"] is True and after["anchors_only"] is False and
            all(before[k] == after[k] for k in ("cohorts","full_sha256","reference_sha256","dataset_sha256")),
            "Different user document inputs")
    for suffix in ("", "-current"):
        compare_retrieval(read("history" + suffix), read("engram" + suffix), read("locomo" + suffix))
    for name in ("history", "page", "longmemeval", "locomo"):
        old, current = read(name), read(name + "-current")
        require(old["protocol"] == current["protocol"] and old["beforeSha256"] == current["beforeSha256"]
                and old["questions"] == current["questions"] and valid_sha(current["afterSha256"]),
                f"Different comparison or denominator: {name}")
        row = current["answerable"]
        n = row["n"]
        for metric in ("hit1", "hit5", "all5"):
            delta = row[metric]
            require(delta["improved"] - delta["regressed"] == round(n * (delta["after"] - delta["before"]))
                    and 0 <= delta["improved"] + delta["regressed"] <= n,
                    f"Mismatched {metric} change in {name}")
    full_passages(read("locomo-passages"))
    dialogue, current = read("locomo-dialogue"), read("locomo-current")
    require(dialogue["afterSha256"] == current["afterSha256"] and
            dialogue["beforeSha256"] == "ba8eafb3a1712ab1eda1e5c7576724cc90e5e6d6dd4bffde6b077ca4c59ac62d",
            "Different named-speaker experiment")
    for report in (dialogue, current):
        require(report["bootstrap"]["unit"] == "conversation" and report["bootstrap"]["units"] == 10,
                "Wrong sampling unit")
        subsets = [report["dialogueSplit"][k] for k in ("development", "retest")]
        require([(s["conversations"], s["n"]) for s in subsets] == [(6, 879), (4, 648)], "Wrong dialogue split")
        for metric in ("hit1", "hit5", "all5", "hit10", "all10"):
            whole = report["answerable"][metric]
            require(whole["after"] == current["answerable"][metric]["after"], "Different dialogue ranks")
            for stage in ("before", "after"):
                require(sum(round(s["n"] * s[metric][stage]) for s in subsets) == round(1527 * whole[stage]),
                        f"Dialogue split {stage} {metric}")
            for change in ("improved", "regressed"):
                require(sum(s[metric][change] for s in subsets) == whole[change], f"Dialogue pairs {metric}")
    answers = read("prefeval-choices")
    require(answers["reader"] == reader and answers["n"] == 739, "PrefEval model or subset")
    for arm in ("released", "keywords", "device", "none"):
        require(0 <= answers["correct"][arm] <= answers["n"], "PrefEval scores")
    raw, live = read("recall"), read("recall-live")
    require(raw["inputs_sha256"] == live["inputs_sha256"], "Recall-Eval live input mismatch")
    for label, n in [("overall", 676), ("dev", 540), ("heldout", 136)]:
        ref = raw["scores"][label]
        require(n == ref["n"] == live["scores"][label]["n"], f"Recall-Eval {label}")
        require(0 <= ref["current"]["hit1"] <= ref["current"]["hit5"] <= ref["current"]["found8"] <= n,
                f"Inconsistent top-k ranks, {label}")
    offline, online, single = [read("recall-current" + k) for k in ("", "-live", "-single")]
    require(offline["inputs_sha256"] == online["inputs_sha256"] == single["inputs_sha256"] == raw["inputs_sha256"]
            and offline["hits_sha256"]["current"] == online["hits_sha256"]["baseline"]
            and single["single"] and not offline["single"] and not online["single"], "Wrong recall comparison")
    parity_report = read("recall-parity")
    parity = parity_report["groups"]
    timing = read("latency")
    require(timing["executable_sha256"] == parity_report["executable_sha256"]
            and timing["inputs_sha256"] == offline["inputs_sha256"]
            and timing["groups"].keys() == parity.keys(), "Timing protocol mismatch")
    for name, sample in timing["groups"].items():
        times = sample["warm_ms"]
        require(len(times) == 10 and times == sorted(times) and times[0] >= 0 and sample["first_ms"] >= 0
                and sample["messages"] > 0 and sample["bytes"] > 0 and sample["max_ms"] == times[9]
                and sample["median_ms"] == (times[4] + times[5]) // 2, f"Latency sample: {name}")
    timing_runs(read("latency-runs"), timing)
    changes = read("recall-keywords-change")
    require(parity.keys() == offline["inputs_sha256"].keys() and sum(g["questions"] for g in parity.values()) == 676,
            "Session order comparison incomplete")
    for name, group in parity.items():
        require(group["input_sha256"] == offline["inputs_sha256"][name]
                and group["indexed_sha256"] == offline["hits_sha256"]["current"][name]
                and group["in_database_order_sha256"] == group["live_sha256"] ==
                online["hits_sha256"]["current"][name], f"Session order replay differs in {name}")
    require(changes["hits_sha256"]["current"] == offline["hits_sha256"]["current"]
            and changes["hits_sha256"]["baseline"] == raw["hits_sha256"]["baseline"], "Wrong keyword baseline")
    for report in (offline, online, single, changes):
        for label, n in [("overall", 676), ("dev", 540), ("heldout", 136)]:
            row = report["scores"][label]
            current = row["current"]
            require(row["n"] == n and 0 <= current["hit1"] <= current["hit5"] <= current["found8"] <= n,
                    f"Invalid model-free Recall-Eval: {label}")
    # Keep the earlier offline measurements distinct from the requested
    # OpenCode Go run: the readers and answer protocols differ.
    from v2 import MODEL as offline_reader
    from opencode_go import MODEL
    from go_v2 import LIMIT, MAX_BYTES, PUBLIC, PREVIOUS
    from go_pref import FORMAT, REPLAYS, MODES
    from go_choices import LIMIT as choice_limit
    lexical, public_choices = read("prefeval-vocabulary"), read("go-pref")
    require(lexical["full"]["n"] == 762 and lexical["full"]["synthetic_profiles"] == 49
            and lexical["split"] == "test" and lexical["baseline_sha256"] == REPLAYS["keywords"]
            and lexical["current_sha256"] == REPLAYS["current"], "New preference evidence differs")
    contextual = read("prefeval-context")
    require(contextual["baseline_sha256"] == REPLAYS["vocabulary"]
            and contextual["current_sha256"] == lexical["current_sha256"]
            and contextual["split"] == "test" and contextual["full"]["n"] == 762,
            "Unexpected prior context replay")
    require(public_choices["model"] == MODEL and public_choices["format"] == FORMAT
            and public_choices["replay_sha256"] == REPLAYS
            and public_choices["max_tokens"] == choice_limit and public_choices["temperature"] == 0
            and public_choices["n_questions"] == 739 and public_choices["orders"] == 2
            and public_choices["requests"] + public_choices["reused"] == 739 * 2 * len(MODES)
            and valid_sha(public_choices["predictions_sha256"]), "Preference prompts or budgets differ")
    selected = public_choices["arms"]
    partitions = public_choices["by_current_recall"]
    require(sum(row["n_questions"] for row in partitions.values()) == 739, "Wrong recall partitions")
    for arm in MODES:
        row = selected[arm]
        require(row["n"] == 1478 and 0 <= row["correct"] <= row["n"] - row["invalid"] <= row["n"]
                and sum(row["by_order"]) == row["correct"]
                and sum(r["correct"][arm] for r in partitions.values()) == row["correct"],
                f"PrefEval answer counts in {arm}")
        if arm != "current":
            change = public_choices["current_vs"][arm]
            require(change["n"] == 739 and change["wins"] - change["losses"] ==
                    selected["current"]["correct"] - row["correct"], f"Wrong preference effect in {arm}")
            if arm != "none":
                require(answers["replay_sha256"][arm] == REPLAYS[arm], "Historical replay differs")
    require(reader == offline_reader, "Unexpected historical reader")
    historical = [read(name) for name in ("v2-reader", "v2-vs-keywords", "v2-direct-initial")]
    for report, style in zip(historical, ["boxed-prefix", "boxed-prefix", "direct"]):
        require(report["model"] == offline_reader and report["scores"]["overall"]["n"] == 294
                and report["answer_style"] == style, "Historical V2 protocol changed")
    a, b, _ = historical
    require(a["predictions_sha256"]["with_memory"] == b["predictions_sha256"]["with_memory"]
            and a["scores"]["overall"]["with_memory"] == b["scores"]["overall"]["with_memory"],
            "Historical V2 treatment mismatch")
    go = read("go-v2")
    require(go["model"] == MODEL and go["max_tokens"] == LIMIT and go["temperature"] == 0
            and go["evidence_limit_bytes"] == MAX_BYTES, "V2 reader or budget mismatch")
    require(go["inputs"].keys() == PUBLIC.keys(), "V2 needs all five arms")
    scores = go["scores"]["overall"]
    v2 = {}
    for mode, expected in PUBLIC.items():
        src = go["inputs"][mode]
        s = scores[mode]
        require(src["evidence"] == expected and valid_sha(src["predictions"]) and src["catalog_checks"]
                and src["tokens"]["input"] > 0 and src["tokens"]["output"] > 0,
                f"V2 input mismatch in {mode}")
        require(s["n"] == 294 and 0 <= s["correct"] <= 294 - s["unknown"] <= 294
                and 0 <= s["truncated"] <= 294 and 0 <= s["median_bytes"] <= MAX_BYTES
                and (mode != "none" or s["median_bytes"] == 0), f"V2 denominator in {mode}")
        v2[mode] = s["correct"]
    for key, delta in scores["paired"].items():
        before, after = key.split("_to_")
        require(delta["wins"] + delta["losses"] + delta["ties"] == 294
                and v2[after] - v2[before] == delta["wins"] - delta["losses"],
                f"Inconsistent V2 pairing {key}")
    previous = read("go-v2-previous")
    require(previous["model"] == MODEL and previous["temperature"] == 0
            and previous["max_tokens"] == LIMIT and not previous["previous"], "Invalid earlier V2 run")
    for mode, expected in PREVIOUS.items():
        old = previous["inputs"][mode]
        delta = go["previous"][mode]
        pair = delta["paired"]
        require(old["evidence"] == delta["evidence"] == expected and valid_sha(old["predictions"])
                and old["predictions"] == delta["predictions"]
                and previous["scores"]["overall"][mode]["correct"] == delta["correct"]
                and delta["reused"] + delta["requests"] == 294
                and 0 <= delta["reused"] <= 294
                and pair["wins"] + pair["losses"] <= delta["requests"]
                and pair["wins"] + pair["losses"] + pair["ties"] == 294
                and pair["wins"] - pair["losses"] == v2[mode] - delta["correct"]
                and (PUBLIC[mode] != expected or delta["reused"] == 294), f"V2 changed prompts in {mode}")
        for version in (previous, go):
            diagnostic = version["phrase_diagnostic"][mode]
            require(diagnostic["choice"]["n"] == 69 and sum(s["n"] for s in diagnostic.values()) == 294
                    and all(sum(s[k] for s in diagnostic.values()) == version["scores"]["overall"][mode][k]
                            for k in ("correct", "unknown")), "Invalid phrase diagnostic")
    return dict(interactions=interactions(read("interaction-choices"), MODEL),
                interaction_change=interaction_change(read),
                step_search=step_recall(read("go-v2-steps"), go),
                long_answers=long_answers(read), session_all5=sessions(read), background=background(read),
                user_only=peer_retrieval(read("peer-retrieval")), user_only_control=peer_retrieval(read("peer-anchors")),
                preference_correct_historical=answers["correct"],
                preference_correct={k:v["correct"] for k,v in selected.items()},
                official_single=official_recall(read("recall-official"), single),
                coding_and_chat=offline["scores"]["overall"]["current"]["found8"],
                coding_and_chat_live=online["scores"]["overall"]["current"]["found8"], v2_correct=v2)


def step_recall(report, control):
    from go_v2 import STEPS, LIMIT, MAX_BYTES
    from opencode_go import MODEL
    require(report["model"] == MODEL and report["max_tokens"] == LIMIT and report["temperature"] == 0
            and report["evidence_limit_bytes"] == MAX_BYTES and report["inputs"].keys() == STEPS.keys(),
            "Changed V2 step input protocol")
    scores = report["scores"]
    for mode, digest in STEPS.items():
        src = report["inputs"][mode]
        require(src["evidence"] == digest and valid_sha(src["predictions"]) and src["catalog_checks"]
                and src["tokens"]["input"] > 0 and src["tokens"]["output"] > 0, "V2 step evidence mismatch")
        if mode != "steps":
            require(src == control["inputs"][mode] and scores["overall"][mode] == control["scores"]["overall"][mode],
                    "Different paired V2 step control")
        parts = ("development", "clients")
        require(all(sum(scores[part][mode][k] for part in parts) == scores["overall"][mode][k]
                    for k in ("n", "correct", "unknown", "truncated")), "Wrong V2 step split totals")
        diagnostic = report["phrase_diagnostic"][mode]
        require(diagnostic["choice"]["n"] == 69 and sum(v["n"] for v in diagnostic.values()) == 294
                and sum(scores.get(part+"_matches", {}).get(mode, {}).get("n", 0) for part in parts)
                == diagnostic["matches"]["n"], "Missing step diagnostic")
    for name, n in (("overall",294), ("development",174), ("clients",120),
                    ("development_phrases",140), ("clients_phrases",85)):
        group = scores[name]
        for mode in STEPS:
            row = group[mode]
            require(row["n"] == n and 0 <= row["correct"] <= n - row["unknown"] <= n
                    and 0 <= row["truncated"] <= n and 0 <= row["median_bytes"] <= MAX_BYTES,
                    "Wrong step question count")
        for mode in ("none", "tasks"):
            pair = group["paired"][mode + "_to_steps"]
            require(pair["wins"] + pair["losses"] + pair["ties"] == n
                    and pair["wins"] - pair["losses"] == group["steps"]["correct"] - group[mode]["correct"],
                    "Invalid V2 step pairing")
    changes = report["exposure_change"]
    for name, n in (("overall", 225), ("development", 140), ("clients", 85)):
        cells = changes[name]
        require(set(cells) <= {"neither", "gained", "lost", "both"}
                and sum(c["n"] for c in cells.values()) == n, "Misaligned short-answer counts")
        for c in cells.values():
            require(c["steps"] - c["tasks"] == c["wins"] - c["losses"]
                    and 0 <= c["wins"] <= min(c["steps"], c["n"] - c["tasks"])
                    and 0 <= c["losses"] <= min(c["tasks"], c["n"] - c["steps"]),
                    "Inconsistent changes in V2 short answers")
        for mode, event in (("tasks", "lost"), ("steps", "gained")):
            totals = report["phrase_diagnostic"][mode]["matches"] if name == "overall" else scores[name + "_matches"][mode]
            for metric, field in (("n", "n"), ("correct", mode)):
                require(sum(v[field] for k, v in cells.items() if k in ("both", event)) == totals[metric],
                        "Mismatched answers when the reference phrase appears")
        parts = ("development", "clients") if name == "overall" else (name + "_web", name + "_enterprise")
        require(set(cells) == set().union(*(changes[p] for p in parts)) and all(
            sum(changes[p].get(k, {}).get(metric, 0) for p in parts) == v
            for k, c in cells.items() for metric, v in c.items()), "Mismatched V2 domain totals")
    return {key: scores[key]["steps"]["correct"] for key in ("overall", "development", "clients")}


def paired(run, empty, mode, reader):
    require(valid_sha(run["build_sha256"]) and run["build_sha256"] == empty["build_sha256"],
            "The comparison requires one application build")
    for report in (run, empty):
        require(report["revision"] == reader and report["temperature"] == 0 and report["max_tokens"] == 384
                and report["search_mode"] == "lexical" and report["redaction"] == (mode == "redacted"),
                "Mismatched model, mode, budget or privacy")
        require(report["preferences"] == {"useMemory": True, "updateMemory": True, "cliHistory": False}
                and report["cli_memory_flags"] == [],
                "Inconsistent use and learning permissions")
        require(valid_sha(report["run_sha256"]), "Missing live trace fingerprint")
    for report, arms, n, writes in ((run, {"DC", "CD", "CC", "DD"}, 16, 14),
                                    (empty, {"DD", "CC"}, 5, 0)):
        matched = report["matched_usage"]
        require(set(matched) == {"desktop", "cli"}, "Missing first-request usage")
        for cases in matched.values():
            require(set(cases) == {"preference", "workflow", "checkpoint", "before_edit", "before_forget"}
                    and all(row["n"] == (1 if writes == 0 else 4) and row["tool_counts"]
                            and min(row["tool_counts"]) > 0 and 0 < row["initial_input"] <= row["total_input"]
                            and row["elapsed_seconds"] >= 0 for row in cases.values()), "Incorrect matched usage")
        require(sum(row["total_input"] for cases in matched.values() for row in cases.values())
                <= report["provider"]["tokens"]["input"], "Matched usage exceeds total usage")
        by_arm = report["per_direction"]
        require(set(by_arm) == arms, "Missing client pair")
        for arm, row in by_arm.items():
            require(row["n"] == n and row["writes"] == writes and 0 <= row["visible_receipts"] <= writes,
                    f"Incomplete {mode} {arm}")
            require(0 <= row["exact"] <= row["correct"] <= n and 0 <= row["stored"] <= writes and
                    0 <= row["injected"] <= n and 0 <= row["stale_in_request"] <= n,
                    f"Invalid {mode} {arm} counts")
        for client, code in [("desktop", "D"), ("cli", "C")]:
            local = report["per_client"][client]
            for field in ["writes", "stored", "visible_receipts", "n", "correct", "exact", "injected", "stale_in_request"]:
                index = 0 if field in ("stored", "writes", "visible_receipts") else 1
                require(sum(r[field] for arm, r in by_arm.items() if arm[index] == code) == local[field],
                        f"Inconsistent {client}/{field} totals")
        for pair, values in report["paired"].items():
            a, b = pair.split("_vs_")
            for arm in (a, b):
                require(values["n"] == n and values["both_correct"] + values["only_" + arm] ==
                        by_arm[arm]["correct"], f"Invalid pairing in {pair}")
    return {client: [run["per_client"][client]["correct"], empty["per_client"][client]["correct"]]
            for client in ("desktop", "cli")}


def history_clients(report, builds, reader):
    groups = report["scores"]
    completed = [56 - groups["overall"][app]["budget_failures"] - groups["overall"][app]["empty_replies"]
                 for app in ("desktop", "cli")]
    require(report["build"] in builds and report["judge"] == reader and not report["redaction"]
            and report["reader_limit"] == 384 and report["provider"]["verified_turns"] == 112
            and report["sample_sha256"] == "42d28e90f58dae70c8b9aaad8e87f3e9cab04d2f914db5f9121912265ff87f46"
            and max(completed) <= report["judgments"]["requests"] <= sum(completed), "Unexpected public client test conditions")
    buckets = {"single-session-user", "single-session-assistant", "single-session-preference",
               "temporal-reasoning", "knowledge-update", "multi-session", "abstain"}
    require(set(groups) == buckets | {"answerable", "overall"}, "Missing client tasks")
    for key, entries in groups.items():
        n = {"answerable": 48, "overall": 56}.get(key, 8)
        require(entries["n"] == n, "Unexpected public client group size")
        matches = entries["parity"]
        require(0 <= matches["diverged_after_same_first_read"] <= matches["same_query_and_result"]
                <= matches["same_query"] <= matches["both_read"] <= n
                and 0 <= matches["same_response"] <= n and 0 <= matches["same_shown_chats"] <= n,
                "Inconsistent first lookup comparisons")
        if key not in buckets:
            parts = buckets if key == "overall" else buckets - {"abstain"}
            require(all(value == sum(groups[b]["parity"][metric] for b in parts)
                        for metric, value in matches.items()), "Lookup subtotals differ")
        for app in ("desktop", "cli"):
            row = entries[app]
            require(0 <= row["shown_all"] <= row["shown_any"] <= row["shown_n"]
                    and row["shown_n"] == {"overall": 48, "abstain": 0}.get(key, n)
                    and 0 <= row["sessions_mode"] <= row["searched"] <= n
                    and 0 <= entries["both_correct"] <= row["correct"] <= n - row["budget_failures"] - row["empty_replies"]
                    and n <= row["requests"] <= n * 12, "Inconsistent public client counts")
            if key not in buckets:
                parts = buckets if key == "overall" else buckets - {"abstain"}
                require(all(value == sum(groups[b][app][metric] for b in parts)
                            for metric, value in row.items()), "Group total differs")
        if "desktop_vs_cli" in entries:
            delta = entries["desktop_vs_cli"]
            require(delta["wins"] + entries["both_correct"] == entries["desktop"]["correct"]
                    and delta["losses"] + entries["both_correct"] == entries["cli"]["correct"],
                    "Inconsistent paired outcomes")
    return {app: groups["overall"][app]["correct"] for app in ("desktop", "cli")}


def preference_clients(report, builds, reader):
    require(report["sample"] == "33921fa5be805d7aac7dc03669c6a9ebea0b6a7a5281d19c4b675807a8da569f"
            and report["build"] in builds and report["model"] == reader and report["reader_limit"] == 384
            and not report["redaction"] and report["temperature"] == 0 and report["search_mode"] == "lexical"
            and valid_sha(report["protocol"]) and valid_sha(report["run"]), "Client preference trial")
    groups = report["arms"]
    require(set(groups) == {"DC", "CD", "emptyC", "emptyD"}, "Client profile controls")
    for arm, row in groups.items():
        n = row["n"]
        writes = 0 if arm.startswith("empty") else n
        require(n == 49 and 0 <= row["correct"] <= n - row["invalid"] and 0 <= row["capped"] <= row["invalid"]
                and 0 <= row["saved"] <= writes and 0 <= row["write_receipts"] <= writes
                and 0 <= row["initial"] <= row["any"] <= n
                and 0 <= row["correct_when_exposed"] <= min(row["any"], row["correct"])
                and 0 <= row["history_lookups"] <= n, "Incorrect preference counts")
    require(294 - sum(r["capped"] for r in groups.values()) <= report["provider"]["verified_turns"] <= 294,
            "Incorrect number of verified preference turns")
    for field, before, after in (("desktop", "emptyD", "CD"), ("cli", "emptyC", "DC"),
                                 ("desktop_vs_cli", "DC", "CD")):
        d = report[field]
        require(d["wins"] + d["losses"] + d["ties"] == 49
                and d["wins"] - d["losses"] == groups[after]["correct"] - groups[before]["correct"],
                "Client preference pairs differ")
    return {k: r["correct"] for k, r in groups.items()}


def trajectory_clients(report, builds, reader, single, pilot=False):
    expected = ("7263abc745054a196efa59df4f9797541e3ba0ce439f1df2d95f3c4ad1b401d5" if pilot else
                "f37b3d901d4f12141a1fdbfcc52f5d2a506ef26c8bbdbeea535922f775c404cf")
    size = 24 if pilot else 120
    require(report["sample"] == expected
            and valid_sha(report["build"]) and (pilot or report["build"] in builds) and report["model"] == reader == single["model"]
            and report["reader_limit"] == 384 and single["max_tokens"] == 1024
            and report["temperature"] == single["temperature"] == 0
            and report["provider"]["verified_turns"] == 2 * size and valid_sha(report["raw_sha256"])
            and valid_sha(report["protocol"]), "Client trajectory trial")
    require(set(report["tools"]) == {"search_conversations", "read_transcript_range", "recall_context",
                                     "search_transcript", "finish_task"}
            and report["page_sha256"] == single["inputs"]["tasks"]["evidence"]
            and report["predictions"] == {mode: single["inputs"][mode]["predictions"]
                                           for mode in ("none", "tasks")}, "Different V2 controls")
    domains = {"web", "enterprise"}
    types = {"procedure", "static-environment", "dynamic-environment"}
    groups = report["arms"]
    require(set(groups) == domains | types | {"overall"} and set(report["histories"]) == domains
            and all(valid_sha(v) for v in report["histories"].values()), "V2 coverage changed")
    totals = groups["overall"]["correct"]
    for label, row in groups.items():
        n = size if label == "overall" else (size // 2 if label in domains else size // 3)
        require(row["n"] == n and set(row["correct"]) == {"desktop", "cli", "none", "tasks"}
                and all(0 <= k <= n for k in row["correct"].values()), "Invalid V2 denominator")
        parity = row["first_read"]
        require(0 <= parity["diverged_after_same_result"] <= parity["same_result"] <= parity["same_query"]
                <= parity["both_read"] <= n and 0 <= parity["both_correct"] <= min(
                    row["correct"]["desktop"], row["correct"]["cli"]), "Incorrect paired V2 tool counts")
        for client in ("desktop", "cli"):
            r = row[client]
            require(0 <= r["default_mode"] <= r["searched"] and 0 <= r["caps"] <= r["empty"] <= n - row["correct"][client]
                    and n <= r["calls"] <= 12 * n and 0 <= r["has_task_id"] <= n
                    and 0 <= r["steps_mode"] <= r["searched"] <= n and 0 <= r["unknown"] <= n - row["correct"][client],
                    "Invalid trajectory session count")
    for subset in (domains, types):
        for branch in ("desktop", "cli", "correct", "first_read"):
            require(all(value == sum(groups[k][branch][metric] for k in subset)
                        for metric, value in groups["overall"][branch].items()), "V2 totals differ")
    for before, after in (("cli", "desktop"), ("tasks", "desktop"), ("tasks", "cli")):
        d = report[after + "_vs_" + ("page" if before == "tasks" else before)]
        require(d["wins"] + d["losses"] + d["ties"] == size
                and d["wins"] - d["losses"] == totals[after] - totals[before], "V2 paired totals")
    return totals


def pilot_change(before, after, report):
    from assets import sha
    require(report["builds"] == [r["build"] for r in (before, after)]
            and len(set(report["builds"])) == 2
            and report["runs"] == [r["raw_sha256"] for r in (before, after)]
            and report["sample"] == before["sample"] == after["sample"]
            and report["protocol"] == before["protocol"] == after["protocol"]
            and report["script"] == sha(Path(__file__).with_name("trajectory_change.py"))
            and report["model"] == before["model"] == after["model"]
            and report["temperature"] == 0, "Different pilot, model or protocol")
    clients = report["arms"]
    require(clients.keys() == {"desktop", "cli"}, "Incomplete pilot pair")
    for app, change in clients.items():
        for phase, record in (("before", before), ("after", after)):
            totals = record["arms"]["overall"]
            row = change[phase]
            require(row["n"] == 24 and row["correct"] == totals["correct"][app]
                    and row["caps"] == totals[app]["caps"] and row["steps"] == totals[app]["steps_mode"]
                    and 1 <= row["median_calls"] <= 12 and row["calls"] == totals[app]["calls"]
                    and all(sum(c[phase]["tokens"][k] for c in clients.values()) == n
                            for k, n in record["provider"]["tokens"].items()),
                    "Different development pilot totals")
        paired = change["change"]
        require(paired["wins"] + paired["losses"] + paired["ties"] == 24
                and paired["wins"] - paired["losses"] == change["after"]["correct"] - change["before"]["correct"]
                and 0 <= change["recovered_from_cap"] <= min(paired["wins"], change["before"]["caps"])
                and 0 <= change["lost_to_cap"] <= min(paired["losses"], change["after"]["caps"])
                and 0 <= change["fewer_requests"] <= 24 - change["more_requests"] <= 24,
                "Incorrect client pilot pair counts")
    return {app: change["change"] for app, change in clients.items()}


def learning(read, builds, reader):
    # Keep these denominators fixed. A missing read or control is a failed
    # run, including when dropping it would raise a reported percentage.
    def trial(name, n):
        d = read(name + "-clients")
        require(d["model"] == reader and d["build_sha256"] in builds
                and d["max_tokens"] == 384 and d["temperature"] == 0
                and valid_sha(d["run_sha256"]) and valid_sha(d["script_sha256"])
                and d["provider"]["verified_turns"] == n, "Wrong learning protocol for " + name)
        return d

    def sums(total, rows, fields):
        require(all(sum(r[k] for r in rows.values()) == total[k] for k in fields),
                "Learning trial subtotals differ")

    def paired_counts(row, n):
        require(row["n"] == n and row["wins"] + row["losses"] + row["ties"] == n
                and 0 <= row["both"] <= min(row["on"], row["off"])
                and row["both"] + row["wins"] == row["on"]
                and row["both"] + row["losses"] == row["off"], "Unpaired learning trial")

    a = trial("access", 43)
    overall = a["overall"]
    require((overall["n"], overall["reads"], overall["denied"], overall["default_turns"]) == (43,30,14,39)
            and 0 <= overall["disclosed"] <= 14 and 0 <= overall["correct"] <= 30
            and all(a["by_case"][k]["n"] == 2 for k in ("one_turn","one_turn_resumed","no_save",
                                                        "one_turn_write","one_turn_history"))
            and all(a["by_case"][k]["n"] == 1 for k in ("history_revoked", "history_granted",
                                                        "history_narrowed", "history_default", "plan"))
            and set(a["by_client"]) == {"cli","desktop"}, "Invalid permissions matrix")
    for key in ("by_case", "by_client"):
        sums(overall, a[key], overall.keys())

    situations = trial("situation", 140)
    paired_counts(situations["overall"], 32)
    for key in ("by_client", "by_use"):
        require(len(situations[key]) == 2, "Unbalanced situation conditions")
        for part in situations[key].values():
            paired_counts(part, 16)
        sums(situations["overall"], situations[key], ("on", "off", "both", "wins", "losses", "ties"))
    for case, n, scored in [("teach", 32, 0), ("probe", 64, 64), ("control", 24, 0),
                            ("counterexample", 4, 0), ("sibling", 8, 4), ("veto", 4, 0), ("paused", 4, 0)]:
        value = situations["integrity"][case]
        require((value["n"], value["graded"]) == (n, scored) and 0 <= value["correct"] <= scored
                and all(0 <= value[field] <= n for field in ("state_ok", "signal_ok", "visible")),
                "Incomplete situational choice trial")
    d = trial("reflection", 256)
    checks = d["integrity"]
    require(sum(r["n"] for r in checks.values()) == 256
            and all(0 <= r["correct"] <= r["graded"] <= r["n"] and 0 <= r["state_ok"] <= r["n"]
                    and 0 <= r["wrong_injection"] <= r["n"] for r in checks.values())
            and checks["dissent"]["n"] == checks["preserve"]["n"] == 4
            and checks["withdraw"]["n"] == checks["exception"]["n"] == 8,
            "Inference accounting mismatch")
    for name, n in (("decision",64), ("style",16)):
        group = d[name]
        totals = group["overall"]
        paired_counts(totals, n)
        require(set(group["by_client"]) == {"cli", "desktop"} and checks[name]["graded"] == n*2
                and checks[name]["correct"] == totals["on"] + totals["off"], "Incorrect answer totals")
        for k in ("by_client", "by_profile", "by_phase"):
            sums(totals, group[k], ("n", "off", "on", "both", "wins", "losses", "ties"))
            for row in group[k].values():
                paired_counts(row, n//len(group[k]))
        for mode in ("on", "off"):
            pair = group["opposite_users_" + mode]
            require(pair["n"] == n//2 and 0 <= pair["both_correct"] <= totals[mode]//2,
                    "Incomplete opposite-user comparison")

    x = trial("transfer", 100)
    for phase, n, observations in (("audience",8,22),("topic",8,20),("project",2,16)):
        group = x[phase]
        total = group["overall"]
        require(set(group["by_direction"]) == {"DC","CD"} and total["observations"] == observations
                and total["expected_hints"] == n, "Missing conditional transfer controls")
        for r in (total, *group["by_direction"].values()):
            pair = r["paired"]
            require(r["pairs"] == (n if r is total else n//2) == pair["wins"] + pair["losses"] + pair["ties"]
                    and pair["wins"] - pair["losses"] == r["after"] - r["before"]
                    and 0 <= r["wrong_injection"] <= r["observations"], "Unpaired transfer effect")
        sums(total, group["by_direction"], set(total)-{"paired"})

    follow = read("followup-clients")
    result, audit = follow["overall"], follow["integrity"]
    # Six profiles, five teaching briefs, 16 first answers and three
    # controls per profile. A miss must add exactly one live question.
    extra = sum(result[c]["extra_turns"] for c in ("off", "on"))
    trial("followup", 144 + audit["teach_questions"] + extra)
    require(0 <= audit["teach_questions"] <= 30 and len(audit["support"]) == 6
            and 0 <= audit["ready"] <= 6 and all(0 <= k <= 5 for k in audit["support"])
            and 0 <= audit["wrong_exposure"] <= 108 and 0 <= audit["controls_with_hint"] <= 12,
            "Wrong follow-up evidence count")
    for name, groups in (("by_reader", {"cli", "desktop"}), ("by_profile", {"risk", "nextAction", "realUse"}),
                         ("by_brief", {"plain", "one_extra_detail"})):
        require(set(follow[name]) == groups, "Missing follow-up condition")
        for r in (result, *follow[name].values()):
            p = r["paired"]
            require(r["n"] == (48 if r is result else 48 // len(groups)) == p["wins"] + p["losses"] + p["ties"]
                    and p["wins"] - p["losses"] == r["on"]["first_hit"] - r["off"]["first_hit"],
                    "Unpaired follow-up effect")
            for condition in ("off", "on"):
                c = r[condition]
                require(0 <= c["exclusive"] <= c["first_hit"] <= r["n"]
                        and c["first_hit"] + c["extra_turns"] == r["n"] and 0 <= c["hints"] <= r["n"],
                        "Miscounted second turns")
        for key in ("off", "on"):
            sums(result[key], {k: row[key] for k, row in follow[name].items()}, result[key].keys())

    h = trial("recovery", 32)
    for case in ("sibling", "kept", "dispute", "paused"):
        q = h["feedback"][case]
        require(q["n"] == 2 and 0 <= q["state_ok"] <= 2
                and 0 <= q["correct"] <= q["graded"] == (2 if case in ("kept", "paused") else 0)
                and 0 <= q["command_sent"] <= q["graded"] and 0 <= q["hints"] <= 2,
                "Incomplete review of obsolete workflow")
    require(valid_sha(h["fixture_sha256"]) and set(h["by_group"]) == {"green","repair"}
            and set(h["by_client"]) == {"cli","desktop"}
            and all(r["n"] == 12 and r["history_pairs"] == 4
                    and 0 <= r["both_histories_correct"] <= min(4,r["correct"]//2)
                    for r in h["by_client"].values()), "Missing repair-history control")
    for key in ("by_case", "by_client", "by_group"):
        sums(h["overall"], h[key], h["overall"].keys())
    return {"access": overall, "situations": situations["overall"]["on"], "decision": d["decision"]["overall"]["on"],
            "style": d["style"]["overall"]["on"], "recovery": h["overall"], "questions_saved": result["off"]["extra_turns"] - result["on"]["extra_turns"],
            "transfer": {k: x[k]["overall"]["after"] for k in ("audience", "topic", "project")}}


def wire_parity(read, builds):
    import history_transport as ht
    out = {}
    for panel, n in (("history", 56), ("development", 24), ("trajectory", 120)):
        d = read(panel + "-transport")
        require(d["build"] in builds and d["sample"] == ht.PANELS[panel]
                and d["panel"] == panel and d["protocol"] == ht.protocol()
                and d["limit"] == 8 and d["strategy"] == ("sessions" if panel == "history" else "steps")
                and d["model_calls"] == 0 and valid_sha(d["trace"]) and d["n"] == n
                and set(d["with_sessions"]) == {"desktop", "cli"}
                and 0 <= d["matching_nonempty"] <= d["matching"] <= n
                and all(d["matching_nonempty"] <= c <= n - d["matching"] + d["matching_nonempty"]
                        for c in d["with_sessions"].values()), "Fixed lookup parity: " + panel)
        out[panel] = [d["matching"], d["matching_nonempty"]]
    return out


def semantic_probe(read, builds, reader, suffix=""):
    import evidence_clients as ev
    import trial_io
    d = read("evidence-clients" + suffix)
    results = d["results"]
    require(d["model"] == reader and d["temperature"] == 0 and d["redaction"] and not d["history"]
            and d["build"] in builds and d["protocol"] == trial_io.protocol(ev.__file__)
            and d["sources"] == ev.fingerprint() and valid_sha(d["raw"])
            and len(results) == d["provider"]["verified_turns"] == 26, "Invalid semantic probe")
    for row, (mode, key, client, _, target) in zip(results, ev.plan()):
        require((row["mode"], row["case"], row["client"]) == (mode, key, client)
                and not (row["marker"] and row["unknown"])
                and row["correct"] == (row["marker"] if target == ev.vc.MARKER else row["unknown"])
                and 0 <= row["tools_with_cue"] <= row["tool_results"]
                and 0 <= row["cues"] <= row["queries"] and row["calls"] > 0
                and (mode != "lexical" or row["queries"] == 0),
                "Semantic probe: wrong order, vector state or answer")
    return {mode: sum(r["marker"] for r in results if r["mode"] == mode and r["case"] in ("marking", "print"))
            for mode in ("lexical", "topic")}


def vector_cases(read, builds, reader):
    from assets import sha
    from trial_io import protocol
    import vector_transport as transport
    from variants_clients import APPS

    def source(name):
        return Path(__file__).with_name(name + ".py")

    seen = set()
    stages = [("-before", 10, 0, 0), ("-index", 12, 4, 8), ("", 14, 4, 0)]
    for suffix, passed, cues, unrelated in stages:
        run = read("vector-transport" + suffix)
        build = run["build_sha256"]
        require(valid_sha(build) and build not in seen and (build in builds) == (suffix == "")
                and run["model_calls"] == 0 and run["script"] == sha(source("vector_transport"))
                and run["fixture"] == sha(source("vector_clients"))
                and run["contacts"] == sha(source("variants_clients"))
                and run["frames"] == sha(source("contact_stream"))
                and transport.checks(run["rows"]) == run["totals"] == dict(
                    passed=passed, turns=14, delivered=cues, unrelated_contacts=unrelated,
                    exact_found=2, unexpected_calls=0), "Check vector transport " + suffix)
        seen.add(build)
    from named_transport import CASES
    for final in (False, True):
        n = read("named-transport" if final else "named-transport-before")
        require(n["model_calls"] == 0 and valid_sha(n["build_sha256"])
                and (n["build_sha256"] in builds) == final and n["protocol"] == protocol(source("vector_clients"))
                and n["contacts"] == sha(source("variants_clients"))
                and n["frames"] == sha(source("contact_stream"))
                and n["script"] == sha(source("named_transport"))
                and n["queries"] == (0 if final else 6)
                and n["candidates"] == (12 if final else 20)
                and n["rows"] == [dict(client=app, case=case, queries=int(not final),
                                       first_aliases=2 if final or case == "mail_pair" else 4)
                                  for app in APPS for case in CASES], "Named lookup transport")
    return vector_answers(read, builds, reader)


def vector_answers(read, builds, reader, suffix=""):
    from assets import sha
    from named_transport import CASES
    from trial_io import protocol
    from vector_clients import GRANTS, plan
    from variants_clients import APPS

    def source(name):
        return Path(__file__).with_name(name + ".py")

    d = read("vector-clients" + suffix)
    require(d["model"] == reader and d["protocol"] == protocol(source("vector_clients"))
            and d["contacts_sha256"] == sha(source("variants_clients"))
            and d["build_sha256"] in builds and valid_sha(d["run_sha256"])
            and d["temperature"] == 0 and d["redaction"] and not d["history"]
            and d["fixture"] == dict(active_generations=1, indexed=5, identical_contact_vectors=4, local_models=0)
            and d["overall"]["n"] == d["provider"]["verified_turns"] == 30
            and d["overall"]["exposed"] == 0, "Vector probe requires the same protected fixture")
    phases, contacts = d["phases"], d["lookups"]
    sequence = [(phase, app, key) for phase, *_ in GRANTS for app in APPS for key, *_ in plan(phase, app)]
    diagnostic = ("semantic", "unrelated")
    require([(r["phase"], r["client"], r["case"]) for r in phases] ==
            [item for item in sequence if item[2] in diagnostic]
            and [(r["client"], r["case"]) for r in contacts] ==
            [item[1:] for item in sequence if item[2] not in diagnostic], "Vector probe schedule")
    for r in phases:
        expected = (r["phase"] == "granted" or r["phase"] != "paused" and r["client"] == "desktop")
        cue = expected and r["case"] == "semantic"
        # The fixed transport above requires exactly one permitted request.
        # A live turn may issue extra tool lookups. Preserve their counts
        # and still require zero network queries for ungranted profiles.
        require(r["first_cue"] is cue and (r["queries"] > 0) == expected
                and 0 <= r["cue_queries"] <= r["queries"] and (r["cue_queries"] > 0) == cue
                and r["first_codes"] == r["first_aliases"] == 0, "Check vector permission or scope")
    for r in phases + contacts:
        require(type(r["correct"]) is bool and type(r["exact"]) is bool
                and (not r["exact"] or r["correct"]) and r["calls"] > 0
                and 0 <= r["first_codes"] <= 4 and r["queries"] >= 0, "Invalid vector outcome")
    for total, records in [(d["overall"], phases + contacts)] + [
            (d["contacts"][app], [r for r in contacts if r["client"] == app]) for app in APPS]:
        require(total["n"] == len(records) and total["exposed"] == 0 and
                all(total[k] == sum(r[k] for r in records)
                    for k in ("correct", "exact", "calls", "queries", "wrong_identity", "unresolved")),
                "Invalid vector totals")
    for app in APPS:
        records = [r for r in contacts if r["client"] == app]
        exact = [r for r in records if r["case"] not in ("mail_pair", "phone_pair", "mixed")]
        require(all(r["first_aliases"] == 2 and r["first_codes"] == 2 for r in records if r["case"] in CASES)
                and d["contacts"][app]["exact_queries"] == len(exact) == 7
                and d["contacts"][app]["vectors_on_exact"] == sum(r["queries"] for r in exact)
                and all(d["contacts"][app][k] == sum(r[k] for r in records)
                        for k in ("wrong_identity", "unresolved")), "Contact counters")
    return {"controls": sum(r["correct"] for r in phases),
            **{app: d["contacts"][app]["correct"] for app in APPS}}


def relation_trials(read, builds, reader):
    import relations_clients as test
    import trial_io
    total = {}
    for suffix in ("-before", "-cautious", ""):
        run = read("relations-clients" + suffix)
        summary = test.validate(run["results"])
        require(run["model"] == reader and run["temperature"] == 0 and run["redaction"] and not run["history"]
                and run["protocol"] == trial_io.protocol(test.__file__) and run["sources"] == test.sources()
                and run["build"] in builds[suffix] and valid_sha(run["raw"])
                and all(value == run[key] for key, value in summary.items())
                and summary["overall"]["n"] == run["provider"]["verified_turns"] == 40
                and summary["overall"]["delivered"] == 40
                and (summary["overall"]["marked"] > 0) == (suffix != "-before"), "Changed relation trial")
        total[suffix.lstrip("-") or "after"] = summary["overall"]
    return total


def attribute_trials(read, builds, reader):
    import attribute_clients as test
    import trial_io
    total = {}
    for suffix in ("-before", ""):
        run = read("attribute-clients" + suffix)
        summary = test.validate(run["results"])
        require(run["model"] == reader and run["temperature"] == 0 and run["redaction"] and not run["history"]
                and run["protocol"] == trial_io.protocol(test.__file__) and run["sources"] == test.inputs()
                and run["build"] in builds[suffix] and valid_sha(run["raw"])
                and all(value == run[key] for key, value in summary.items())
                and summary["overall"]["n"] == run["provider"]["verified_turns"] == 40
                and summary["overall"]["both"] == 40
                and (summary["overall"]["marked"] > 0) == (suffix == ""), "Changed two-value trial")
        total[suffix.lstrip("-") or "after"] = summary["overall"]
    return total


def applications(read, reader):
    results = {}
    builds = set()
    for mode, name in [("lexical", "clients"), ("redacted", "clients-redacted")]:
        run = read(name)
        builds.add(run["build_sha256"])
        results[mode] = paired(run, read(name + "-control"), mode, reader)
    require(len(builds) == 1, "Client builds differ between modes")
    contacts = read("contacts")
    require(contacts["model"] == reader and contacts["search_mode"] == "lexical" and contacts["redaction"],
            "The contact test must use chat redaction and lexical search")
    require(contacts["build_sha256"] in builds and set(contacts["clients"]) == {"cli","desktop"},
            "Contact probe must use both clients and the same application build")
    for client, row in contacts["clients"].items():
        require(row["n"] == 5 and row["raw_exposed"] == 0 and 0 <= row["correct"] <= row["n"], f"Check contact protection, {client}")
    results["contacts"] = {k:r["correct"] for k,r in contacts["clients"].items()}
    feedback = read("feedback-clients")
    from trial_io import protocol
    from assets import sha
    for fixed in (False, True):
        result = read("contact-stream" if fixed else "contact-stream-before")
        require(result["model_calls"] == 0 and result["responses"] == 8
                and result["script"] == sha(Path(__file__).with_name("contact_stream.py"))
                and result["fixture"] == sha(Path(__file__).with_name("variants_clients.py"))
                and (result["build_sha256"] in builds) == fixed
                and result["checks"] == {app: {case: dict(display=ok, stored=ok) for case, ok in
                    [("bracketed", True), ("bare", fixed), ("invalid_suffix", True), ("unissued", True)]}
                    for app in ("desktop", "cli")}, "Unexpected streamed alias restoration")
    variants = read("variants-clients")
    require(variants["model"] == reader and variants["redaction"] and not variants["history"]
            and variants["temperature"] == 0 and variants["search_mode"] == "lexical"
            and variants["build_sha256"] in builds and valid_sha(variants["run_sha256"])
            and variants["protocol"] == protocol(Path(__file__).with_name("variants_clients.py"))
            and variants["provider"]["verified_turns"] == variants["overall"]["n"] == 20
            and variants["overall"]["raw_exposed"] == 0, "Invalid multi-contact run")
    names = {"domain", "local", "domestic", "country", "missing", "expired", "ordered",
             "mail_pair", "phone_pair", "mixed"}
    for label, keys, n in [("by_case", names, 2), ("by_reader", {"desktop", "cli"}, 10)]:
        part = variants[label]
        require(set(part) == keys and all(0 <= row["exact"] <= row["correct"] <= row["n"] == n
                and 0 <= row["unresolved"] <= n and 0 <= row["wrong_identity"] <= n for row in part.values()),
                "Missing contact group")
        for metric, total in variants["overall"].items():
            require(sum(row[metric] for row in part.values()) == total, "Different contact totals")
    rows = variants["diagnostics"]
    require(len(rows) == 20 and {(r["client"], r["case"]) for r in rows} ==
            {(app, name) for app in ("desktop", "cli") for name in names}
            and sum(r["correct"] for r in rows) == variants["overall"]["correct"],
            "Incomplete contact diagnostics")
    for app, totals in variants["by_reader"].items():
        subset = [r for r in rows if r["client"] == app]
        require(sum(r["correct"] for r in subset) == totals["correct"] and
                all(type(r["calls"]) is int and r["calls"] > 0 for r in subset),
                "Check per-client contact outcomes")
    for key, totals in variants["by_case"].items():
        require(sum(r["correct"] for r in rows if r["case"] == key) == totals["correct"],
                "Check per-case contact outcomes")
    partial = read("variants-before")
    completed = partial["completed"]
    require(partial["partial"] is True and partial["model"] == reader and partial["protocol"] == variants["protocol"]
            and partial["build_sha256"] not in builds and valid_sha(partial["build_sha256"])
            and valid_sha(partial["run_sha256"]) and partial["planned"] == 20
            and partial["expired"]["cli"] == {"stopReason": "blocked", "completed": False}
            and partial["expired"]["desktop"]["n"] == 1 and partial["expired"]["desktop"]["correct"] == 0
            and set(completed) == {"desktop", "cli"} and completed["desktop"]["n"] == 10
            and sum(r["n"] for r in completed.values()) == partial["provider"]["verified_turns"] == 15
            and 15 + 1 + partial["not_run"] == partial["planned"]
            and all(r["raw_exposed"] == 0 and 0 <= r["exact"] <= r["correct"] <= r["n"]
                    for r in completed.values()), "Incomplete contact diagnostic mixed with final score")
    results["variants"] = {app: r["correct"] for app, r in variants["by_reader"].items()}
    results["vector"] = vector_cases(read, builds, reader)
    results["semantic_diagnostic"] = semantic_probe(read, builds, reader)
    prior = {read("trajectory-checkpoint")["build"]}
    require(prior.isdisjoint(builds), "Expected distinct vector evidence builds")
    results["vector_before"] = vector_answers(read, prior, reader, "-before")
    results["semantic_before"] = semantic_probe(read, prior, reader, "-before")
    cautious = {read("vector-clients-cautious")["build_sha256"]}
    require(cautious.isdisjoint(prior | builds) and all(valid_sha(h) for h in cautious),
            "Expected a separate experimental build")
    results["vector_cautious"] = vector_answers(read, cautious, reader, "-cautious")
    results["semantic_cautious"] = semantic_probe(read, cautious, reader, "-cautious")
    comparison = {"-before": prior, "-cautious": cautious, "": builds}
    results["relations"] = relation_trials(read, comparison, reader)
    results["attributes"] = attribute_trials(read, comparison, reader)
    results["fixed_queries"] = wire_parity(read, builds)
    require(feedback["model"] == reader and feedback["redaction"] and feedback["history"]
            and feedback["search_mode"] == "lexical" and feedback["temperature"] == 0
            and feedback["build_sha256"] in builds and feedback["provider"]["verified_turns"] == 44
            and feedback["protocol"] == protocol(Path(__file__).with_name("feedback_clients.py"))
            and valid_sha(feedback["run_sha256"]) and 0 <= feedback["visible_writes"] <= feedback["writes"] == 20
            and feedback["overall"]["n"] == 24 and feedback["positive"]["n"] == 20,
            "Unexpected cross-chat feedback protocol")
    for name, groups, n in (("by_case", {"empty", "before", "after", "exception", "both", "bilingual"}, 4),
                            ("by_direction", {"DD", "DC", "CC", "CD"}, 6),
                            ("by_reader", {"desktop", "cli"}, 12)):
        block = feedback[name]
        require(set(block) == groups and all(r["n"] == n and 0 <= r["exact"] <= r["correct"] <= n
                 and 0 <= r["feedback"] <= r["search"] <= n and 0 <= r["in_first"] <= n and 0 <= r["in_any"] <= n
                 for r in block.values()), f"Invalid feedback group {name}")
        for k, total in feedback["overall"].items():
            require(sum(r[k] for r in block.values()) == total ==
                    feedback["positive"][k] + feedback["by_case"]["empty"][k], "Feedback totals differ")
    results["feedback"] = {a:r["correct"] for a, r in feedback["by_direction"].items()}
    partial = read("revisions-partial")
    partial_arms = partial["by_direction"]
    require(partial["missing"] == "DD history read" and set(partial_arms) == {"DD", "CC", "DC", "CD"}
            and partial["provider"]["verified_turns"] == 52 and valid_sha(partial["sha256"])
            and all(r["complete_reads"] == len(r["completed"]) == (5 if arm == "DD" else 6)
                    for arm, r in partial_arms.items()), "Incomplete trial incorrectly described")
    edits = read("revisions")
    require(edits["model"] == reader and edits["redaction"] and edits["temperature"] == 0
            and edits["search_mode"] == "lexical" and edits["build_sha256"] in builds
            and edits["provider"]["verified_turns"] == 56 and valid_sha(edits["run_sha256"]),
            "Workflow revision protocol")
    for label, keys, n in [("by_direction", {"DD", "DC", "CC", "CD"}, 6),
                           ("by_case", {"new", "insert", "replace", "remove", "forget", "history"}, 4),
                           ("by_reader", {"cli", "desktop"}, 12)]:
        groups = edits[label]
        require(set(groups) == keys and all(r["n"] == n for r in groups.values())
                and sum(r["writes"] for r in groups.values()) == 32, f"Missing workflow steps {label}")
        for metric in ("correct", "exact", "in_first", "in_any", "verified_revisions", "stale_in_reply", "visible_receipts"):
            require(sum(r[metric] for r in groups.values()) ==
                    sum(r[metric] for r in edits["by_direction"].values())
                    and all(0 <= r[metric] <= (r["writes"] if metric == "visible_receipts" else n)
                            for r in groups.values()), f"Workflow {label} {metric}")
    results["revisions"] = {key: value["correct"] for key, value in edits["by_reader"].items()}
    stress = read("retention")
    last = stress["checkpoints"][-1]
    require(stress["reopened"] and stress["replays"] >= 1 and
            last["confirmed"] == last["editor_revision"] == last["turn"] == stress["turns"] == 4096,
            "Repeated evidence count or latest revision differs after restart")
    require(last["pinned"] and last["entries"] == last["embedding_documents"] == last["fts"] == 257
            and last["retired"] <= 1024 and last["max_receipts_per_entry"] <= 16, "Retention or index mismatch")
    roles = read("roles")
    require(roles["model"] == reader and roles["build_sha256"] in builds and roles["redaction"]
            and roles["search_mode"] == "lexical" and roles["provider"]["verified_turns"] == 20
            and roles["writes"] == 6 and 0 <= roles["visible_receipts"] <= 6 and 0 <= roles["write_checks"] <= 6
            and roles["write_checks"] <= roles["all_db_checks"] <= 20, "Unexpected scope trial")
    for name, n in (("desktop", 3), ("review", 3), ("draft", 8)):
        row = roles["by_context"][name]
        require(row["n"] == n and 0 <= row["exact"] <= row["correct"] <= n
                and all(0 <= row[k] <= n for k in ("conflict", "exposed", "foreign_or_stale")),
                f"Invalid scope check for {name}")
    results["scoped_defaults"] = sum(r["correct"] for r in roles["by_context"].values())
    require(results["scoped_defaults"] + len(roles["wrong"]) == 14, "Role trial totals")
    upgrade = read("upgrade")
    before, now = upgrade["previous_sha256"], upgrade["current_sha256"]
    require(before != now and valid_sha(before) and valid_sha(now) and upgrade["projects"] == 2
            and upgrade["active_before"] == upgrade["project_rows_retained"] == 10
            and upgrade["active_after"] == upgrade["replayed"] == 6
            and upgrade["evidence_at_upgrade"] == upgrade["evidence_after_replay"] == [3, 3]
            and upgrade["evidence_after_new_confirmation"] == [4, 3]
            and upgrade["personal_unchanged"] == 3 and upgrade["history_granted"] is False
            and upgrade["settings_persisted"] and upgrade["idempotent_reopen"] and upgrade["sqlite_ok"],
            "Upgrade replay or personal settings drift")
    results["upgraded_active"] = upgrade["active_after"]
    results["reopened_records"] = last["entries"]
    results["learning"] = learning(read, builds, reader)
    results["history"] = history_clients(read("history-clients"), builds, reader)
    results["preference_clients"] = preference_clients(read("preference-clients"), builds, reader)
    before, first, guided = (read("trajectory-pilot" + tag) for tag in ("-before", "-first", ""))
    results["trajectory_before"] = trajectory_clients(before, builds, reader, read("go-v2"), pilot=True)
    results["trajectory_first"] = trajectory_clients(first, builds, reader, read("go-v2"), pilot=True)
    results["trajectory_pilot"] = trajectory_clients(guided, builds, reader, read("go-v2"), pilot=True)
    results["trajectory_change_first"] = pilot_change(before, first, read("trajectory-change-first"))
    results["trajectory_change"] = pilot_change(before, guided, read("trajectory-change"))
    results["trajectory_refine"] = pilot_change(first, guided, read("trajectory-refine"))
    main = read("trajectory-clients")
    interim = read("trajectory-interim")
    results["trajectory_interim"] = trajectory_clients(interim, builds, reader, read("go-v2"), pilot=True)
    results["trajectory_interim_change"] = pilot_change(guided, interim, read("trajectory-interim-change"))
    checkpoint = read("trajectory-checkpoint")
    results["trajectory_checkpoint"] = trajectory_clients(checkpoint, builds, reader, read("go-v2"), pilot=True)
    results["trajectory_checkpoint_change"] = pilot_change(guided, checkpoint, read("trajectory-checkpoint-change"))
    confirmation = read("trajectory-confirm")
    results["trajectory_confirmation"] = trajectory_clients(confirmation, builds, reader, read("go-v2"), pilot=True)
    results["trajectory_final_change"] = pilot_change(guided, confirmation, read("trajectory-confirm-change"))
    require(confirmation["build"] == main["build"] and confirmation["protocol"] == main["protocol"]
            and confirmation["sample"] != main["sample"], "Application or test cohort changed after pilot")
    results["trajectory_clients"] = trajectory_clients(main, builds, reader, read("go-v2"))
    return results


def check_directory(report, build, reader, replay):
    n = min(12, replay["overall"]["n"])
    require(report["build"] == build and report["model"] == reader and report["max_tokens"] == 384
            and report["temperature"] == 0 and report["format"] == "technical-vocabulary-v1"
            and report["n"] == n and report["eligible"] == replay["overall"]["n"]
            and report["revision"] == replay["revision"] and report["usage"]["verified_turns"] == n * 4
            and all(valid_sha(report[k]) for k in ("fixture", "panel_sha256", "protocol", "log_sha256"))
            and report["previous"] == 48 and report["days"] == 14 and report["calls"] >= 4*n
            and 0 <= report["label_available"] <= n and 0 <= report["same_hints"] <= n
            and 0 <= report["same_answer"] <= n, "Invalid application file-choice panel")
    require(set(report["by_client"]) == {"desktop", "cli"}, "Missing directory client")
    for data in report["by_client"].values():
        for key in ("control", "history"):
            arm = data[key]
            require(arm["n"] == n and 0 <= arm["correct"] <= min(arm["listed"], report["label_available"])
                    and 0 <= arm["first_hint"] <= arm["hint_hit"] <= arm["hinted"] <= arm["listed"] <= n
                    and 0 <= arm["followed_hint"] <= arm["hinted"] and arm["correct"] + arm["invalid"] <= n
                    and (key == "history" or not arm["hinted"]), "Invalid listing result")
        delta = data["paired"]
        require(delta["wins"] + delta["losses"] + delta["ties"] == n and
                data["history"]["correct"] - data["control"]["correct"] == delta["wins"] - delta["losses"],
                "Directory effect differs from direct counts")
    return {k: [r["control"]["correct"], r["history"]["correct"]] for k, r in report["by_client"].items()}


def projects(read, reader):
    results = {}
    for name, length in [("project", 481), ("project-site", 72), ("project-admin", 62)]:
        replay, chosen = read(name), read(name + "-reader")
        start = 2 * length // 3
        require(replay["length"] == length and replay["span"] == [start, length] and
                replay["split"] == chosen["split"] == "test", f"{name} needs a chronological holdout")
        require(replay["revision"] == chosen["revision"] and valid_sha(replay["case_ids_sha256"])
                and replay["case_ids_sha256"] == chosen["case_ids_sha256"], f"Different cases for {name}")
        n = chosen["n"]
        require(0 < n == replay["overall"]["n"] == replay["file_listing"]["n"]
                and n + sum(replay["excluded"].values()) == length - start, f"Selection mismatch in {name}")
        require(chosen["orders"] == 2 and chosen["model"] == reader
                and chosen["redaction"] == "technical-vocabulary-v1"
                and set(chosen["arms"]) == {"blind", "recent", "memory", "policy"},
                f"{name} reader differs")
        for arm, stats in chosen["arms"].items():
            require(0 <= stats["hit1"] <= 2 * chosen["pool_contains_target"] <= 2 * n
                    and stats["n"] == 2 * n and sum(stats["by_order"]) == stats["hit1"]
                    and stats["invalid"] <= stats["n"] - stats["hit1"], f"{name} {arm} counts")
        results[name] = {"n": n, "correct_first": {k: v["hit1"] for k, v in chosen["arms"].items()}}
        results[name]["directory"] = check_directory(read(name + "-directory"), read("clients")["build_sha256"],
                                                      reader, replay)
        for arm in ("policy", "memory"):
            for control in ("blind", "recent"):
                diffs = chosen[f"paired_first_{arm}_vs"][control]
                hits = results[name]["correct_first"]
                require(diffs["wins"] - diffs["losses"] == hits[arm] - hits[control],
                        f"Inconsistent effect for {name}, {arm} vs {control}")
    handoff = read("handover")
    require(handoff["model"] == reader and len(handoff["revisions"]) == 2
            and handoff["build_sha256"] == read("clients")["build_sha256"],
            "Unexpected handover model, build or inputs")
    arms = handoff["arms"]
    require(set(arms) == {"DD", "DC", "CD", "CC", "empty_DD", "empty_CC"} and
            all(row["n"] == 2 for row in arms.values()), "Incomplete real-client handovers")
    results["handover"] = {k: row["correct"] for k, row in arms.items()}
    plans = read("project-workflow")
    require(plans["base"] == read("project")["revision"] and plans["build_sha256"] == handoff["build_sha256"]
            and plans["fixture_sha256"] == read("recovery-clients")["fixture_sha256"]
            and plans["provider"]["verified_turns"] == 32 and plans["temperature"] == 0 and plans["model"] == reader
            and plans["max_tokens"] == 384 and valid_sha(plans["script_sha256"]) and valid_sha(plans["run_sha256"]),
            "Mismatched historical workflow experiment")
    require(set(plans["by_client"]) == {"cli","desktop"} and
            set(plans["local"]) == set(plans["by_case"]) == {"delivery","scope","labels","lookup"},
            "Missing application or regression suite")
    for item in plans["local"].values():
        require(valid_sha(item["suite"]) and item["old"]["modules"] != item["fixed"]["modules"]
                and all(valid_sha(h) for name in ("old","fixed") for h in item[name]["modules"])
                and item["old"]["counts"] == {"tests":1, "pass":0, "fail":1, "skipped":0}
                and item["fixed"]["counts"] == {"tests":1, "pass":1, "fail":0, "skipped":0},
                "Local regression check did not reproduce")
    total = plans["overall"]
    for row in (total, *plans["by_case"].values(), *plans["by_client"].values()):
        require(row["n"] == row["wins"] + row["losses"] + row["ties"] and row["before"]["hint"] == 0
                and row["after"]["correct"] - row["before"]["correct"] == row["wins"] - row["losses"]
                and all(0 <= row[mode]["correct"] <= min(row[mode]["command"], row[mode]["timing"])
                        <= row[mode]["parse_ok"] <= row["n"] for mode in ("before", "after")),
                "Bad project workflow totals")
    for name, n in (("by_case", 4), ("by_client", 8)):
        require(all(row["n"] == n for row in plans[name].values()) and total["n"] == 16 and
                all(sum(row[phase][key] for row in plans[name].values()) == total[phase][key]
                    for phase in ("before","after") for key in total[phase]), "Project workflow totals differ")
    results["verification_plans"] = total
    return results


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path, nargs="?", default=ROOT)
    checks = {part.__name__: part for part in (public, applications, projects)}
    parser.add_argument("--section", choices=checks)
    args = parser.parse_args()
    def read(key):
        return json.loads((args.root / (key + ".json")).read_text())
    from opencode_go import MODEL
    summary = {name: fn(read, read("prefeval-choices")["reader"] if name == "public" else MODEL) for name, fn in checks.items() if not args.section or name == args.section}
    print(json.dumps(summary, indent=2))
