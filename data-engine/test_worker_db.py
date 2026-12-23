"""runs whole worker passes against a real postgres and checks what they write when the database
connection drops partway, and when a listing's name passes to another repo. the worker connects
through a small proxy that can cut it off at a chosen moment. github is stubbed. plain python,
exits non-zero on failure. local_postgres.py sets up the database.
"""

import os
import select
import socket
import sys
import threading
from contextlib import suppress
from datetime import datetime, timedelta, timezone

from psycopg2.extensions import make_dsn

from local_postgres import local_server, test_database

# set before the import, so the worker can't pick up a database or a token from .env
os.environ["DATABASE_URL"] = ""
os.environ["GITHUB_TOKEN"] = "stubbed"
import worker  # noqa: E402
from pricing import compute_price  # noqa: E402

failures = 0


def check(name, got, expected):
    global failures
    if got == expected:
        print(f"ok    {name}")
    else:
        failures += 1
        print(f"FAIL  {name}\n      expected {expected!r}, got {got!r}")


class Proxy:
    """passes the worker's connection through to postgres. cut_at(text) drops the connection the
    next time the worker sends `text`: before postgres sees it, or with `after`, once postgres
    has done it but before the worker hears back. while `down` is set nothing gets through."""

    def __init__(self, address):
        self.address = address
        self.down = False
        self.cut = None
        self.listener = socket.create_server(("127.0.0.1", 0))
        self.port = self.listener.getsockname()[1]
        threading.Thread(target=self.accept, daemon=True).start()

    def cut_at(self, text, after=False, down=False):
        self.cut = (text, after, down)

    def accept(self):
        while True:
            client, _ = self.listener.accept()
            if self.down:
                client.close()
            else:
                threading.Thread(target=self.relay, args=(client,), daemon=True).start()

    def relay(self, client):
        with client, socket.create_connection(self.address) as server, suppress(ConnectionError):
            hide_answer = False
            while True:
                for sock in select.select([client, server], [], [])[0]:
                    data = sock.recv(65536)
                    if not data or (sock is server and hide_answer):
                        return
                    if sock is client and self.cut and self.cut[0] in data:
                        _, hide_answer, self.down = self.cut
                        self.cut = None
                        if not hide_answer:
                            return
                    (server if sock is client else client).sendall(data)


class Response:
    def __init__(self, status_code, body):
        self.status_code = status_code
        self.body = body
        self.headers = {}

    def json(self):
        return self.body


def repo(name, node_id, stars=0, days_old=None):
    """github's answer for a repo. without a creation date nothing says it was growing before it
    was listed, so it's priced at $4.50 with no stars, and 1,000 add $0.90."""
    created = days_old and (datetime.now(timezone.utc) - timedelta(days=days_old)).strftime("%Y-%m-%dT%H:%M:%SZ")
    return {"full_name": name, "node_id": node_id, "stargazers_count": stars, "created_at": created}


class GitHub:
    """stands in for worker.github_get. `found` is what the first category's search returns, and
    `during` has functions to call while a repo is being read."""

    def __init__(self, *repos, found=(), during=None):
        self.repos = {r["full_name"]: r for r in repos}
        self.found = list(found)
        self.during = during or {}
        self.read = []

    def __call__(self, url, params=None):
        if url == worker.GITHUB_SEARCH_URL:
            first = next(iter(worker.CATEGORIES.values()))
            return Response(200, {"items": self.found if params["q"] == first else []})
        name = url.removeprefix("https://api.github.com/repos/")
        if name.endswith("/pulls"):
            return Response(200, [])
        self.read.append(name)
        if name in self.during:
            self.during[name]()
        return Response(200, self.repos[name]) if name in self.repos else Response(404, None)


def run_pass(github):
    """one full pass. returns the error that ended it, or None, and how long it waited in all."""
    waits = []
    worker.github_get = github
    worker.time.sleep = waits.append
    try:
        worker.run_ingestion_pipeline()
    except Exception as e:
        return e, sum(waits)
    return None, sum(waits)


def list_repos(*rows):
    """empties the tables and lists these (ticker, node id) pairs at $1.00."""
    query("TRUNCATE repositories, price_history CASCADE")
    for ticker, node_id in rows:
        query(
            """INSERT INTO repositories (ticker, current_price, raw_stars, category, github_node_id)
               VALUES (%s, 1.00, 1, 'Rust and C++', %s)""",
            (ticker, node_id),
        )


def prices():
    """each listing's current price, and every price in its history."""
    return {ticker: (str(price), [str(p) for p in history]) for ticker, price, history in query(
        """SELECT r.ticker, r.current_price,
                  ARRAY(SELECT h.price FROM price_history h WHERE h.ticker = r.ticker ORDER BY h.created_at)
           FROM repositories r ORDER BY r.ticker"""
    )}


NAMES = ["o/a", "o/b", "o/c", "o/d"]
ONCE = {name: ("4.50", ["4.50"]) for name in NAMES}


def four_repos(**options):
    list_repos(*((name, f"R_{name}") for name in NAMES))
    return GitHub(*(repo(name, f"R_{name}") for name in NAMES), **options)


def kill_connections():
    """ends the worker's connection from postgres's side."""
    query("""SELECT pg_terminate_backend(pid) FROM pg_stat_activity
             WHERE datname = current_database() AND pid <> pg_backend_pid()""")


def lose_next_commit():
    """drops the connection once the next commit has gone through, before the worker hears."""
    proxy.cut_at(b"COMMIT", after=True)


def test_known_listings():
    error, _ = run_pass(four_repos())
    check("a pass prices every listing once", (error, prices()), (None, ONCE))

    error, _ = run_pass(four_repos(during={"o/b": kill_connections}))
    check("a connection postgres killed between listings is replaced", (error, prices()), (None, ONCE))

    github = four_repos()
    proxy.cut_at(b"INSERT INTO price_history")
    error, _ = run_pass(github)
    check("a listing cut off halfway is priced again, once", (error, prices()), (None, ONCE))
    check("and its numbers aren't fetched twice", github.read, NAMES)

    error, _ = run_pass(four_repos(during={"o/b": lose_next_commit}))
    check("a commit that went through unheard isn't recorded twice", (error, prices()), (None, ONCE))

    github = four_repos()
    github.repos["o/b"] = repo("o/b", "R_o/b", stars=2 ** 40)  # too big for the column
    error, _ = run_pass(github)
    check("an error about one listing skips only that one", (error, prices()),
          (None, {**ONCE, "o/b": ("1.00", [])}))


def test_new_listings():
    new = [repo("n/x", "R_x"), repo("n/y", "R_y", stars=1000)]
    listed = {"n/x": ("4.50", ["4.50"]), "n/y": ("5.40", ["5.40"])}

    list_repos()
    proxy.cut_at(b"INSERT INTO price_history")
    error, _ = run_pass(GitHub(*new, found=new))
    check("new repos cut off halfway are listed again, once", (error, prices()), (None, listed))

    list_repos()
    error, _ = run_pass(GitHub(*new, found=new, during={"n/y": lose_next_commit}))
    check("new repos whose commit went through unheard get one price", (error, prices()), (None, listed))


def numbers(ticker):
    """a listing's price and the star counts it was worked out with, and its last history point."""
    return query("""SELECT r.current_price::text, r.raw_stars, r.stars_day_ago, r.stars_week_ago, r.pricing_version,
                           (SELECT h.price::text FROM price_history h WHERE h.ticker = r.ticker
                            ORDER BY h.created_at DESC LIMIT 1)
                    FROM repositories r WHERE r.ticker = %s""", (ticker,))[0]


def test_growth():
    list_repos()
    new = repo("n/x", "R_x", stars=10000, days_old=100)
    run_pass(GitHub(new, found=[new]))
    # 10,000 stars in 100 days is 100 a day, so 700 in the last week and 7% a week
    grown = price_of(10000, 9900, 9300)
    check("a new repo is priced on its average pace so far", numbers("n/x"),
          (grown, 10000, 9900, 9300, "PRICING-3", grown))

    # readings from 8 days, 6 days and 25 hours ago, and nothing in between
    query("UPDATE repositories SET repo_created_at = now() - interval '100 days'")
    query("DELETE FROM price_history")
    query("""INSERT INTO price_history (ticker, price, stars, pricing_version, created_at)
             SELECT 'n/x', 1, stars, 'PRICING-3', now() - hours * interval '1 hour'
             FROM (VALUES (8 * 24, 9000), (6 * 24, 9200), (25, 9950), (2, 9990)) AS r (hours, stars)""")
    run_pass(GitHub(new))
    price = price_of(10000, 9950, 9100)
    check("then on its readings, with a line across a gap", numbers("n/x"),
          (price, 10000, 9950, 9100, "PRICING-3", price))

    fewer = repo("n/x", "R_x", stars=8000, days_old=100)
    run_pass(GitHub(fewer))
    price = price_of(8000, 8000, 8000)
    check("a repo that lost stars is priced as one that isn't growing", numbers("n/x")[0], price)


def price_of(stars, day_ago, week_ago):
    return f"{compute_price(stars, 0, 0, 0, 0, day_ago, week_ago):.2f}"


def test_names():
    def listings():
        """each listing's id, whether it's active, its source, and its price and star readings."""
        return {ticker: rest for ticker, *rest in query(
            """SELECT r.ticker, r.github_node_id, r.is_active, r.source,
                      ARRAY(SELECT h.price || ' at ' || h.stars FROM price_history h
                            WHERE h.ticker = r.ticker ORDER BY h.created_at)
               FROM repositories r ORDER BY r.ticker"""
        )}

    list_repos(("o/name", None))
    query("UPDATE repositories SET source = 'user'")
    github = GitHub(repo("o/name", "R_small"))
    run_pass(github)
    check("a listing with no id takes the first it sees", listings(),
          {"o/name": ["R_small", True, "user", ["4.50 at 0"]]})

    github.repos["o/name"] = repo("o/renamed", "R_small", stars=1000)  # github follows the rename
    run_pass(github)
    check("a renamed repo is still priced", listings(),
          {"o/name": ["R_small", True, "user", ["4.50 at 0", "5.40 at 1000"]]})

    big = repo("o/name", "R_big", stars=10000)
    github.repos["o/name"], github.found = big, [big]
    run_pass(github)
    replaced = ["R_small", False, "user", ["4.50 at 0", "5.40 at 1000"]]
    check("a bigger repo that takes the name isn't priced or promoted", listings(), {"o/name": replaced})
    check("and the listing keeps its last price", prices()["o/name"][0], "5.40")

    small = repo("o/renamed", "R_small", stars=1000)
    github.repos["o/renamed"], github.found = small, [big, small]
    run_pass(github)
    check("the first repo can be listed again under its new name", listings(),
          {"o/name": replaced, "o/renamed": ["R_small", True, "worker", ["5.40 at 1000"]]})

    github.repos["o/name"], github.found = repo("o/name", "R_small", stars=2000), []
    run_pass(github)
    check("and its listing comes back if it gets the name back", listings()["o/name"],
          ["R_small", True, "user", ["4.50 at 0", "5.40 at 1000", "6.30 at 2000"]])


def test_database_down():
    github = four_repos(during={"o/b": lambda: proxy.cut_at(b"UPDATE", down=True)})
    error, waited = run_pass(github)
    proxy.down = False
    check("a database that stays down ends the run with an error", (type(error).__name__, str(error)),
          ("DatabaseUnavailable", "The database couldn't be reached in 7 attempts, so this run stopped early."))
    check("after about two minutes of retries", 120 <= waited <= 140, True)
    check("without reading the rest from github", github.read, ["o/a", "o/b"])
    check("and what was priced before it is kept", prices(),
          {**ONCE, **{name: ("1.00", []) for name in NAMES[1:]}})

    proxy.down = True
    error, _ = run_pass(four_repos())
    proxy.down = False
    check("so does one that's down from the start", type(error).__name__, "DatabaseUnavailable")


server = local_server()
proxy = Proxy((server["hostaddr"], int(server["port"])))
with test_database(server) as (connection, query):
    # without ssl, so the proxy can read what the worker sends
    worker.DATABASE_URL = make_dsn(**{**connection, "hostaddr": "127.0.0.1", "port": proxy.port,
                                      "sslmode": "disable", "gssencmode": "disable"})
    test_known_listings()
    test_new_listings()
    test_growth()
    test_names()
    test_database_down()

if failures:
    print(f"\n{failures} worker database check(s) FAILED")
    sys.exit(1)
print("\nAll worker database checks pass.")
