"""Verify the public fixtures for the offline probes. Nothing downloads without --download."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import tempfile
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[2] / ".tmp/memory-lab"
BLINK = "https://huggingface.co/minishlab/blink-multilingual-64M/resolve/6107aafa513a61d25f7604a2f392f1c0caeca0c9"
MINILM = "https://huggingface.co/cross-encoder/ms-marco-MiniLM-L6-v2/resolve/233902d25c440f23af6f7d6e94d2946bac0bee0a"

# On-device assets only. Prefixes are local filenames, never used as model URLs.
MODELS = {
    "tokenizer.json": (BLINK + "/tokenizer.json", 11647800, "ef35c27d219591f17dede1e0c14f4c5b9ccf5240faad4b1bb24bcbf51470b97d"),
    "model.safetensors": (BLINK + "/model.safetensors", 256000088, "e5709f744dde2ccdff6799e608308765cb55f7ca9287f33f38bfe2d4a965b3d0"),
    "ranker-vocab.txt": (MINILM + "/vocab.txt", 231508, "07eced375cec144d27c900241f3e339478dec958f92fddbc551f295c992038a3"),
    "ranker-model.safetensors": (MINILM + "/model.safetensors", 90870598, "821d1aa69520101d6e0737f78a042ae25b19e5cb9160701909d10434f4aeb0ae"),
}
RETRIEVAL = {
    "longmemeval_s_cleaned.json": (
        "https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_s_cleaned.json?download=true",
        277383467, "d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442",
    ),
    "locomo10.json": (
        "https://raw.githubusercontent.com/snap-research/locomo/main/data/locomo10.json",
        2805274, "79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4",
    ),
}


def sha(path):
    # The offline report checker also runs with macOS Python 3.9. Keep
    # hashing bounded for the large public trajectories it verifies.
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        while block := stream.read(256 * 1024):
            digest.update(block)
    return digest.hexdigest()


def verified(path, url, size, digest, download=False):
    if not path.exists() and download:
        if not url.startswith("https://"):
            raise ValueError(f"HTTPS required for {path}")
        print(f"Downloading {path.name} ({size:,} bytes)", flush=True)
        path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
            tmp = Path(f.name)
            try:
                with urlopen(url, timeout=180) as stream:
                    if not stream.url.startswith("https://"):
                        raise ValueError("Non-HTTPS redirect")
                    while buf := stream.read(1 << 20):
                        f.write(buf)
                        if f.tell() > size:
                            raise ValueError(f"Oversized file {path}")
                f.close()
                if tmp.stat().st_size != size or sha(tmp) != digest:
                    raise ValueError(f"Digest mismatch for {path}")
                os.replace(tmp, path)
            finally:
                tmp.unlink(missing_ok=True)
    elif not path.is_file():
        raise FileNotFoundError(f"{path}: prepare with --download first")
    elif path.stat().st_size != size or sha(path) != digest:
        raise ValueError(f"Unexpected content in {path}")
    return path


def history_items(path):
    """Verified LongMemEval-S release, one indented object at a time."""
    verified(path, *RETRIEVAL["longmemeval_s_cleaned.json"])
    with path.open(encoding="utf8") as f:
        next(f)
        block = []
        for line in f:
            block.append(line)
            if line.startswith("    }"):
                yield json.loads("".join(block).strip().removesuffix(","))
                block.clear()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("targets", nargs="+", choices=["device", "retrieval", "v2", "reader"])
    parser.add_argument("--download", action="store_true")
    args = parser.parse_args()
    for target in args.targets:
        if target == "retrieval":
            directory, files = ROOT.parent, RETRIEVAL
        elif target == "device":
            directory, files = ROOT / "models/combined", MODELS
        else:
            from v2 import FILES
            directory = ROOT
            files = {k: v for k, v in FILES.items() if k.startswith("models/reader/") == (target == "reader")}
        for name, meta in files.items():
            verified(directory / name, *meta, download=args.download)
        print(target, len(files), "artifacts verified")


if __name__ == "__main__":
    main()
