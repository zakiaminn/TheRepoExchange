"""moves listings from PRICING-2 to PRICING-3 without giving anyone a gain or a loss, or back.

  python switch_pricing.py                  prints what the switch would change, and writes nothing
  python switch_pricing.py --apply          makes the switch
  python switch_pricing.py --back           prints what going back would change
  python switch_pricing.py --back --apply   goes back

each listing is priced with the new formula from the numbers its current price came from. in the
same transaction the average price of everyone holding it is scaled by new price / old price, so
the percentage they're up or down stays the same. the ratio goes in price_adjustments, which the
charts scale older prices by. trades, and what past sales cost, aren't touched.

a listing's pricing_version says whether it has moved, so running this again only picks up what's
left. an order waits for the listing it's for, and then fills at the new price or is refused
because the price changed. the worker moves any listing it finds on PRICING-2 the same way before
pricing it, so a pass can land before, during or after this.

going live: migration 012, then the ledger, the site and the worker that use PRICING-3, then this.
going back: put the older worker back on main, wait until no pass is running, run this with --back,
then put the older ledger and site back.
"""

import math
import sys
from datetime import datetime, timedelta, timezone
from decimal import Decimal

from pricing import PRICING_VERSION, compute_price, size_value
from readings import past_counts

OLD_VERSION = "PRICING-2"
RESTORED = "PRICING-2-restored"   # to_version in price_adjustments when a listing goes back
PASS_GAP = timedelta(minutes=3)   # a running pass prices a listing more often than this

COLUMNS = ("current_price", "raw_stars", "raw_forks", "raw_watchers", "raw_open_issues", "raw_open_prs",
           "pushed_at", "priced_at", "repo_created_at", "pricing_version")


def pricing_2(row):
    """the PRICING-2 price: the size of a repo, falling to 70% of it over a year without a push."""
    recency = 1.0
    if row["pushed_at"]:
        days = (row["priced_at"] - row["pushed_at"]).days
        recency = 1.0 if days <= 30 else 0.70 if days >= 365 else 1.0 - 0.30 * (days - 30) / (365 - 30)
    price = totals(row, size_value) * recency
    return math.floor(max(1.0, price) * 100 + 0.5) / 100


def totals(row, formula, *more):
    """calls a formula with the numbers on a listing."""
    return formula(row["raw_stars"], row["raw_forks"], row["raw_watchers"],
                   row["raw_open_issues"], row["raw_open_prs"], *more)


def plan(cursor, ticker, back=False, created=None, lock=False, now=False):
    """what moving a listing to the other formula changes. None if it isn't on the formula it
    would move from. a listing with less than a week of readings needs the day its repo was
    created. without it `new` is None, or with `now` it's priced as a repo that isn't growing."""
    cursor.execute(f"SELECT {', '.join(COLUMNS)} FROM repositories WHERE ticker = %s{' FOR UPDATE' if lock else ''}",
                   (ticker,))
    found = cursor.fetchone()
    row = dict(zip(COLUMNS, found)) if found else None
    if row is None or row["pricing_version"] != (PRICING_VERSION if back else OLD_VERSION):
        return None

    created = row["repo_created_at"] or created
    day = week = new = None
    if back:
        new = pricing_2(row)
    elif row["priced_at"]:
        day, week = past_counts(cursor, ticker, row["priced_at"], row["raw_stars"], created)
        if now or (day is not None and week is not None):
            new = totals(row, compute_price, day, week)
    return {
        "ticker": ticker, "old": row["current_price"], "new": None if new is None else Decimal(f"{new:.2f}"),
        "day": day, "week": week, "created": created,
        # whether the older formula gives the price on record
        "reproduces": back or row["priced_at"] is None or Decimal(f"{pricing_2(row):.2f}") == row["current_price"],
    }


def switch_listing(cursor, ticker, back=False, created=None, now=False):
    """moves one listing and everyone holding it, inside the caller's transaction. returns the
    plan it carried out, or None if there was nothing to move."""
    p = plan(cursor, ticker, back, created, lock=True, now=now)
    if p is None or p["new"] is None:
        return p
    if back:
        cursor.execute("SET LOCAL trx.switching_back = 'on'")
        cursor.execute("UPDATE repositories SET current_price = %s, pricing_version = %s WHERE ticker = %s",
                       (p["new"], OLD_VERSION, ticker))
        cursor.execute("SET LOCAL trx.switching_back = 'off'")
    else:
        cursor.execute(
            """UPDATE repositories SET current_price = %s, pricing_version = %s, stars_day_ago = %s,
                                       stars_week_ago = %s, repo_created_at = %s WHERE ticker = %s""",
            (p["new"], PRICING_VERSION, p["day"], p["week"], p["created"], ticker))
    cursor.execute("UPDATE portfolios SET average_price = average_price * %s / %s WHERE ticker = %s AND shares > 0",
                   (p["new"], p["old"], ticker))
    cursor.execute(
        """INSERT INTO price_adjustments (ticker, switched_at, to_version, old_price, new_price, ratio)
           VALUES (%s, clock_timestamp(), %s, %s, %s, %s::numeric / %s)""",
        (ticker, RESTORED if back else PRICING_VERSION, p["old"], p["new"], p["new"], p["old"]))
    return p


def holders(cursor):
    """how many accounts hold each listing, and how many shares between them."""
    cursor.execute("SELECT ticker, count(*), sum(shares) FROM portfolios WHERE shares > 0 GROUP BY ticker")
    return {ticker: (accounts, shares) for ticker, accounts, shares in cursor.fetchall()}


def last_priced(cursor):
    cursor.execute("SELECT max(priced_at) FROM repositories")
    return cursor.fetchone()[0]


def listed(cursor):
    cursor.execute("SELECT ticker, pricing_version, is_active FROM repositories ORDER BY raw_stars DESC, ticker")
    return cursor.fetchall()


def main():
    from psycopg2 import errors, extensions
    import worker

    apply, back = "--apply" in sys.argv, "--back" in sys.argv
    unknown = set(sys.argv[1:]) - {"--apply", "--back"}
    if unknown:
        sys.exit(f"Unknown option: {' '.join(sorted(unknown))}")
    source, target = (PRICING_VERSION, OLD_VERSION) if back else (OLD_VERSION, PRICING_VERSION)
    print(f"{source} to {target} on {extensions.parse_dsn(worker.DATABASE_URL or '').get('host', 'no host')}\n")

    def move(ticker):
        """one listing in its own transaction, again if it deadlocked with a demo account's removal."""
        for attempt in range(5):
            try:
                return db.run(switch_listing, ticker, back)
            except errors.DeadlockDetected:
                if attempt == 4:
                    raise

    def look(cursor):
        cursor.execute("SET TRANSACTION READ ONLY")
        return listed(cursor), holders(cursor), last_priced(cursor)

    def look_at(cursor, ticker):
        cursor.execute("SET TRANSACTION READ ONLY")
        return plan(cursor, ticker, back)

    db = worker.Database()
    try:
        listings, held, priced = db.run(look)
        if apply and back and priced and datetime.now(timezone.utc) - priced < PASS_GAP:
            sys.exit(f"A listing was priced at {priced:%H:%M:%S} UTC, so a pricing pass may be running. "
                     "Wait until it has ended. Nothing was changed.")

        moved, waiting, odd, accounts, before, after = 0, [], [], 0, Decimal(0), Decimal(0)
        for ticker, version, active in listings:
            if version != source:
                continue
            p = move(ticker) if apply else db.run(look_at, ticker)
            if p is None:
                continue
            if p["new"] is None:
                waiting.append((ticker, active))
                continue
            n, shares = held.get(ticker, (0, 0))
            moved += 1
            accounts += n
            before += shares * p["old"]
            after += shares * p["new"]
            if not p["reproduces"]:
                odd.append(ticker)
            note = f"  {n} holding {shares} shares" if n else ""
            print(f"  {ticker:45} {p['old']:>9} -> {p['new']:>9}  x{p['new'] / p['old']:.4f}{note}")
    finally:
        db.close()

    done = "moved" if apply else "would move"
    print(f"\n{moved} listings {done} to {target}, with {accounts} holdings in them.")
    if accounts:
        print(f"Those holdings go from {before:,.2f} to {after:,.2f} in all. Entry prices move by the same ratios.")
    if odd:
        print(f"{OLD_VERSION} doesn't give the stored price of: {', '.join(odd)}. The stored one is used.")
    for ticker, active in waiting:
        print(f"  {ticker} has less than a week of readings. " + (
            "The next pricing pass moves it." if active else "It's delisted, so it stays as it is."))
    others = [t for t, v, _ in listings if v not in (source, target)]
    if others:
        print(f"Left alone, because they were priced with another formula: {', '.join(others)}")
    if not apply:
        print("\nNothing was written. Add --apply to do it.")


if __name__ == "__main__":
    main()
