# 六个 Django 维护任务

[评测首页](../README.md) · [评测方法](../METHODOLOGY.md) · [原始记录](../../docs/evals/)

固定 WorldBase C46、OpenCode Go 的 `deepseek-v4.1-flash` 与[九款客户端的运行顺序](../../docs/evals/agent-django-2026-12-26/manifest.json)。每款客户端独立处理每个问题一次，按相同条件允许一次修订。每次最多 24 个请求和 720 秒，单个请求最多输出 32,768 token，不限制累计 token。缓存与用量只用于分析成本。

## 选题与验收

从 [SWE-bench Verified](https://huggingface.co/datasets/SWE-bench/SWE-bench_Verified) 的 test 分区第 1 页取前 100 条，按仓库 `django/django`、版本 3.0 或 3.1、难度标签 `1-4 hours` 筛选。六道全部保留。标签是原数据的难度分类，和实际测得的客户端耗时分开。每个链接指向起始提交。它们与[原仓库组的五个问题](../results/agent-maintenance.md)没有重复。版本、客户端和评分规程在运行前固定。这些公开问题可能已被模型见过，结果只适用于本项目的本地改编。

| 问题 | 验收重点 | 可复现缺陷 | 保留原行为 | 参考修复通过 |
|---|---|---:|---:|---:|
| [10554](https://github.com/django/django/commit/14d026cccb144c6877294ba4cd4e03ebf0842498) | 联合查询、派生列与排序 | 1 | 24 | 25/25 |
| [11138](https://github.com/django/django/commit/c84b91b7603e488f7171fdff8f08368ef3d6b856) | 数据库单独指定时区时的日期转换 | 1 | 73 | 74/74 |
| [11400](https://github.com/django/django/commit/1f8382d34d54061eddc41df6994e20ee38c60907) | 管理后台关联筛选器的默认排序 | 6 | 58 | 64/64 |
| [11885](https://github.com/django/django/commit/04ac9b45a34440fa447feb6ae934687aacbfc5f4) | 合并级联删除的多条查询 | 1 | 43 | 44/44 |
| [12325](https://github.com/django/django/commit/29c126bb349526b5f1cd78facbe9f25906f18563) | 继承和多个一对一关系中的主键 | 2 | 201 | 203/203 |
| [12708](https://github.com/django/django/commit/447980e72ac01da1594dd3373a03ba40b7ee6f80) | 删除联合索引时保留同字段唯一约束 | 1 | 101 | 102/102 |
| 合计 | 6 个问题 | 12 | 500 | 512/512 |

用 macOS arm64 的系统 CPython 3.9.6 与 SQLite 做前置验证。每个版本在未修复时分别通过其回归检查，并逐项复现缺陷。10554 的第二个上游待修用例在本机原版已通过，转入回归检查，仍然计分。17 个按文档字符串记录的名称映射到原测试方法，每个映射都由唯一匹配确定。[清单](../../scripts/agent-matrix/django.lock.json)固定了这组映射、测试名称摘要、源代码归档及数据摘要。测试均需实际运行并通过，跳过项不能得分。

[执行器](../../scripts/agent-matrix/django_suite.py)在独立的断网测试进程中兼容旧版 Django 的启动参数和无 Git 元数据的源码包。先向干净的源码副本应用原测试补丁，再覆盖本次提交的源文件。客户端仅看到问题、该版源码和原有测试，允许检索和修改已有 `django/` 下最多八个 Python 源文件，每个最多 256 KiB。新增文件、修改测试、链接或删除原有文件均会失分。客户端不能执行代码。验收环境只覆盖 SQLite，11138 即使通过也无法证明其余数据库分支正确。未评审补丁的代码风格、复杂度与未覆盖行为。

提交时既检查文件又检查请求、时间和客户端状态。若第一次验证未通过、没有改动或文件通过但超过请求次数，且计量完整、状态属于允许修订的种类，第二次提交保留原工作区，只给出失败类别。无测试名称、日志或答案。两次都计入用量。失败、超时和计量不全都保留在原分母中。后者对应的客户端整组总量留空。客户端和协议转换详见[统一设置](../archive/agent-matrix.md#预算工具和隔离边界)。

## 独立核对

已发布的表格和每题明细可用 Node.js 22.18 或更新版本从记录离线复算。

```sh
node scripts/agent-matrix/django.mjs
```

要重跑，先按[原仓库组说明](../results/agent-maintenance.md#复算和重跑)准备九款客户端、同一构建、`verified-rows-0.json` 和固定版本的 `maintenance/packages`。在仓库根目录运行以下命令，下载公开源码并验证参考修复。

```sh
python3 - <<'PY'
import json, pathlib, subprocess
cases = json.loads(pathlib.Path("scripts/agent-matrix/django.lock.json").read_text())["cases"]
for name, row in cases.items():
    dst = pathlib.Path(".tmp/agent-matrix/maintenance") / (name + ".tgz")
    url = "https://codeload.github.com/" + row["repo"] + "/tar.gz/" + row["base"]
    subprocess.run(["curl", "-fsSL", url, "-o", str(dst)], check=True)
PY
/usr/bin/python3 -B scripts/agent-matrix/django_suite.py prepare .tmp/agent-matrix
/usr/bin/python3 -B scripts/agent-matrix/django_suite.py verify .tmp/agent-matrix
node --test scripts/agent-matrix/django.test.mjs
```

确认 `WORLDBASE_BENCH_BIN` 指向待测 CLI。以下命令会消耗本机 OpenCode Go 额度。中断后使用原文件名和 `--resume`，仅继续尚未保存的组合。不要把本机可选的失败源码副本作为评分记录公开。

```sh
node scripts/agent-matrix/run-django.mjs --live --opencode-auth --out .tmp/agent-matrix/django-new.jsonl
```
