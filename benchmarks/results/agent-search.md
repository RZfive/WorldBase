# 在一次搜索中看全函数

[评测首页](../README.md) · [源码与取样](../../scripts/agent-matrix/function_context_cases.py) · [回放与补读](../../scripts/agent-matrix/function-context.mjs) · [逐文件记录](../../docs/evals/agent-search-2026-12-26/)

在 44 份源码上搜索声明名，C64 开启 `include_functions` 后，一次搜索就能取回涉及的 220 个完整函数。换成异常与断言关键词，第一次能看全 263/281 个。剩余 18 个分布在 4 份源码中，各补读一批即可取全。

工具由脚本调用，搜索词和选项由脚本给出。没有模型请求，也没有实际修复问题。以下结果不表示模型能自行选对搜索词、定位缺陷或通过回归测试。真实修复结果单列在[仓库维护报告](agent-maintenance.md)。

| 查询 | 配置 | 首次看全 | 搜索回执字节 | 需补读的文件 | 额外读取调用 | 补读后看全 | 总回执字节 |
|---|---|---:|---:|---:|---:|---:|---:|
| 声明名 | C63 默认 | 45/220 | 65,428 | 44 | 168 | 213/220 | 229,417 |
| 声明名 | C64 展开 | 220/220 | 184,880 | 0 | 0 | 220/220 | 184,880 |
| 异常与断言 | C63 默认 | 16/281 | 113,767 | 41 | 220 | 236/281 | 369,935 |
| 异常与断言 | C64 展开 | 263/281 | 263,269 | 4 | 18 | 281/281 | 321,980 |

主动展开函数会使第一次响应更长。计入补读后，两组总回执分别减少 19.41% 和 12.96%。这里统计的是实际发给本地模拟服务的工具消息正文 UTF-8 字节数，未计算请求头、工具说明、对话历史、输出或推理。不能换算为计费 token 或缓存命中率。C64 不启用新选项时，两组逐文件记录都与 C63 一致。

## 取样和核对

1. [锁定 22 个源码快照](../../scripts/agent-matrix/function-sources.json)，其中 8 个 Django、1 个 Flask、13 个 pytest。它们来自仓库修复评测和预检时已下载的源码，包括未进入修复组的版本。这里不需要运行项目测试，能提取源码不意味着测试环境已通过预检。
2. 在各自的库目录中按提交号与相对路径的摘要排序。每个快照选择两份可用 Python 文件，同一仓库中的路径不重复。文件大小为 2 KiB 至 256 KiB，须能用 Python 3.9 的 AST 解析，有至少五个名称在文件中唯一的模块函数或直接定义的类方法。抽样不读取问题描述、测试补丁和参考修复。
3. **声明名**组按源码顺序取首项、三个四分位位置和末项，每份文件一次正则搜索。已知名称的 220 个声明两版都定位到。**异常与断言**组不提供名称，按行首关键词 `raise`、`except`、`assert` 搜索。44 份文件共 429 个命中，均未超过单文件 50 条上限。用独立 AST 找出各命中行最内层的函数并在文件内去重，共 281 个，3 份文件没有符合条件的函数。两组可能重叠，不合并计算。
4. 逐行核对搜索返回的文本、缩进、坐标。只有从首个装饰器到声明末行的所有内容均可见才算看全。C64 在两组标出的 220 个和 263 个展开范围分别全部符合独立 AST。对每个文件只看第一次回执，按起始行排序，针对其中未完整显示的 `read_definition` 位置再批量读一次，最多 12 次读取。选取补读位置时不能使用独立 AST。回放在新目录中重现同一搜索，核对第一次回执完全一致及第二轮保留历史前缀。重复核对用的搜索不重复计入表中。
5. 开发中调整过函数选择顺序和范围提示上限。异常与断言组首次从 224 个提升到 264 个。为给更多未展开的函数保留补读位置，最终首次显示 263 个。数据已用于调试，不能视为独立留出集。另有小样本测试覆盖 TypeScript、长行、转义字符、多文件和重复命中。上表只统计 Python。

## 复算和重跑

在项目根目录运行 `node scripts/agent-matrix/function-context-report.mjs` 复核清单和表格。完整回放用 macOS arm64、Node.js 22 和系统 Python 3.9.6。按[源码还原说明](agent-reliability.md#还原实测源码)分别构建 C63、C64，将两个 CLI 路径设置为 `WB_C63` 和 `WB_C64`。以下命令只下载缺失的公开源码包，验证摘要后才取样。原始源码不随逐文件记录发布。

```sh
set -e
/usr/bin/python3 -B - <<'PY'
import hashlib, json, pathlib, subprocess
d = pathlib.Path('.tmp/agent-matrix/maintenance')
d.mkdir(exist_ok=True, parents=True)
for key, item in json.loads(pathlib.Path('scripts/agent-matrix/function-sources.json').read_text()).items():
    dst = d / (key + '.tgz')
    if not dst.exists():
        url = 'https://codeload.github.com/' + item['repo'] + '/tar.gz/' + item['base']
        subprocess.run(['curl', '-fsSL', url, '-o', str(dst)], check=True)
    assert hashlib.sha256(dst.read_bytes()).hexdigest() == item['archive'], key
PY
out=$(mktemp -d .tmp/agent-matrix/check-search.XXXXXX)
for mode in names keywords; do
  flag=""
  if [ "$mode" = keywords ]; then flag=--keywords; fi
  WORLDBASE_BENCH_BIN="$WB_C63" node scripts/agent-matrix/function-context.mjs $flag > "$out/c63-$mode.jsonl"
  WORLDBASE_BENCH_BIN="$WB_C64" node scripts/agent-matrix/function-context.mjs $flag --expand > "$out/c64-$mode.jsonl"
  WORLDBASE_BENCH_BIN="$WB_C64" node scripts/agent-matrix/function-context.mjs $flag > "$out/default-$mode.jsonl"
  cmp "$out/c63-$mode.jsonl" "$out/default-$mode.jsonl"
  for v in c63 c64; do
    cmp "$out/$v-$mode.jsonl" "docs/evals/agent-search-2026-12-26/$v-$mode.jsonl"
  done
done
WORLDBASE_BENCH_BIN="$WB_C64" node --test scripts/agent-matrix/function-context.test.mjs
```

## 同名方法的定位

在 CPython 的 308 个文件里，分别查找一个被多个类定义的同名方法。保留默认上下文时，C85 的首次搜索能从连续源码行辨认 315 个方法所属的类。C86 额外给出能唯一读取的限定名，覆盖 1,029 个方法。两版遇到只给短名称的歧义读取都拒绝了 308 次，没有替调用者选第一个结果。

| 构建 | 搜索可辨所属类 | 歧义提示列出可用限定名 | 限定名逐行完全一致 | 末尾多出注释或空行 | 搜索回执字节 | 歧义提示字节 |
|---|---:|---:|---:|---:|---:|---:|
| C85 | 315/1029 | 0/1029 | 1025/1029 | 4/1029 | 318,424 | 29,541 |
| C86 | 1029/1029 | 1029/1029 | 1025/1029 | 4/1029 | 391,793 | 59,618 |

**取样。** 使用 [Python 3.13.1 官方源码](https://www.python.org/downloads/release/python-3131/)的 `Lib/`，排除路径分量恰好为 `test` 或 `tests` 的文件，保留 `idlelib/idle_test`。仅考虑不超过 256 KiB、UTF-8 解码且可被 Python 3.9.6 解析的模块。使用 [Python AST](https://docs.python.org/3.9/library/ast.html) 找出直接定义于顶层类的同名方法。类名和方法名均为不超过 64 字符的 ASCII 标识符，限定名唯一，短名称在整个文件中出现于 2 至 12 个声明，文本查询的行号与 AST 相符。每个模块选同名方法最多的一组，平手按名称升序取第一组。源文件均独立处理，不导入或执行。没有使用参考补丁。

**判定。** 先搜索方法声明。只有返回的源码覆盖类头到目标方法头的每一行，或返回与解析器完全一致的文件、行号和限定名时，才计入可辨认数。再用短名请求读取，单独检查歧义提示。最后两版都使用独立解析器提供的限定名逐个读取，逐行比较正文和装饰器。此步不依赖前两步是否提供了提示。四个范围差异位于 `test_colorizer.py`、`test_format.py`、`multiprocessing/process.py` 和 `zipfile/__init__.py`，多出的行均为空行或注释，严格一致数仍扣除这四个方法。

C86 搜索回执合计增加 73,369 字节，歧义提示增加 30,077 字节。这里量的是实际发给本地模拟服务的工具消息正文，无法换算成同一模型的计费 token。固定工具调用未测模型选择、修复通过率或端到端耗时。超出范围、重载、动态绑定或跨文件继承的情况仍需人工或模型进一步判断。

[逐文件记录与摘要](../../docs/evals/agent-owners-2026-12-26/manifest.json) · [C85](../../docs/evals/agent-owners-2026-12-26/c85.jsonl) · [C86](../../docs/evals/agent-owners-2026-12-26/c86.jsonl) · [选样](../../scripts/agent-matrix/method_owners.py) · [工具回放](../../scripts/agent-matrix/method-owners.mjs)

第一条命令仅需仓库内的记录和 Node.js。完整复测使用 macOS arm64、Node.js 22.18.0、系统 Python 3.9.6 及[还原的 CLI](agent-reliability.md#还原实测源码)。

```sh
node scripts/agent-matrix/method-owners-report.mjs
set -e
mkdir -p .tmp/agent-matrix
src=.tmp/agent-matrix/Python-3.13.1.tar.xz
test -f "$src" || curl -fsSL https://www.python.org/ftp/python/3.13.1/Python-3.13.1.tar.xz -o "$src"
echo '9cf9427bee9e2242e3877dd0f6b641c1853ca461f39d6503ce260a59c80bf0d9  '"$src" | shasum -a 256 -c -
out=$(mktemp -d)
WORLDBASE_BENCH_BIN="$WB_C85" node scripts/agent-matrix/method-owners.mjs > "$out/c85.jsonl"
WORLDBASE_BENCH_BIN="$WB_C86" node scripts/agent-matrix/method-owners.mjs > "$out/c86.jsonl"
cmp "$out/c85.jsonl" docs/evals/agent-owners-2026-12-26/c85.jsonl
cmp "$out/c86.jsonl" docs/evals/agent-owners-2026-12-26/c86.jsonl
WORLDBASE_BENCH_BIN="$WB_C86" node --test scripts/agent-matrix/method-owners.test.mjs
```

## 按限定名修改移动后的方法

在[同一组 CPython 输入](#同名方法的定位)中，对每个文件取按源码顺序排列的同名方法中间项，偶数取靠后一项。先读取该方法，在文件开头插入一行注释，再在指定方法的定义行前插入另一行注释。验收用原始坐标独立生成整份预期文件，核对所有字节，并用 Python AST 确认语法树保持一致。原始归档只读，操作在临时副本进行。

| 路径 | 正确拒绝重复文本 | 正确拒绝过期行号 | 最终整份文件逐字节一致 | 其中超过 64 KiB |
|---|---:|---:|---:|---:|
| C86 按行 | 308/308 | 308/308 | 308/308 | 29 |
| C87 按行 | 308/308 | 308/308 | 308/308 | 29 |
| C87 按限定名 | 未请求 | 未请求 | 308/308 | 29 |

- **按行。** 先尝试不限定声明的重复文本替换，再用修改前的行号和原始行内容尝试打补丁。两次都应被拒绝。重新按名称读取后，使用更新的行号和行内容作为补丁条件，最后重新读取修改位置。两版均能正确完成。
- **按限定名。** C87 直接传入 `Class.method` 和相同的短片段。该片段在整份文件中重复出现，在目标声明内只有一次。工具在修改后的文件里重新定位声明，替换后也重新读取修改位置。旧版没有这项参数。这里不把没有请求的两次故意失败计入节省的步骤。

这个场景只移动了行号，目标代码没有变化。它检验在特定声明中进行精确替换的能力，不能说明模型会自行找到正确的修改位置、实现功能或通过项目测试。没有请求模型。对于发生在最后一次核对与实际保存之间的并发写入，没有提供跨进程锁。

[构建与摘要](../../docs/evals/agent-scoped-2026-12-26/manifest.json) · [C86 按行](../../docs/evals/agent-scoped-2026-12-26/c86.jsonl) · [C87 按行](../../docs/evals/agent-scoped-2026-12-26/c87-lines.jsonl) · [C87 按限定名](../../docs/evals/agent-scoped-2026-12-26/c87.jsonl) · [CLI 回放](../../scripts/agent-matrix/scoped-edit.mjs) · [独立验收](../../scripts/agent-matrix/scoped_check.py)

按上一节准备同一份归档和运行环境，并设置两版 CLI 路径。首条命令只核验已有记录。

```sh
node scripts/agent-matrix/scoped-edit-report.mjs
set -e
out=$(mktemp -d)
WORLDBASE_BENCH_BIN="$WB_C86" node scripts/agent-matrix/scoped-edit.mjs > "$out/c86.jsonl"
WORLDBASE_BENCH_BIN="$WB_C87" node scripts/agent-matrix/scoped-edit.mjs > "$out/c87-lines.jsonl"
WORLDBASE_BENCH_BIN="$WB_C87" node scripts/agent-matrix/scoped-edit.mjs --symbol > "$out/c87.jsonl"
for record in c86 c87-lines c87
do
  cmp "$out/$record.jsonl" "docs/evals/agent-scoped-2026-12-26/$record.jsonl"
  /usr/bin/python3 -B scripts/agent-matrix/scoped_check.py .tmp/agent-matrix/Python-3.13.1.tar.xz "$out/$record.jsonl"
done
WORLDBASE_BENCH_BIN="$WB_C87" node --test scripts/agent-matrix/scoped-edit.test.mjs
```

## 补丁被拒绝后定位变动行

[回放代码](../../scripts/agent-matrix/patch-delivery.mjs) · [逐文件检查](../../scripts/agent-matrix/patch-positions.mjs) · [高重复行检查](../../scripts/agent-matrix/patch-repeated.mjs) · [记录与源码摘要](../../docs/evals/agent-edit-recovery-2026-12-27/manifest.json)

C97 的改动用于文件维护。旧行号不再对应指定内容时，行补丁仍整批拒绝。报错最多给出 12 个完全匹配的行号，优先选择离原位置近的行，距离相同时选较早的行，给出时按行号排序。同一段文字有多个完全匹配时，普通文本编辑列出前 12 个不同起始行。空白和仅经标准化才相同的文字不产生精确位置提示。**即使只匹配一处，也需要重新确认。** 工具不会用这些候选位置重定向写入。

下面使用真实 CLI 和脚本指定的操作。没有向在线模型发请求。修正时用的正确位置由回放脚本提供。此处只检查位置是否准确、错误是否被拦下、文件是否保持预期字节。不能由此推算模型能否自行修复或节省多少 token。[三轮同模型测试](agent-generalization.md)使用改动前的 C96。

### 位置提示

| 样本 | 检查内容 | C96 提示覆盖目标 | C97 提示覆盖目标 |
|---|---|---:|---:|
| 308 份 CPython 标准库源码 | 同名文本的多个起始行 | 0/308 | 308/308 |
| 同一批 308 份源码 | 在文件头新增一行后，原位置的内容已变 | 0/308 | 308/308 |
| 144 份 C 源码、头文件和手册 | 同一行重复超过 12 次，坐标错开 1–12 行 | 0/144 | 144/144 |
| 另 107 份 C 源码、头文件和手册 | 同样的重复条件，坐标错开 13–128 行 | 0/107 | 96/107 |

前两行沿用[同名方法的样本](#同名方法的定位)，共 197 个移动后唯一的行锚点、111 个仍然重复的行锚点。两版都拦下 616 次错误写入，随后按正确位置提交，两版均有 308/308 份文件与预期完全相同。对照[旧记录](../../docs/evals/agent-owners-2026-12-26/c85.jsonl)检查每个输入的路径和源码摘要。

后两行由[取样器](../../scripts/agent-matrix/patch_repeated.py)从同一份 CPython 3.13.1 归档抽取。只读 UTF-8 文件，按文件名的固定摘要选择一个重复超过 12 次的非空行和偏移。要求原行和错位行内容不同。每种扩展名最多选 48 份，按摘要排序，先做近距离组，再从剩余文件中选择远距离组。近距离组用于确定选择规则，远距离组用于检查更大偏移。若简单列最早的 12 行，理论覆盖分别为 91/144 和 54/107。两版在两组中都拒绝改动并保持 251 份文件逐字节不变。距离更远时有 11 处目标未能进入提示，仍需要搜索或扩展阅读范围。若旧行号恰好也有相同内容，单行检查本身无法识别这种情况。

### 回执大小与查找开销

8 种文件类型为 Python、TypeScript、Go、Java、Rust、Markdown、CSV 和 JavaScript。每类各有一次正常修改和一次含冲突的回放，还覆盖换行、字节顺序标记、多字节字符和末行。两版所有文件均按预期保存，发生冲突的一批修改没有部分写入。每版相邻请求的历史消息均有 72/72 次保持原样。

对于完整、已验证、未截断的行补丁成功回执，C97 保留完整修改后内容，并用相同前缀字节数、旧中段文本和相同后缀字节数表示修改前内容。仅当这样更短时才转换发往模型的副本。8/8 次可逐字节还原。下表只统计 8 份正常修改，每份 4 次模拟请求。

| 项目 | C96 | C97 | 变化 |
|---|---:|---:|---:|
| 补丁回执字节 | 88,065 | 45,297 | -48.6% |
| 序列化请求体字节 | 445,732 | 351,060 | -21.2% |

当文字没有匹配时，工具按首个非空目标行与文件各行的最长公共子串给出近似位置，精确整行优先，同分取首行。这条路径只生成提示。C97 复用已标准化的内容，对目标行建立后缀自动机，避免每个源字符重新扫描整个查询。

[失败查找计时](../../scripts/agent-matrix/patch_hints.rs)只测本地匹配函数。固定四个生成文件，逐次验证查找失败且提示是预期行，按 C96、C97、C97、C96 顺序执行。每次每种输入预热一次后计时五次，取各版本 10 个样本的中位数。单位为毫秒。进程、网络和模型耗时均未计入，本机负载会影响结果。

| 输入 | 文件字节 | C96 | C97 |
|---|---:|---:|---:|
| 多列 CSV | 265,548 | 222.71 | 7.93 |
| 源代码行 | 299,007 | 24.61 | 3.94 |
| 多行代码 | 204,799 | 14.53 | 2.07 |
| 中文段落 | 367,615 | 20.23 | 2.22 |

### 复算与重放

在仓库根目录运行以下命令即可离线核对数据。直接复算不依赖 Python 归档和客户端。

```sh
node scripts/agent-matrix/patch-report.mjs
node --test scripts/agent-matrix/patch-report.test.mjs
```

如需重建，先按[还原实测源码](agent-reliability.md#还原实测源码)得到 C96，保留该副本，再在副本上应用 [C97 增量](../../docs/evals/agent-edit-recovery-2026-12-27/c97.patch.gz)。在仓库根目录运行以下示例，`src96` 和 `src97` 为相对于根目录的独立路径，目标目录应为空。实测环境为 macOS arm64、Node.js 22.18.0 和 Rust 1.94.1。已按下方步骤还原增量，源码树 657 个文件与隔离构建源码逐字节一致。位置回放还需要[前面列出的 CPython 归档](#同名方法的定位)和 `/usr/bin/python3`。本地模拟使用回环端口。

```sh
set -eu
node scripts/agent-matrix/reliability.mjs --verify-source c96 "$src96"
mkdir -p "$src97"
cp -R "$src96/harness-rs" "$src97/"
gzip -dc docs/evals/agent-edit-recovery-2026-12-27/c97.patch.gz | git apply --directory="$src97" -
node scripts/agent-matrix/patch-report.mjs "$src97"
for root in "$src96" "$src97"; do
  CARGO_PROFILE_DEV_DEBUG=0 cargo build --locked --manifest-path "$root/harness-rs/Cargo.toml" -p worldbase-cli
  export WORLDBASE_BENCH_BIN="$PWD/$root/harness-rs/target/debug/worldbase"
  node scripts/agent-matrix/patch-delivery.mjs
  node scripts/agent-matrix/patch-positions.mjs
  node scripts/agent-matrix/patch-repeated.mjs
  node scripts/agent-matrix/patch-repeated.mjs --far
  mkdir -p "$root/scripts/agent-matrix"
  cp scripts/agent-matrix/patch_hints.rs "$root/scripts/agent-matrix/"
  rustc --edition 2021 -O "$root/scripts/agent-matrix/patch_hints.rs" -o "$root/check-hints"
done
for root in "$src96" "$src97" "$src97" "$src96"; do
  "$root/check-hints"
done
```
