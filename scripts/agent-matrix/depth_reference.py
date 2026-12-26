"""Independent cross-check for the four fixed office fixtures (offline tests only).

Read only the serialized input files on stdin. This module never receives a
candidate's work, expected products, or the live runner's in-memory tables.
"""

from collections import Counter
import csv
from decimal import Decimal, ROUND_HALF_UP
from io import StringIO
from itertools import groupby
import json
import sys


def rows(files, name):
    return list(csv.DictReader(StringIO(files[name + ".csv"])))


def invoices(files):
    events = rows(files, "batch1") + rows(files, "batch2")
    current = {e["event"]: e for e in sorted(events, key=lambda e: int(e["rev"]))}
    usage, excluded = Counter(), []
    for key, e in current.items():
        if e["state"] != "ok" or int(e["day"]) not in range(1, 8):
            excluded.append(key)
        else:
            usage[e["account"]] += int(e["units"])
    bills = []
    for r in rows(files, "rates"):
        code = r["account"]
        units = max(usage[code] - int(r["free"]), 0)
        subtotal = sum(int(r["low" if i < int(r["tier"]) else "high"]) for i in range(units))
        tax = (Decimal(subtotal) * Decimal(r["bps"]) / 10000).quantize(1, ROUND_HALF_UP)
        bills.append([code, usage[code], units, subtotal, int(tax), max(0, subtotal + int(tax) - int(r["credit"]))])
    return {"invoices.json": bills, "excluded.json": sorted(excluded), "close.json": {
        "payable": sum(b[5] for b in bills), "tax": sum(b[4] for b in bills),
        "events": len(current) - len(excluded)}}


def staffing(files):
    shifts, leave = rows(files, "shifts"), rows(files, "leave")
    by_person = Counter({s["name"]: 0 for s in shifts})
    blocks, totals = [], {}
    for site in sorted(rows(files, "sites"), key=lambda r: r["site"]):
        label = site["site"]
        local = [s for s in shifts if s["site"] == label]
        # Worker sets are constant between consecutive shift, leave and window boundaries.
        cuts = sorted({int(r[k]) for r in local + leave + [site] for k in ("start", "end")
                       if int(site["start"]) <= int(r[k]) <= int(site["end"])})
        spans = []
        for start, end in zip(cuts, cuts[1:]):
            def present(entries):
                return {r["name"] for r in entries if int(r["start"]) <= start and int(r["end"]) >= end}
            team = present(local) - present(leave)
            by_person.update({n: end - start for n in team})
            spans.append((max(0, int(site["minimum"]) - len(team)), start, end))
        totals[label] = sum(n * (end - start) for n, start, end in spans)
        for count, group in groupby(spans, key=lambda span: span[0]):
            if count:
                window = list(group)
                blocks.append([label, window[0][1], window[-1][2], count])
    return {"gaps.json": blocks, "time.json": by_person, "short.json": totals}


def kits(files):
    stock = Counter(json.loads(files["stock.json"]))
    recipes = json.loads(files["recipes.json"])
    recipes_by_part = {part: Counter({part: 1}) for part in stock}
    # Build an independent bottom-up bill of materials before processing any orders.
    while recipes:
        ready = [k for k, spec in recipes.items() if spec.keys() <= recipes_by_part.keys()]
        assert ready
        for name in ready:
            recipes_by_part[name] = sum((recipes_by_part[item] for item, units in
                                         recipes.pop(name).items() for _ in range(units)), Counter())
    events = [(int(e["day"]), 0, "", e["material"], int(e["units"])) for e in rows(files, "arrivals")]
    events += [(int(e["day"]), 1, e["id"], e["item"], int(e["count"])) for e in rows(files, "queue")]
    accepted, blocked = [], []
    for _, is_order, key, part, amount in sorted(events):
        if not is_order:
            stock[part] += amount
            continue
        need = Counter({k: n * amount for k, n in recipes_by_part[part].items()})
        short = need - stock
        if short:
            blocked.append([key, short])
        else:
            stock.subtract(need)
            accepted.append(key)
    return {"accepted.json": accepted, "blocked.json": blocked, "inventory.json": stock}


def cohorts(files):
    accounts = {r["id"]: r for r in rows(files, "accounts")}
    changes = sorted(rows(files, "changes"), key=lambda r: (int(r["month"]), int(r["seq"])))
    balances, lost = {}, set()
    totals = {r: [0, 0, 0] for r in json.loads(files["order.json"])}
    for month in range(1, 4):
        balances.update({k: int(a["initial"]) for k, a in accounts.items() if int(a["start"]) == month})
        for e in changes:
            key = e["id"]
            if int(e["month"]) != month or key not in balances:
                continue
            n = int(e["value"])
            old = balances[key]
            balances[key] = {"set": n, "cancel": 0, "add": max(0, old + n) if old else 0}[e["action"]]
            if not balances[key]:
                lost.add(key)
        for key, n in balances.items():
            totals[accounts[key]["region"]][month - 1] += n
    live = {k for k, n in balances.items() if n}
    off, back = sorted(accounts.keys() - live), sorted(lost & live)
    brief = files["template.md"]
    for tag, n in [("OFF", len(off)), ("BACK", len(back)), ("ACTIVE", len(live)), ("TOTAL", sum(balances.values()))]:
        brief = brief.replace("{{" + tag + "}}", str(n))
    return {"matrix.json": [[k, *v] for k, v in totals.items()],
            "status.json": {"off": off, "back": back}, "brief.md": brief}


if __name__ == "__main__":
    tasks = json.load(sys.stdin)
    checks = {"depth-billing": invoices, "depth-staff": staffing, "depth-kits": kits, "depth-cohorts": cohorts}
    assert tasks.keys() == checks.keys()
    json.dump({name: solve(tasks[name]) for name, solve in checks.items()}, sys.stdout)
