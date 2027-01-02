"""runs the switch to PRICING-3, and the way back, against a real postgres. it checks that nobody
gains or loses by it, whatever trades or pricing passes land around it. github is stubbed. plain
python, exits non-zero on failure. local_postgres.py sets up the database.
"""

import io
import os
import sys
import threading
import time
from contextlib import redirect_stdout
from datetime import datetime, timedelta, timezone
from decimal import Decimal

import psycopg2
from psycopg2.extensions import make_dsn

from local_postgres import ROOT, local_server, test_database, worker_login

# set before the import, so the worker can't pick up a database or a token from .env. without a
# token it reads repos one at a time, which is the part of github that's stubbed here
os.environ["DATABASE_URL"] = ""
os.environ["GITHUB_TOKEN"] = ""
import switch_pricing  # noqa: E402
import worker  # noqa: E402
from pricing import compute_price  # noqa: E402

failures = 0
NOW = datetime.now(timezone.utc).replace(microsecond=0)
HOLDER, SELLER, CALLER = (f"00000000-0000-0000-0000-00000000000{n}" for n in (1, 2, 3))
TABLES = ("users", "portfolios", "transactions", "calls", "repositories", "price_history", "price_adjustments")


def check(name, got, expected):
    global failures
    if got == expected:
        print(f"ok    {name}")
    else:
        failures += 1
        print(f"FAIL  {name}\n      expected {expected!r}, got {got!r}")


def switch(*options):
    """runs the script. returns what it printed, and the message if it stopped itself."""
    out = io.StringIO()
    sys.argv = ["switch_pricing.py", *options]
    try:
        with redirect_stdout(out):
            switch_pricing.main()
    except SystemExit as e:
        return out.getvalue(), str(e)
    return out.getvalue(), None


def everything():
    return {table: query(f"SELECT * FROM {table} ORDER BY 1, 2, 3") for table in TABLES}


def listing(ticker):
    price, version = query("SELECT current_price, pricing_version FROM repositories WHERE ticker = %s", (ticker,))[0]
    return str(price), version


def average(user, ticker):
    return query("SELECT average_price FROM portfolios WHERE user_id = %s AND ticker = %s", (user, ticker))[0][0]


def gains():
    """how far up each holding is, as a share of what it cost."""
    return {(user, ticker): round(float(gain), 9) for user, ticker, gain in query(
        """SELECT p.user_id::text, p.ticker, r.current_price / p.average_price - 1
           FROM portfolios p JOIN repositories r USING (ticker) WHERE p.shares > 0""")}


def add_listing(ticker, stars, week_ago=None, created=None, pushed_days=1, version="PRICING-2", active=True,
                priced_minutes=30):
    """a listing as PRICING-2 left it, with a reading a day for ten days if `week_ago` is given.
    stars went from `week_ago` to `stars` in a straight line over the last 7 of them."""
    priced = NOW - timedelta(minutes=priced_minutes)
    row = {"raw_stars": stars, "raw_forks": 100, "raw_watchers": 50, "raw_open_issues": 10, "raw_open_prs": 5,
           "pushed_at": priced - timedelta(days=pushed_days), "priced_at": priced}
    query("""INSERT INTO repositories (ticker, current_price, raw_stars, raw_forks, raw_watchers, raw_open_issues,
                 raw_open_prs, pushed_at, priced_at, repo_created_at, pricing_version, is_active, category)
             VALUES (%s, %s, %s, 100, 50, 10, 5, %s, %s, %s, %s, %s, 'Go')""",
          (ticker, switch_pricing.pricing_2(row), stars, row["pushed_at"], priced, created, version, active))
    for day in range(10, -1, -1) if week_ago is not None else [0]:
        then = stars if week_ago is None else round(stars - (stars - week_ago) * min(day, 7) / 7)
        query("INSERT INTO price_history (ticker, price, stars, pricing_version, created_at) VALUES (%s, 5, %s, %s, %s)",
              (ticker, then, version, priced - timedelta(days=day)))


def sized(stars, day_ago, week_ago):
    return f"{compute_price(stars, 100, 50, 10, 5, day_ago, week_ago):.2f}"


def trade(user, ticker, action, shares, price, cost=None):
    query("""INSERT INTO transactions (user_id, ticker, action, shares, execution_price, cost, created_at)
             VALUES (%s, %s, %s, %s, %s, %s, %s)""", (user, ticker, action, shares, price, cost, NOW - timedelta(days=3)))


def set_up():
    """three listings that move differently, one that can't move yet, and three accounts."""
    query("TRUNCATE auth.users, repositories, transactions, price_history, price_adjustments CASCADE")
    add_listing("o/fast", 20000, week_ago=16500)
    add_listing("o/quiet", 40000, week_ago=40000, pushed_days=400)
    add_listing("o/slow", 100000, week_ago=99930)
    add_listing("o/just-listed", 9000)
    add_listing("o/gone", 7000, active=False)
    add_listing("o/ancient", 100, version=None, active=False)
    for user in (HOLDER, SELLER, CALLER):
        query("INSERT INTO auth.users (id) VALUES (%s)", (user,))
    # open holdings, one bought twice so its average isn't a whole cent
    for ticker, *buys in (("o/fast", (13, 21.11), (28, 21.37)), ("o/quiet", (7, 60)), ("o/just-listed", (3, 11))):
        for shares, price in buys:
            trade(HOLDER, ticker, "BUY", shares, price)
        query("""INSERT INTO portfolios (user_id, ticker, shares, average_price)
                 SELECT user_id, ticker, sum(shares), sum(shares * execution_price) / sum(shares) FROM transactions
                 WHERE user_id = %s AND ticker = %s GROUP BY user_id, ticker""", (HOLDER, ticker))
    # past sales: one holding sold out, and one partly
    trade(SELLER, "o/slow", "BUY", 5, 100)
    trade(SELLER, "o/slow", "SELL", 5, 120, 500)
    query("INSERT INTO portfolios (user_id, ticker, shares, average_price) VALUES (%s, 'o/slow', 0, 100)", (SELLER,))
    trade(SELLER, "o/fast", "BUY", 10, 25)
    trade(SELLER, "o/fast", "SELL", 4, 26, 100)
    query("INSERT INTO portfolios (user_id, ticker, shares, average_price) VALUES (%s, 'o/fast', 6, 25)", (SELLER,))
    # open calls, which are on star counts
    query("""INSERT INTO calls (user_id, ticker, target_stars, stake, deadline)
             VALUES (%s, 'o/fast', 21000, 500, now() + interval '2 days')""", (CALLER,))


FAST_AVERAGE = round((13 * 21.11 + 28 * 21.37) / 41, 6)
NEW = {"o/fast": sized(20000, 19500, 16500), "o/quiet": sized(40000, 40000, 40000), "o/slow": sized(100000, 99990, 99930)}


def test_switch():
    set_up()
    before, gained = everything(), gains()
    out, _ = switch()
    check("a dry run changes nothing", everything(), before)
    check("and prints each listing's new price", all(
        any(line.split()[:1] == [t] and line.split()[3] == price for line in out.splitlines()) for t, price in NEW.items()), True)
    check("and says it was a dry run", "Nothing was written." in out, True)

    out, _ = switch("--apply")
    after = everything()
    check("the switch gives each listing its new price", {t: listing(t) for t in NEW}, {t: (p, "PRICING-3") for t, p in NEW.items()})
    check("nobody's holdings are up or down by more or less than before", gains(), gained)
    check("a sold-out holding keeps its old average", average(SELLER, "o/slow"), 100)
    check("cash, trades, calls and past readings stay the same",
          [after[t] == before[t] for t in ("users", "transactions", "calls", "price_history")], [True] * 4)
    ratios = query("SELECT ticker, old_price, new_price, round(new_price / old_price, 8) = round(ratio, 8), to_version FROM price_adjustments ORDER BY 1")
    check("each listing's ratio is on record", [(t, str(new), same, v) for t, _, new, same, v in ratios],
          [(t, p, True, "PRICING-3") for t, p in sorted(NEW.items())])
    check("a listing with too few readings waits for the next pass", listing("o/just-listed")[1], "PRICING-2")
    check("and the script says so", "o/just-listed has less than a week of readings. The next pricing pass moves it." in out, True)
    check("a delisted one with too few stays as it is", listing("o/gone")[1], "PRICING-2")
    check("so does one from another formula", listing("o/ancient")[1], None)

    switch("--apply")
    check("running it again changes nothing", everything(), after)


def github(**stars):
    """stands in for worker.github_get, with each repo's numbers unchanged apart from its stars."""
    class Answer:
        status_code, headers = 200, {}

        def __init__(self, body):
            self.body = body

        def json(self):
            return self.body

    def get(url, params=None):
        if url == worker.GITHUB_SEARCH_URL:
            return Answer({"items": []})
        name = url.removeprefix("https://api.github.com/repos/")
        if name.endswith("/pulls"):
            return Answer([{}])
        count, = query("SELECT raw_stars FROM repositories WHERE ticker = %s", (name,))[0]
        return Answer({
            "full_name": name, "node_id": f"R_{name}", "stargazers_count": stars.get(name.split("/")[1], count),
            "forks_count": 100, "subscribers_count": 50, "open_issues_count": 11,
            "pushed_at": "2026-12-01T00:00:00Z", "created_at": "2024-01-01T00:00:00Z",
        })
    return get


def run_pass(**stars):
    worker.github_get = github(**stars)
    worker.time.sleep = lambda seconds: None
    worker.run_ingestion_pipeline()


def entry_against(ticker):
    """the holder's average price over the price the listing had before the switch, scaled by the
    ratio on record. it stays the same however the switch happens."""
    ratio, = query("SELECT ratio FROM price_adjustments WHERE ticker = %s AND to_version = 'PRICING-3'", (ticker,))[0]
    return round(float(average(HOLDER, ticker) / ratio), 6)


def test_passes():
    set_up()
    run_pass()
    check("a pass on its own moves every active listing", {v for _, v in map(listing, [*NEW, "o/just-listed"])}, {"PRICING-3"})
    check("and scales entry prices by the ratio on record",
          [entry_against(t) for t in ("o/fast", "o/quiet", "o/just-listed")], [FAST_AVERAGE, 60, 11])
    after = everything()
    switch("--apply")
    changed = [t for t in TABLES if everything()[t] != after[t]]
    check("the script has nothing left to do after it", (changed, listing("o/gone")[1]), ([], "PRICING-3"))

    # the ratio comes from the numbers the old price was worked out with, not the ones just read
    set_up()
    run_pass(fast=26000)
    check("a price that moves in the same pass counts as a gain",
          (entry_against("o/fast"), str(query("SELECT new_price FROM price_adjustments WHERE ticker = 'o/fast'")[0][0])),
          (FAST_AVERAGE, NEW["o/fast"]))

    set_up()
    switch("--apply")
    held = average(HOLDER, "o/fast")
    run_pass(fast=26000)
    check("a pass after the switch doesn't scale anything again", average(HOLDER, "o/fast"), held)


def test_older_worker():
    set_up()
    switch("--apply")
    after = everything()
    try:
        query("UPDATE repositories SET current_price = 1, pricing_version = 'PRICING-2' WHERE ticker = 'o/fast'")
        error = None
    except psycopg2.Error as e:
        error = str(e).splitlines()[0]
    check("an older worker can't put its price on a listing that has moved", error,
          "o/fast is priced with PRICING-3 and can't take a PRICING-2 price")
    check("and nothing changes when it tries", everything(), after)
    query("UPDATE repositories SET current_price = 9, pricing_version = 'PRICING-2' WHERE ticker = 'o/just-listed'")
    check("it can still price one that hasn't", listing("o/just-listed"), ("9.00", "PRICING-2"))


def test_trade_in_progress():
    """a buy that has read the old price finishes first, and then its average is scaled too."""
    set_up()
    old = Decimal(listing("o/quiet")[0])
    buyer = psycopg2.connect(**connection)
    cursor = buyer.cursor()
    cursor.execute("SELECT current_price FROM repositories WHERE ticker = 'o/quiet' FOR SHARE")
    script = threading.Thread(target=switch, args=("--apply",))
    script.start()
    while not query("""SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'"""):
        time.sleep(0.02)
    cursor.execute("INSERT INTO portfolios (user_id, ticker, shares, average_price) VALUES (%s, 'o/quiet', 5, %s)", (CALLER, old))
    buyer.commit()
    buyer.close()
    script.join()
    check("a buy that was already filling is scaled with the rest", gains()[(CALLER, "o/quiet")], 0)


def test_back():
    set_up()
    before = everything()
    held = {t: average(HOLDER, t) for t in ("o/fast", "o/quiet")}
    old = {t: listing(t) for t in NEW}
    switch("--apply")
    switched, gained = everything(), gains()

    switch("--back")
    check("a dry run of going back changes nothing", everything(), switched)
    switch("--back", "--apply")
    check("going back restores the older prices", {t: listing(t) for t in NEW}, old)
    check("and entry prices", [abs(average(HOLDER, t) - price) < Decimal("1e-9") for t, price in held.items()], [True, True])
    check("with every holding up or down by as much as before", gains(), gained)
    after = everything()
    check("without touching cash, trades or calls", [after[t] == before[t] for t in ("users", "transactions", "calls")], [True] * 3)
    switch("--back", "--apply")
    check("going back again changes nothing", everything(), after)

    switch("--apply")
    check("and the switch can be made again", ({t: listing(t)[0] for t in NEW}, gains()), (NEW, gained))

    # a listing first listed under PRICING-3 has the numbers PRICING-2 needs too
    add_listing("o/newer", 5000, week_ago=4000, version="PRICING-3", priced_minutes=1)
    before = everything()
    _, stopped = switch("--back", "--apply")
    check("it won't go back while a pass may be running", (stopped or "").endswith("Nothing was changed."), True)
    check("and leaves everything as it was", everything(), before)


def test_ledger_replay():
    """migration 011 works out averages from trades. run again after the switch, it agrees."""
    set_up()
    query("""INSERT INTO price_adjustments (ticker, switched_at, to_version, old_price, new_price, ratio)
             VALUES ('o/fast', %s, 'PRICING-2', 1, 1, 1)""", (NOW - timedelta(days=60),))
    switch("--apply")
    held = average(HOLDER, "o/fast")
    query((ROOT / "migrations/011_account_totals.sql").read_text())
    check("averages worked out again from trades match the scaled ones", abs(average(HOLDER, "o/fast") - held) < Decimal("1e-6"), True)


server = local_server()

with test_database(server) as (connection, query):
    worker.DATABASE_URL = make_dsn(**worker_login(server, connection))
    worker.logger.setLevel("ERROR")
    test_switch()
    test_passes()
    test_older_worker()
    test_trade_in_progress()
    test_back()
    test_ledger_replay()

if failures:
    print(f"\n{failures} switch check(s) FAILED")
    sys.exit(1)
print("\nAll switch checks pass.")
