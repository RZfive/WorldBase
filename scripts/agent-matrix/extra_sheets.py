"""Six additional SpreadsheetBench templates. First variant, value-only projections."""

from decimal import Decimal
import hashlib
import io
import json
import re
import sys
import tarfile

from openpyxl import load_workbook

sys.dont_write_bytecode = True
from sheets import ARCHIVE

TARGETS = {
    "59196": "H3:H5", "58296": "G4:G11", "57262": "T7:T15",
    "57716": "I4:I14", "40809": "F9:F19", "32438": "J2:J4",
}


def cents(amount):
    return int((Decimal(str(amount)) * 100).to_integral_value())


def project(task, sheet, answer):
    target = TARGETS[task]
    expected = [row[0].value for row in answer[target]]
    if task == "59196":
        values = [[c.value for c in row] for row in sheet["D2:G5"]]
        inputs = {"ratings.json": json.dumps(values)}
        prompt = ("In ratings.json the first row contains the column names. For each following row "
                  "return the name of the column with the highest score. Choose the leftmost on ties.")
        derived = [values[0][row.index(max(row))] for row in values[1:]]
    elif task == "58296":
        payments = [(d.value.date().isoformat(), v.value) for d, v in sheet["A2:B89"]]
        periods = [(a.value.date().isoformat(), b.value.date().isoformat()) for a, b in sheet["E4:F11"]]
        inputs = {
            "charges.csv": "date,amount\n" + "".join(f"{d},{v:.2f}\n" for d, v in payments),
            "periods.csv": "start,end\n" + "".join(f"{a},{b}\n" for a, b in periods),
        }
        prompt = ("Sum every row of charges.csv within each inclusive date interval in periods.csv. "
                  "Count repeated entries separately. Amounts are in dollars. Return integer cents, "
                  "including zero for an empty interval.")
        derived = [sum(cents(v) for d, v in payments if a <= d <= b) for a, b in periods]
        expected = [cents(value) for value in expected]
    elif task == "57262":
        prices = {label.value: amount.value for label, amount in sheet["X13:Y19"]}
        orders = [[cell.value for cell in row] for row in sheet["E6:K15"]]
        inputs = {"prices.json": json.dumps(prices), "orders.json": json.dumps(orders)}
        prompt = ("Calculate the sales price of each order in orders.json. The first row identifies "
                  "products, subsequent rows contain quantities. Multiply by prices.json, treating "
                  "null quantities as zero. Return one number per order.")
        derived = [sum(prices[label] * (qty or 0) for label, qty in zip(orders[0], row)) for row in orders[1:]]
    elif task == "57716":
        # Drop date separator rows and project the seven calendar columns.
        weeks = [[c.value for c in sheet[f"B{i}:H{i}"][0]] for i in range(4, 15, 2)]
        inputs = {"weeks.json": json.dumps(weeks)}
        prompt = ("For each week in weeks.json add the numbers at the ends of the day labels. "
                  "Blank days contribute zero. Return one number per week.")
        derived = [sum(int(re.search(r"(\d+)$", s).group(1)) for s in row if s) for row in weeks]
        if any(value is not None for value in expected[1::2]):
            raise ValueError("Unexpected nonempty calendar separators")
        expected = expected[::2]
    elif task == "40809":
        # Never send names or booking details. Keep only the category and paid amount.
        prices = {k: sheet[c].value for k, c in {"G": "G4", "N/G": "L4", "S/S": "L5"}.items()}
        rows = [[kind.value, paid.value] for kind, paid in sheet["D9:E19"]]
        inputs = {"fees.json": json.dumps(prices), "accounts.json": json.dumps(rows)}
        prompt = ("Each accounts.json row gives a fee category and the amount paid. "
                  "Subtract the payment from the fee in fees.json. Return the exact string Paid "
                  "when the balance is zero, a number otherwise, and null for a blank row.")
        derived = [None if k is None else (prices[k] - paid or "Paid") for k, paid in rows]
    elif task == "32438":
        timestamps = [row[0].value for row in sheet["I2:I4"]]
        inputs = {"timestamps.json": json.dumps([dt.isoformat() for dt in timestamps])}
        prompt = ("Extract local times from timestamps.json in HH:MM:SS format (24-hour, two digits "
                  "per field). Do not convert time zones.")
        derived = [dt.time().isoformat() for dt in timestamps]
        expected = [value.isoformat() for value in expected]
    else:
        raise ValueError("Unknown template")
    if derived != expected:
        raise ValueError("Projected input disagrees with answer workbook: " + task)
    return {
        "id": "extra-" + task, "domain": "office", "files": inputs,
        "prompt": prompt + " Write only result.json as a flat JSON array in source order.",
        "output": "result.json", "expected": expected,
    }


def cases(raw):
    if hashlib.sha256(raw).hexdigest() != ARCHIVE:
        raise ValueError("Unexpected SpreadsheetBench archive")
    with tarfile.open(fileobj=io.BytesIO(raw)) as archive:
        root = "sample_data_200/"
        dataset = json.load(archive.extractfile(root + "dataset.json"))
        targets = {str(r["id"]): r["answer_position"] for r in dataset}
        for task, target in TARGETS.items():
            if targets.get(task) != target:
                raise ValueError("Unexpected target range: " + task)
            prefix = f"{root}spreadsheet/{task}/1_{task}_"

            def load(part):
                data = archive.extractfile(prefix + part + ".xlsx").read()
                return load_workbook(io.BytesIO(data), data_only=True).active

            yield project(task, load("input"), load("answer"))


if __name__ == "__main__":
    with open(sys.argv[1], "rb") as file:
        print(json.dumps(list(cases(file.read()))))
