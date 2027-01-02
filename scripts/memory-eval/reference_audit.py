"""Bilingual regression cases for the project reference-note prompt.

The input and expected results stay separate. Each note also gets a copy in
another project. Only the project under test may appear in any response.
These are engineering checks, not new benchmark questions.
"""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import subprocess

PROJECT = "domain:main"
OTHER = "domain:fork"
# Key, title, content, explicit aliases.
NOTES = [
    ("a", "Branch_protection", "Require one reviewer before merging into a release branch.", ["Merge rules", "分支保护"]),
    ("b", "Deployments", "Shift 5% of traffic on day one. Track the error budget for a full day.", ["发布流程", "Rollout"]),
    ("c", "Web_frontend", "Use strict typing with SvelteKit for the dashboard.", ["SvelteKit", "管理台"]),
    ("d", "Localization", "运行 ARB 格式校验，允许台湾繁体。", ["多语言", "i18n"]),
    ("e", "Data_service", "Atlas is our query gateway, never use it from the web client.", ["Atlas"]),
    ("f", "Notes", "On call rotations start at noon on Friday. The next person takes over after a week.", []),
    ("g", "ETL", "Offline warehouse import uses Airbyte.", ["Airbyte", "离线导入"]),
    ("h", "Profile", "The backend uses PostgreSQL and automatically archives old records.", ["PostgreSQL", "PG"]),
    ("i", "Ordering", "The process depends on Atlas. Check tenant quotas.", ["Billing API"]),
    ("j", "CLI_output", "Run the CLI with the silent flag when it opens in a detached terminal.", ["无人值守"]),
    ("k", "Storage_policy", "Before switching storage, run a snapshot. Retain backups for 14 days.", ["Backups"]),
    ("l", "Preview", "仅供讨论。Use the static preview build.", ["预览方案"]),
    ("m", "Legacy", "Status: retired. The old dashboard used Angular.", ["旧版管理台", "Angular"]),
    ("n", "Maintenance_window", "每月第三个周三只读，凌晨 2 点开始。", ["维护时间"]),
    ("o", "CMake", "Disable unity builds for the driver.", ["CMake"]),
    ("p", "TLS", "Check the certificate chain from the external load balancer.", ["证书"]),
    ("q", "Cache", "The cache key for translations includes the user locale.", ["缓存配置"]),
    ("r", "Schema_migration", "Use a shadow table first.", ["schema change", "迁移流程"]),
    ("s", "Editor", "Enable sticky scroll in the test editor.", ["体验设置"]),
    ("t", "Go", "All new Go modules must include a race test.", ["Golang"]),
    ("u", "Navigation", "使用紧凑型导航，用户反馈不喜欢双层菜单。", ["导航栏"]),
    ("v", "Service_ownership", "Frontend handbook is managed by the docs team.", ["owner"]),
    ("w", "Transfer", "The single-use token is required to get a build artifact.", ["提取构建"]),
    ("x", "Environment", "输出 NDJSON 文件再做归档。", ["导出"]),
    ("y", "Messaging", "联系人存放在 mail@example.org。", ["Tickets"]),
    ("z", "Runbook", "The night job checks file access permissions.", [])
]

# Query, required keys and excluded keys. Unspecified hits are neutral.
CHECKS = [
    ("When can we merge a release branch?", "a", "l"),
    ("Review our branch protection and deployments", "ab", "l"),
    ("Let us roll back to SvelteKit", "c", "m"),
    ("What do I need to remember when working on the 管理台?", "c", "m"),
    ("管理台和多语言先处理哪个？", "cd", "m"),
    ("我们什么时候维护，维护时间怎么安排？", "n", "l"),
    ("Which query gateway are we using?", "e", "i"),
    ("Remind me of Atlas", "e", "i"),
    ("Compare Atlas and Billing API", "ei", "h"),
    ("Who owns the frontend handbook?", "v", "i"),
    ("When does the on call rotation start?", "f", "b"),
    ("What's our frontend framework?", "c", "m"),
    ("We are using PostgreSQL, what is the policy on old records?", "h", "i"),
    ("Compare deployments with backup retention", "bk", "h"),
    ("What should I do before switching storage?", "k", "b"),
    ("现在应该用预览方案吗？", "", "l"),
    ("有没有待确认的预览方案？", "l", "m"),
    ("Atlas / 导出 / 导航栏, 分别说下", "eux", "i"),
    ("How did we make the dashboard in the old version?", "m", "y"),
    ("Use the CLI in a detached terminal", "j", "t"),
    ("Tell me about Airbyte", "g", "v"),
    ("What is the current device timezone?", "", "aflmn"),
    ("离线导入现在是用什么？", "g", "m"),
    ("Review the CMake driver build", "o", "m"),
    ("Was there anything about certificates at the load balancer?", "p", "w"),
    ("说一下证书和缓存配置", "pq", "l"),
    ("Here is a request to review our schema migration", "r", "s"),
    ("Check schema change and merge rules", "ra", "s"),
    ("How do we handle shadow tables?", "r", "i"),
    ("How do I get back to my previous task?", "", "efgijlt"),
    ("Review sticky scroll", "s", "p"),
    ("Go 新模块要测什么？", "t", "e"),
    ("Explain Golang and the race test", "t", "f"),
    ("讲下之前的导航栏反馈", "u", "i"),
    ("Where is the build artifact?", "w", "t"),
    ("night job details", "z", "g"),
    ("Tell me whether to renew the contract", "", "fpv"),
    ("What are the file access permissions?", "z", "f"),
    ("What is the PG DB?", "h", "l"),
    ("SvelteKti build", "c", "e"),
    ("聊天记录会被删除吗？", "", "eiy"),
    ("票据 Tickets 存放在哪？", "y", "f"),
    ("Can we use the old Angular dashboard?", "m", "q"),
    ("Use the customer feedback before a rollout", "b", "o"),
    ("What's the current Angular version?", "", "m"),
    ("List service ownership and data service", "ve", "m"),
    ("Airbyte 和 Atlas 可以一起使用吗？", "eg", "i"),
    ("Do we have a backup before release?", "k", "i"),
]
DIGEST = "280635e69dc3e4a3dfb5426e0df71fccce9f8ea9fdc099283b19713c0dc30984"


def replay(executable):
    digest = sha256(json.dumps([CHECKS, NOTES], ensure_ascii=False).encode()).hexdigest()
    if digest != DIGEST:
        raise ValueError("Changed regression scenarios")
    seq = [dict(op="reset")]
    for key, title, body, tags in NOTES:
        for project, source, prefix in [(PROJECT, key, ""), (OTHER, "foreign-" + key, "Distractor ")]:
            seq.append(dict(op="add", user_id="operator", metadata=dict(beliefId=source, scope=project),
                            text=title + " " + prefix + body, aliases=tags))
    for query, _, _ in CHECKS:
        seq.append(dict(op="search", user_id="operator", scope=PROJECT, query=query, limit=6))
    data = "".join(json.dumps(x, ensure_ascii=False) + "\n" for x in seq)
    result = subprocess.run([executable.resolve()], input=data, capture_output=True, timeout=120,
                            text=True, check=True)
    lines = result.stdout.splitlines()
    if len(lines) != len(seq):
        raise ValueError("Unexpected number of responses")
    allowed = {row[0] for row in NOTES}
    missing, noise = [], []
    for idx, ((_, need, reject), line) in enumerate(zip(CHECKS, lines[-len(CHECKS):])):
        ids = [x["id"] for x in json.loads(line)["results"]]
        if len(ids) > 6 or len(set(ids)) != len(ids) or not set(ids) <= allowed:
            raise ValueError(f"Unexpected result in regression {idx}")
        if not set(need) <= allowed or not set(reject) <= allowed or set(need) & set(reject):
            raise ValueError("Bad key in regression")
        if not set(need) <= set(ids):
            missing.append(idx)
        if set(ids) & set(reject):
            noise.append(idx)
    return dict(n=len(CHECKS), passed=len(CHECKS) - len(set(missing + noise)),
                missing=missing, noise=noise, scenarios_sha256=digest,
                executable_sha256=sha256(executable.read_bytes()).hexdigest())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bin", type=Path, required=True)
    args = parser.parse_args()
    print(json.dumps(replay(args.bin), indent=2))
