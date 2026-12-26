"""Prepare a separate, first-attempt-only JavaScript and workbook evaluation.

Do not extract either archive or execute any JavaScript in this process.
Only prepared inputs go into the client's scratch folder.
"""
from collections import Counter, defaultdict
from decimal import Decimal
from io import BytesIO
import json
from pathlib import Path
import sys

sys.dont_write_bytecode = True
from hard_code import DIGEST, REVISION
from public_cases import archive, member
from sheets import ARCHIVE

JAVASCRIPT = {
    "poker": (28, "bestHands(hands) takes an array of five-card hand strings. Each string uses space-separated ranks 2 through 10, J, Q, K, A followed by a suit letter. Return all tied winners as original strings in input order. Use standard five-card poker rules."),
    "rest-api": (9, "Use the documented get(url) and post(url, data) signatures with JavaScript objects. No HTTP calls."),
    "tournament": (12, "tournamentTally(input) takes a newline-delimited string. Return the table as a single string with the exact spacing of the example and no trailing newline."),
    "word-search": (22, "Construct WordSearch with an array of row strings. find(words) takes a string array. Return an object keyed by word with {start: [row, column], end: [row, column]} in one-based coordinates. Include absent words with value undefined."),
    "rectangles": (14, "count(diagram) takes an array of row strings. Return a number."),
    "zipper": (19, "Nodes use {value, left, right} and null for absent children. fromTree(tree) builds a zipper. Invalid navigation returns null. Setters take the replacement as their single argument and return a new zipper."),
}

SHEETS = {
    "71-30": ("'Sheet1'!J4:AA9", "Rows are [product,price1,price2]. The first distinct product serves only as the template and is excluded from the result. In first-seen product order, give each remaining product two adjacent columns (price1 then price2). The nth output row uses the nth occurrence of each product in source order. Return only the numeric matrix, with no headers."),
    "444-27": ("'Extract'!D2:H13", "输入含 limit 和 rows。每行是 [库存参考号,余额]。从头按原顺序累计余额，取累计值不超过 limit 的最长前缀。首次超出就停止，不能跳过、重新排序或去重。返回保留行构成的二维数组，保持号码文本和余额数字，不四舍五入。"),
    "177-6": ("'combined'!A1:R8", "Each row consists of a text key and ten monthly values. Consolidate by exact key, retaining first appearance order. For repeated keys sum each month across those rows, treating null as zero. For a key seen only once preserve the row exactly, including nulls. Return the resulting rows in the same column order, without headers."),
    "413-15": ("'output'!B1:D6", "输入每行是 [发票号,订单号,日期,单价,数量]。按发票号首次出现顺序，每张发票对应一列，转成四行的二维数组。四行依次为发票号、订单号、原格式日期和数值型发票净额。净额按各行单价乘数量求和。不加标题或合计列。"),
    "382-29": ("'Totals'!B2:B26", "输入是三个部门的数据表，每行 [代码,数量]。按代码跨三张表加总数量。按第一张表的代码顺序只返回所有合计值的一维数字数组。"),
    "560-12": ("'工作表1'!I2:J7", "Count occurrences of each item code in the input list. Return an array of [code,quantity] rows in first appearance order, with codes as text and quantities as numbers. No headers or padding."),
}


def javascript(bundle, name, private=False):
    count, details = JAVASCRIPT[name]
    folder = f"polyglot-benchmark-{REVISION}/javascript/exercises/practice/{name}/"

    def get(rel):
        return member(bundle, folder + rel).decode("utf-8")

    if private:
        ref = get(".meta/proof.ci.js")
        if name == "word-search":
            # The upstream proof uses CommonJS while the supplied skeleton
            # uses an ES default export. Adapt the proof only.
            if ref.count("module.exports = WordSearch;") != 1:
                raise ValueError("Unexpected reference export")
            ref = ref.replace("module.exports = WordSearch;", "export default WordSearch;")
        return {"proof": ref, "spec": get(name + ".spec.js"), "count": count}

    docs = get(".docs/instructions.md")
    if folder + ".docs/instructions.append.md" in bundle.getnames():
        docs += "\n\n" + get(".docs/instructions.append.md")
    filename = name + ".js"
    return {"id": "js-" + name, "domain": "coding", "checks": count,
            "prompt": f"Read INSTRUCTIONS.md and {filename}. Complete the API in {filename} only. "
                      f"Keep the ES module exports. Use synchronous standard JavaScript with no imports. {details}",
            "files": {"INSTRUCTIONS.md": docs, filename: get(filename)}, "outputs": [filename]}


def values(ws, region):
    return [[cell.value for cell in row] for row in ws[region]]


def column(ws, region):
    return [v for v, in values(ws, region)]


def projection(key, src, dest):
    if key == "71-30":
        data = values(src.active, "C3:E62")
        groups = defaultdict(list)
        for product, one, two in data:
            groups[product].append([one, two])
        projected = [sum(row, []) for row in zip(*list(groups.values())[1:])]
        answer = values(dest.active, "J4:AA9")
    elif key == "444-27":
        rows = [[row[0], row[2]] for row in values(src["Import Data"], "D2:F13")]
        data = {"rows": rows, "limit": src["Extract"]["U2"].value}
        amount = Decimal(0)
        projected = []
        for ref, balance in rows:
            amount += Decimal(str(balance))
            if amount > data["limit"]:
                break
            projected.append([ref, balance])
        answer = [[row[0], row[2]] for row in values(dest["Extract"], "D2:F13") if row[0] is not None]
    elif key == "177-6":
        data = []
        groups = defaultdict(list)
        for name, *row in values(src["DATA"], "H2:R16"):
            if name is None:
                continue
            numeric = [None if v in (None, "\xa0") else v for v in row]
            data.append([name, *numeric])
            groups[name].append(numeric)
        projected = []
        for name, rows in groups.items():
            merged = rows[0] if len(rows) == 1 else [
                float(sum(Decimal(str(v or 0)) for v in col)) for col in zip(*rows)]
            projected.append([name, *merged])
        answer = [row for row in values(dest["combined"], "H2:R8") if row[0] is not None]
    elif key == "413-15":
        data = []
        totals = {}
        for row in values(src["archive"], "A2:K18"):
            if row[2] == "INVOICE NO":
                continue
            day = row[1].date().isoformat()
            data.append([row[2], row[3], day, row[7], row[8]])
            totals.setdefault((row[2], row[3], day), 0)
            totals[row[2], row[3], day] += row[7] * row[8]
        projected = list(map(list, zip(*([*k, v] for k, v in totals.items()))))
        answer = values(dest["output"], "B2:D5")
        answer[2] = [v.date().isoformat() for v in answer[2]]
    elif key == "382-29":
        data = []
        totals = Counter()
        for sheet in src.worksheets[:3]:
            entries = [[r[0], r[-1]] for r in values(sheet, "A5:AB29")]
            data.append(entries)
            for code, qty in entries:
                totals[code] += qty
        projected = [totals[code] for code, _ in data[0]]
        answer = column(dest["Totals"], "B2:B26")
    elif key == "560-12":
        data = column(src.active, "B2:B10")
        projected = [[item, qty] for item, qty in Counter(data).items()]
        answer = [r for r in values(dest["工作表1"], "I4:J7") if r[0] is not None]
    else:
        raise ValueError("Unexpected workbook")
    if not projected or projected != answer:
        raise ValueError("Independent computation disagrees with answer workbook for " + key)
    return data, answer


def worksheets(bundle):
    from openpyxl import load_workbook
    meta = json.loads(member(bundle, "sample_data_200/dataset.json"))
    positions = {str(item["id"]): item["answer_position"] for item in meta}
    for key, (region, instructions) in SHEETS.items():
        if positions[key] != region:
            raise ValueError("Workbook target changed")
        files, expected = {}, {}
        for n in (1, 2, 3):
            def load(kind):
                path = f"sample_data_200/spreadsheet/{key}/{n}_{key}_{kind}.xlsx"
                return load_workbook(BytesIO(member(bundle, path)), data_only=True, keep_links=False)
            data, answer = projection(key, load("input"), load("answer"))
            files[f"input{n}.json"] = json.dumps(data, separators=(",", ":"), allow_nan=False)
            expected[f"result{n}.json"] = answer
        if len(set(files.values())) != 3:
            raise ValueError("Repeated inputs within one family")
        prompt = ("Handle each independent case separately. Read input1.json, input2.json, input3.json. "
                  "Write only result1.json, result2.json and result3.json respectively, one strict JSON array per file. "
                  "Keep input files unchanged. " + instructions)
        yield {"id": "book-" + key, "domain": "office", "checks": 3, "prompt": prompt,
               "files": files, "outputs": list(expected), "expected": expected}


def main(root, command):
    with archive(root / "polyglot.tar.gz", DIGEST) as bundle:
        if command == "checks":
            return {name: javascript(bundle, name, True) for name in JAVASCRIPT}
        if command != "prepare":
            raise ValueError("Unknown operation")
        code = [javascript(bundle, name) for name in JAVASCRIPT]
    with archive(root / "ss.tar.gz", ARCHIVE) as bundle:
        office = list(worksheets(bundle))
    return [item for pair in zip(code, office) for item in pair]


if __name__ == "__main__":
    print(json.dumps(main(Path(sys.argv[2]), sys.argv[1]), allow_nan=False))
