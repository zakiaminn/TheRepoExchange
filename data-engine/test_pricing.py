"""checks pricing.py against every case in pricing/fixtures.json.
ledger/pricing.test.js runs the same cases against the node pricer. plain python,
exits non-zero on failure.
"""

import json
import os
import sys
from datetime import datetime

from pricing import compute_price, past_stars, PRICING_VERSION

HERE = os.path.dirname(os.path.abspath(__file__))
with open(os.path.join(HERE, "..", "pricing", "fixtures.json")) as f:
    fx = json.load(f)

failures = 0


def check(name, got, expected):
    global failures
    if got == expected:
        print(f"ok    {name}  ->  {got}")
    else:
        failures += 1
        print(f"FAIL  {name}\n      expected {expected}, got {got}")


def moment(text):
    return text and datetime.fromisoformat(text)


def reading(r):
    return r and (moment(r["at"]), r["stars"])


check("version", PRICING_VERSION, fx["version"])
for c in fx["cases"]:
    i = c["input"]
    check(c["name"], compute_price(
        i["stars"], i["forks"], i["watchers"], i["openIssues"], i["openPrs"],
        i["starsDayAgo"], i["starsWeekAgo"],
    ), c["expected"])
for c in fx["pastStars"]:
    i = c["input"]
    check(c["name"], past_stars(
        i["days"], reading(i["now"]), reading(i["before"]), reading(i["after"]), moment(i["created"]),
    ), c["expected"])

if failures:
    print(f"\n{failures} pricing check(s) FAILED ({fx['version']})")
    sys.exit(1)
print(f"\nAll {len(fx['cases']) + len(fx['pastStars'])} pricing fixtures pass ({fx['version']}).")
