"""Inputs shared by the offline LongMemEval-V2 text diagnostic. See benchmarks/results/local-memory.md."""

import json
from assets import ROOT, verified

DATA = "https://huggingface.co/datasets/xiaowu0162/longmemeval-v2/resolve/f152293e235517d504809563c833d7190b8c713b"
CODE = "https://raw.githubusercontent.com/xiaowu0162/LongMemEval-V2/2cc8c540bdb87fe6761629b585e727e1c4704520/evaluation"
MODEL = "https://huggingface.co/mlx-community/Qwen3.5-9B-4bit/resolve/8b2b98c00a6b4d291155e4890773ca8f769aee53"
FILES = {
    "models/reader/chat_template.jinja": (MODEL + "/chat_template.jinja", 7756, "a4aee8afcf2e0711942cf848899be66016f8d14a889ff9ede07bca099c28f715"),
    "models/reader/config.json": (MODEL + "/config.json", 3331, "a96942cb6a8a1d3f1d17514d81a1925d04362a6a3233b389d13012211baaa9f8"),
    "models/reader/model-00001-of-00002.safetensors": (MODEL + "/model-00001-of-00002.safetensors", 5349771222, "a68b87558c6ef43f74c2bd63ce7e9092ceddc3101f3def0030774bae5f42aadd"),
    "models/reader/model-00002-of-00002.safetensors": (MODEL + "/model-00002-of-00002.safetensors", 600449850, "b0a770bf8469c7f3f18756a0e0283f1c1174344a83e059a4e483f6af4907352d"),
    "models/reader/model.safetensors.index.json": (MODEL + "/model.safetensors.index.json", 123592, "dd023913fb87cfdae27fb11dcf695117c925833796ccac3c64117d6652d8ff1e"),
    "models/reader/tokenizer.json": (MODEL + "/tokenizer.json", 19989343, "87a7830d63fcf43bf241c3c5242e96e62dd3fdc29224ca26fed8ea333db72de4"),
    "models/reader/tokenizer_config.json": (MODEL + "/tokenizer_config.json", 1139, "e98f1901ac6f0adff67b1d540bfa0c36ac1a0cf59eb72ed78146ef89aafa1182"),
    "models/reader/vocab.json": (MODEL + "/vocab.json", 6722759, "ce99b4cb2983d118806ce0a8b777a35b093e2000a503ebde25853284c9dfa003"),
    "v2-questions.jsonl": (DATA + "/questions.jsonl", 286186, "0a3ae5ebea938c24d7800e1e0b0828e08ae1646f939a53853b2b8cdc08e292b7"),
    "v2-trajectories.jsonl": (DATA + "/trajectories.jsonl", 1195604539, "363cec9a8e87aa8d9101ce4e600aadbf7031d674056ebe4f969e8424abc5f3c6"),
    "v2-lme_v2_small.json": (DATA + "/haystacks/lme_v2_small.json", 822632, "9b5301defb23a088a5f06e45ff8d5f35e569d78305a66d492046a9fff9b46593"),
    "v2-official/harness.py": (CODE + "/harness.py", 63116, "93fe5855a74ad46d7e8b489cebac24de38a9b30ba7ec1de2dd8708bd4aeebdb6"),
    "v2-official/qa_eval_metrics.py": (CODE + "/qa_eval_metrics.py", 20800, "f8ba659e237c4282a07a92538090ea500ce8483820b390b1d19af187c01417ac"),
}
METRICS = {"norm_phrase_set_match", "norm_phrase_set_match_ordered", "mc_choice_match", "mc_choice_set_match"}


def checked(name):
    return verified(ROOT / name, *FILES[name])


def rows(path):
    with path.open(encoding="utf-8") as stream:
        for line in stream:
            yield json.loads(line)


def questions():
    items = [
        row for row in rows(checked("v2-questions.jsonl"))
        if not row.get("image") and row["eval_function"].split("|")[0] in METRICS
    ]
    if len(items) != 294 or len({q["id"] for q in items}) != 294:
        raise ValueError("Unexpected diagnostic split")
    return items
