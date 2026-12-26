"""Convert small public SpreadsheetBench samples to value-only, blind JSON tasks."""
import hashlib
import io
import json
import sys
import tarfile

from openpyxl import load_workbook

# Only the selected workbooks and coordinates below are used. No archive extraction.
ARCHIVE = "d5f97936a348aa84bbd4db818fc261adee1aa0429e21080b3157f98737da50d4"
TASKS = {
    "44389": "Return the seller(s) with the lowest strictly positive price per item. Join ties with commas in column order, no spaces.",
    "47484": "Number occurrences of each (report, version) pair from 1 in original order, including non-adjacent repeats. Return numbers.",
    "48357": "For each row subtract cumulative Reqd for that part through this row from that part's initial Total OH. Preserve row order.",
    "54242": "Classify B6:B13 by substring, deposit as Revenue and withdrawal as Expenses, ignoring case.",
}


def recompute(task, rows):
    # Validate the exported values against the actual inputs supplied to the
    # agent. A cached answer can come from a different data variant.
    if task == "44389":
        sellers = rows[0][1:14]
        values = []
        for row in rows[1:]:
            prices = row[1:14]
            floor = min(p for p in prices if isinstance(p, (int, float)) and p > 0)
            values.append(",".join(s for s, p in zip(sellers, prices) if p == floor))
        return values
    if task == "47484":
        return [sum(prev[:2] == row[:2] for prev in rows[1:i + 1])
                for i, row in enumerate(rows[1:], 1)]
    if task == "54242":
        labels = {"deposit": "Revenue", "withdrawal": "Expenses"}
        return [next(label for text, label in labels.items() if text in row[1].lower())
                for row in rows[5:13]]
    if task == "48357":
        balances = {}
        output = []
        for part, initial, amount, *_ in rows[1:]:
            balances[part] = balances.get(part, initial) - amount
            output.append(balances[part])
        return output
    raise ValueError("Unknown worksheet")


def cases(archive):
    if hashlib.sha256(archive).hexdigest() != ARCHIVE:
        raise ValueError("Unexpected SpreadsheetBench archive")
    with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
        root = "sample_data_200/"
        records = json.load(tar.extractfile(root + "dataset.json"))
        for task, instruction in TASKS.items():
            target = next(r["answer_position"] for r in records if str(r["id"]) == task)
            for variant in (1, 2, 3):
                prefix = f"{root}spreadsheet/{task}/{variant}_{task}_"

                def sheet(kind):
                    body = tar.extractfile(prefix + kind + ".xlsx").read()
                    return load_workbook(io.BytesIO(body), data_only=True).active

                source, answer = sheet("input"), sheet("answer")
                case_id = f"sheet-{task}-{variant}"
                # The official third input repeats variant 1's positive
                # quantities, but its answer workbook uses three returns.
                # Use those signed inputs in an explicitly labelled adaptation.
                if case_id == "sheet-48357-3":
                    for cell in ("C8", "C9", "C10"):
                        if source[cell].value != -answer[cell].value:
                            raise ValueError("Unexpected stock correction")
                        source[cell].value = answer[cell].value
                    case_id += "-aligned"
                for row in source[target]:
                    for cell in row:
                        cell.value = None
                expected = [row[0].value for row in answer[target]]
                if any(value is None for value in expected):
                    raise ValueError(f"Missing answer cells for {task} variant {variant}")
                rows = list(source.values)
                if recompute(task, rows) != expected:
                    raise ValueError(f"Answer mismatch for {case_id}")
                yield {
                    "id": case_id,
                    "domain": "office",
                    "files": {"sheet.json": json.dumps(rows, default=str, ensure_ascii=False)},
                    "output": "result.json",
                    "prompt": f"sheet.json is a matrix starting at A1. {instruction} Save just the values for {target} in result.json as one flat JSON array, in row order.",
                    "expected": expected,
                }


if __name__ == "__main__":
    with open(sys.argv[1], "rb") as file:
        print(json.dumps(list(cases(file.read()))))
