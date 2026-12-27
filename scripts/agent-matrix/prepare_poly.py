"""Set up the multilingual cohort's public artifacts, outside the grading sandbox."""
import argparse
import json
from pathlib import Path
import re
import subprocess

import maintenance as mt
import poly_issues
import poly_sandbox
from prepare_blind import download


def go(d, row, online):
    task = row["instance_id"]
    base = d / "modules" / task
    base.mkdir(parents=True, exist_ok=True)
    cache = d / "golang"
    cache.mkdir(exist_ok=True)
    for name, raw in mt.members(d, row):
        if name in {"go.mod", "go.sum"}:
            path = base / name
            if not path.exists():
                with path.open("xb") as f:
                    f.write(raw)
            mt.require(path.read_bytes() == raw, "Wrong Go metadata")
    config = (base / "go.mod").read_text()
    mt.require(config.startswith("module github.com/gin-gonic/gin") and "replace " not in config,
               "Only the pinned public modules are supported")
    if online:
        env = dict(HOME=str(cache), GOMODCACHE=str(d / "deps"), GOCACHE=str(cache / "build"),
                   GOENV="off", GOTOOLCHAIN="local", GOWORK="off", CGO_ENABLED="0",
                   GOPROXY="https://proxy.golang.org", GOSUMDB="sum.golang.org", PATH="/usr/bin:/bin")
        subprocess.run([poly_sandbox.GO.resolve(), "mod", "download"], cwd=base, env=env,
                       timeout=300, check=True)
    poly_sandbox.verify_modules(d, row)


def main(d, online):
    d.mkdir(parents=True, exist_ok=True)
    pin = json.loads(poly_issues.PIN.read_bytes())
    jars = json.loads(poly_issues.PIN.with_name("gradle.lock.json").read_bytes())
    jar, = [j for j in jars if j["path"].endswith("/" + poly_sandbox.JUNIT.name)]
    if online:
        download(poly_sandbox.JUNIT, "https://repo.maven.apache.org/maven2/" + jar["path"], jar["sha256"])
    mt.require(pin["runtime"] == poly_sandbox.runtime(), "Install the recorded toolchains first")
    if online:
        for i in (0, 100, 200):
            url = ("https://datasets-server.huggingface.co/rows?dataset=SWE-bench%2FSWE-bench_Multilingual"
                   f"&config=default&split=test&offset={i}&length=100")
            download(d / "rows" / f"poly-{i}.json", url)
        for name, case in pin["cases"].items():
            mt.require(case["repo"] in poly_sandbox.PROJECT and re.fullmatch(r"[\w-]+__\w+-\d+", name),
                       "Unknown issue")
            download(d / "tgz" / (name + ".tar.gz"), "https://codeload.github.com/" +
                     case["repo"] + "/tar.gz/" + case["base"], case["archive"])
    poly_issues.main("prepare", d)
    mt.CASES = pin["cases"]
    for key in mt.CASES:
        row = mt.check_data(d, key)
        if row["repo"] == "gin-gonic/gin":
            go(d, row, online)
    print("Verified", len(mt.CASES), "pinned tasks, runtimes, JUnit and Go dependencies")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--download", action="store_true")
    options = parser.parse_args()
    main(options.directory.resolve(), options.download)
