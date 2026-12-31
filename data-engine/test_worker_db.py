"""runs whole worker passes against a real postgres and checks what they write when the database
connection drops partway, when a listing's name passes to another repo, when a batch fails, and
when an inactive listing's repo comes back, that thinning older prices can't get in the way, and which
servers the worker agrees to sign in to. it connects through a small proxy that can cut it off at a
chosen moment. github is stubbed. plain python, exits non-zero on failure.
local_postgres.py sets up the database.
"""

import os
import select
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
from contextlib import suppress
from datetime import datetime, timedelta, timezone
from pathlib import Path

import psycopg2
from psycopg2.extensions import make_dsn

from github_stub import Response, batch_answer, pulls_answer
from local_postgres import local_server, test_database, worker_login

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


class Pooler:
    """stands in for supabase's pooler: it agrees to tls with a certificate made for the test, then
    passes what's inside on to postgres. `startups` counts the clients that went on to say who they are."""

    NAME = "pooler.example.test"

    def __init__(self, address, folder):
        self.address = address
        self.startups = 0
        self.certificate = Path(folder) / "cert.pem"
        key = Path(folder) / "key.pem"
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2",
                        "-subj", f"/CN={self.NAME}", "-addext", f"subjectAltName=DNS:{self.NAME}",
                        "-keyout", key, "-out", self.certificate], check=True, capture_output=True)
        self.context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        self.context.load_cert_chain(self.certificate, key)
        self.listener = socket.create_server(("127.0.0.1", 0))
        self.port = self.listener.getsockname()[1]
        threading.Thread(target=self.accept, daemon=True).start()

    def accept(self):
        while True:
            threading.Thread(target=self.relay, args=(self.listener.accept()[0],), daemon=True).start()

    def relay(self, client):
        with client, suppress(OSError):
            client.recv(8)  # the request for tls
            client.sendall(b"S")
            with self.context.wrap_socket(client, server_side=True) as inside:
                hello = inside.recv(65536)
                if not hello:
                    return
                self.startups += 1
                with socket.create_connection(self.address) as server:
                    server.sendall(hello)
                    threading.Thread(target=self.pass_on, args=(server, inside), daemon=True).start()
                    self.pass_on(inside, server)

    @staticmethod
    def pass_on(source, target):
        with suppress(OSError):
            while data := source.recv(65536):
                target.sendall(data)


def repo(name, node_id, stars=0, days_old=None, **more):
    """github's answer for a repo. without a creation date nothing says it was growing before it
    was listed, so it's priced at $4.50 with no stars, and 1,000 add $0.90."""
    created = days_old and (datetime.now(timezone.utc) - timedelta(days=days_old)).strftime("%Y-%m-%dT%H:%M:%SZ")
    return {"full_name": name, "node_id": node_id, "stargazers_count": stars, "created_at": created, **more}


class GitHub:
    """stands in for github. `found` is what the first category's search returns, and `during` has
    functions to call while a repo is being read. `read` has the repos that were read one at a time,
    or by a batch that gave their numbers. a batch with a repo in `broken` fails, and the
    single-repo endpoint gives `refused` for the ones in it."""

    def __init__(self, *repos, found=(), during=None, broken=(), refused=None):
        self.repos = {r["full_name"]: r for r in repos}
        self.found = list(found)
        self.during = during or {}
        self.broken = broken
        self.refused = refused or {}
        self.read = []
        self.batches = []

    def get(self, url, params=None):
        if url == worker.GITHUB_SEARCH_URL:
            first = next(iter(worker.CATEGORIES.values()))
            return Response(200, {"items": self.found if params["q"] == first else []})
        name = url.removeprefix("https://api.github.com/repos/")
        if name.endswith("/pulls"):
            return pulls_answer(self.repos[name.removesuffix("/pulls")])
        self.read.append(name)
        if name in self.during:
            self.during[name]()
        if name in self.refused:
            return self.refused[name]
        return Response(200, self.repos[name]) if name in self.repos else Response(404, None)

    def batch(self, method, url, json, **options):
        names = [f"{json['variables'][f'owner{i}']}/{json['variables'][f'name{i}']}"
                 for i in range(len(json["variables"]) // 2)]
        self.batches.append(names)
        for name in names:
            if name in self.during:
                self.during[name]()
        if set(names) & set(self.broken):
            return Response(502)
        answer = batch_answer(json["variables"], self.answer)
        self.read += [name for i, name in enumerate(names) if answer.body["data"][f"r{i}"]]
        return answer

    def answer(self, name):
        """a repo that's private or blocked looks the same to a batch as one that's gone."""
        return None if name in self.refused else self.repos.get(name)


def run_pass(github):
    """one full pass. returns the error that ended it, or None, and how long it waited in all."""
    waits = []
    worker.github_get, worker.github_request = github.get, github.batch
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


def test_batches():
    """every kind of repo in one pass, with batches and without."""
    numbers = {"forks_count": 80, "subscribers_count": 33, "open_issues_count": 60, "prs": 21, "days_old": 900,
               "pushed_at": "2026-12-01T00:00:00Z", "stars": 9000}
    block = {"message": "Repository access blocked", "block": {"reason": "dmca"}}
    repos = [
        repo("o/plain", "R_plain", **numbers),
        repo("o/new-name", "R_renamed", **numbers),
        repo("o/someone-else", "R_else", **numbers),
        repo("o/no-issues", "R_no-issues", **numbers, has_issues=False),
        repo("o/no-pulls", "R_no-pulls", **numbers, has_pull_requests=False),
        repo("o/empty", "R_empty", days_old=2, pushed_at=None),
        repo("o/own-private", "R_own-private", **numbers, private=True),
        repo("o/unreadable", "R_unreadable", **numbers),
    ]
    refused = {"o/dmca": Response(451, block), "o/blocked": Response(403, block),
               "o/unreadable": Response(403, {"message": "Forbidden"})}

    def one_pass(token):
        list_repos(*((f"o/{name}", f"R_{name}") for name in (
            "plain", "renamed", "replaced", "no-issues", "no-pulls", "empty", "deleted", "own-private", "dmca",
            "blocked", "unreadable")))
        github = GitHub(*repos, refused=refused)
        github.repos["o/renamed"], github.repos["o/replaced"] = github.repos["o/new-name"], github.repos["o/someone-else"]
        worker.GITHUB_TOKEN = token
        error, _ = run_pass(github)
        worker.GITHUB_TOKEN = "stubbed"
        rows = {ticker: rest for ticker, *rest in query(
            """SELECT r.ticker, is_active, github_name, github_node_id, current_price, raw_stars, raw_forks,
                      raw_watchers, raw_open_issues, raw_open_prs, stars_day_ago, stars_week_ago, pushed_at,
                      repo_created_at, category, source, pricing_version,
                      ARRAY(SELECT h.price || ' at ' || h.stars FROM price_history h WHERE h.ticker = r.ticker)
               FROM repositories r"""
        )}
        return error, rows, github

    error, rows, github = one_pass("stubbed")
    alone_error, alone_rows, alone = one_pass(None)
    check("a pass comes to the same with batches and without", (error, rows), (alone_error, alone_rows))
    check("and only one of them uses batches", (len(github.batches), len(alone.batches)), (1, 0))
    check("the numbers are the ones on github", rows["o/plain"][4:9], [9000, 80, 33, 39, 21])
    check("with issues off, the ones left open still count", rows["o/no-issues"][7:9], [39, 21])
    check("with pull requests off, they count as issues", rows["o/no-pulls"][7:9], [60, 0])
    check("deleted, private, blocked and replaced repos come off the board, and nothing else does",
          {ticker for ticker, row in rows.items() if not row[0]},
          {"o/deleted", "o/own-private", "o/dmca", "o/blocked", "o/replaced"})
    check("one that github refuses for another reason keeps its price", (rows["o/unreadable"][0], str(rows["o/unreadable"][3])),
          (True, "1.00"))


def test_failed_batch():
    worker.BATCH_SIZE = 2
    github = four_repos(broken=["o/c"])
    error, _ = run_pass(github)
    check("when a batch fails, everything is still priced once", (error, prices()), (None, ONCE))
    check("the ones after it one at a time", (github.batches, github.read), ([["o/a", "o/b"], ["o/c", "o/d"]], NAMES))

    github = four_repos(broken=["o/a"])
    run_pass(github)
    check("without trying another batch", (github.batches, prices()), ([["o/a", "o/b"]], ONCE))

    down = Response(500)
    error, _ = run_pass(four_repos(broken=["o/c"], refused={"o/c": down, "o/d": down}))
    check("and if that fails too, what was read is kept", (error, prices()),
          (None, {**ONCE, "o/c": ("1.00", []), "o/d": ("1.00", [])}))
    check("and the rest stay on the board", query("SELECT count(*) FROM repositories WHERE is_active"), [(4,)])

    started = datetime.now(timezone.utc)
    second = []
    run_pass(four_repos(during={"o/c": lambda: second.append(datetime.now(timezone.utc))}))
    times = dict(query("SELECT ticker, priced_at FROM repositories"))
    check("a batch is priced as of when it was read",
          started < times["o/a"] == times["o/b"] < second[0] < times["o/c"] == times["o/d"], True)

    github = four_repos(during={"o/c": lambda: proxy.cut_at(b"UPDATE", down=True)})
    error, _ = run_pass(github)
    proxy.down = False
    check("a run cut off in the second batch keeps the first", (type(error).__name__, prices()),
          ("DatabaseUnavailable", {**ONCE, "o/c": ("1.00", []), "o/d": ("1.00", [])}))
    worker.BATCH_SIZE = 25


def test_inactive():
    user = "00000000-0000-0000-0000-000000000001"

    def gone(ticker, days, checked_hours):
        """makes a listing inactive: last priced this long ago, and last looked for this long ago."""
        query("""UPDATE repositories SET is_active = FALSE, priced_at = now() - %s * interval '1 day',
                                         updated_at = now() - %s * interval '1 hour' WHERE ticker = %s""",
              (days, checked_hours, ticker))

    def looked_for(github):
        """the listings a pass read."""
        return sorted(name for batch in github.batches for name in batch)

    def active():
        return [ticker for ticker, in query("SELECT ticker FROM repositories WHERE is_active ORDER BY ticker")]

    names = ["o/active", "o/due", "o/held", "o/just-gone", "o/open-call", "o/resting", "o/sold", "o/unreadable"]
    list_repos(*((name, f"R_{name}") for name in names))
    query("INSERT INTO auth.users (id) VALUES (%s)", (user,))
    query("""INSERT INTO portfolios (user_id, ticker, shares, average_price)
             VALUES (%s, 'o/held', 3, 2.00), (%s, 'o/sold', 0, 2.00)""", (user, user))
    query("""INSERT INTO calls (user_id, ticker, target_stars, stake, deadline)
             VALUES (%s, 'o/open-call', 10, 1, now() + interval '1 day')""", (user,))
    for ticker, days, hours in (("o/due", 9, 23), ("o/held", 9, 1), ("o/just-gone", 0.9, 1), ("o/open-call", 9, 1),
                                ("o/resting", 9, 21), ("o/sold", 9, 21), ("o/unreadable", 9, 23)):
        gone(ticker, days, hours)

    checked = ["o/active", "o/due", "o/held", "o/just-gone", "o/open-call", "o/unreadable"]
    github = GitHub(repo("o/active", "R_o/active"), refused={"o/unreadable": Response(403)})
    run_pass(github)
    check("an inactive listing rests for a day, unless it just went, is held or has a call", looked_for(github), checked)
    checked.remove("o/due")
    github = GitHub(repo("o/active", "R_o/active"), refused={"o/unreadable": Response(403)})
    run_pass(github)
    check("the next pass leaves out what was looked for, but not what it couldn't read", looked_for(github), checked)
    check("and only the active one is on the board", active(), ["o/active"])

    query("UPDATE repositories SET updated_at = now() - interval '22 hours 5 minutes' WHERE ticker IN ('o/due', 'o/sold')")
    query("UPDATE repositories SET pricing_version = 'PRICING-2' WHERE ticker = 'o/held'")
    run_pass(GitHub(*(repo(name, f"R_{name}") for name in names)))
    check("a repo that's public again is back within the day", active(), [n for n in names if n != "o/resting"])
    price, average = query("""SELECT r.current_price, p.average_price FROM repositories r JOIN portfolios p USING (ticker)
                              WHERE r.ticker = 'o/held'""")[0]
    check("and someone holding it is up or down by as much as before", (str(price), float(average)), ("4.50", 9.0))

    # what a search finds, when its listing isn't due
    listed = (("o/back", "R_back"), ("o/no-id", None), ("o/taken", "R_first"), ("o/quiet", "R_quiet"))
    list_repos(*listed)
    query("UPDATE repositories SET source = 'user'")
    for ticker, _ in listed:
        gone(ticker, 9, 1)
    back, no_id, first = repo("o/moved", "R_back"), repo("o/no-id", "R_no-id"), repo("o/first", "R_first")
    big = repo("O/Taken", "R_big", stars=10000)
    github = GitHub(big, no_id, first, back, found=[back, big, no_id, first])
    github.repos["o/back"], github.repos["o/taken"] = back, big
    run_pass(github)
    rows = query("SELECT ticker, github_node_id, is_active, source, raw_stars FROM repositories ORDER BY ticker")
    check("a search that finds a resting listing's repo or name gets it checked", rows, [
        ("o/back", "R_back", True, "worker", 0),     # public again under a new name: priced and promoted
        ("o/first", "R_first", True, "worker", 0),   # lost its name to a bigger repo: listed under the new one
        ("o/no-id", "R_no-id", True, "worker", 0),   # public again, and it never had an id
        ("o/quiet", "R_quiet", False, "user", 1),    # not in the search, so not looked for
        ("o/taken", "R_first", False, "user", 1),    # the bigger repo isn't priced or promoted here
    ])
    check("and each is priced once", query("SELECT ticker, count(*) FROM price_history GROUP BY 1 ORDER BY 1"),
          [("o/back", 1), ("o/first", 1), ("o/no-id", 1)])
    check("the one that isn't in it isn't read", "o/quiet" in looked_for(github), False)


def add_old_prices(where="TRUE"):
    """gives listings a price for every hour of the day 95 days ago, and ten from today."""
    query(f"""INSERT INTO price_history (ticker, price, stars, pricing_version, created_at)
              SELECT ticker, 1, 1, 'PRICING-3', at FROM repositories, (
                  SELECT now()::date - 95 + h * interval '1 hour' AS at FROM generate_series(0, 23) AS h
                  UNION ALL SELECT now() - h * interval '1 minute' FROM generate_series(1, 10) AS h) times
              WHERE {where}""")


def old_prices():
    """how many prices from 95 days ago each listing has."""
    return dict(query("SELECT ticker, count(*) FROM price_history WHERE created_at < now() - interval '90 days' GROUP BY 1"))


def thin_all():
    """a day of thinning, without the rest of the passes."""
    db = worker.Database()
    for hour in range(24):
        worker.thin_history(db, datetime(2027, 1, 1, hour, tzinfo=timezone.utc))
    db.close()


def test_thinning():
    names = [f"o/{i:02}" for i in range(50)]

    def one_pass(before_it=lambda: None):
        """the error that ended a pass, whether it priced every listing, and which ones it thinned."""
        list_repos(*((name, f"R_{name}") for name in names))
        add_old_prices()
        before_it()
        hours = [datetime.now(timezone.utc).hour]
        error, _ = run_pass(GitHub(*(repo(name, f"R_{name}") for name in names)))
        hours.append(datetime.now(timezone.utc).hour)
        thinned = [name for name, count in sorted(old_prices().items()) if count == 1]
        its_share = thinned in [names[hour::24] for hour in hours]
        return error, {price for price, _ in prices().values()} == {"4.50"}, "its share" if its_share else thinned

    check("a pass thins its share of the listings", one_pass(), (None, True, "its share"))
    thin_all()
    check("and in a day every listing gets its turn", old_prices(), {name: 1 for name in names})

    check("a listing that was thinned unheard isn't a problem",
          one_pass(lambda: proxy.cut_at(b"DELETE FROM price_history", after=True)), (None, True, "its share"))
    check("a pass that loses the database when it starts to thin keeps its prices",
          one_pass(lambda: proxy.cut_at(b"DELETE FROM price_history", down=True)), (None, True, []))
    proxy.down = False
    statement, worker.THIN_LISTING = worker.THIN_LISTING, "SELECT 1 / 0"
    check("so does one where thinning fails for another reason", one_pass(), (None, True, []))
    worker.THIN_LISTING = statement


def test_thinning_locks():
    list_repos(("o/a", "R_o/a"))
    add_old_prices()
    other = psycopg2.connect(**connection)
    with other.cursor() as cursor:
        # a demo account's removal locks the prices of the listings it takes down
        cursor.execute("DELETE FROM price_history WHERE created_at < now()::date - 95 + interval '5.5 hours'")
        started = datetime.now()
        thin_all()
        waited = datetime.now() - started
        check("prices that something else has locked are passed over, without a wait",
              (old_prices(), waited < timedelta(seconds=1.5)), ({"o/a": 7}, True))
        other.rollback()
        thin_all()
        check("and go the next time", old_prices(), {"o/a": 1})

        list_repos(("o/a", "R_o/a"))
        add_old_prices()
        worker.thin_listing(cursor, "o/a")
        error, waited = run_pass(GitHub(repo("o/a", "R_o/a")))
        check("a pass doesn't wait for thinning that isn't done", (error, waited, prices()["o/a"][0]), (None, 0, "4.50"))
        thin_all()
        other.commit()
        check("and two at once leave the last price of the day", old_prices(), {"o/a": 1})
    other.close()


def test_thinned_listing_comes_back():
    """a listing that's still on the older formula when it's back after months is moved by the star
    counts from then."""
    user = "00000000-0000-0000-0000-000000000002"
    query("INSERT INTO auth.users (id) VALUES (%s)", (user,))

    def back(thin):
        list_repos(("o/back", "R_back"))
        query("TRUNCATE portfolios, price_adjustments")
        query("INSERT INTO portfolios (user_id, ticker, shares, average_price) VALUES (%s, 'o/back', 3, 20)", (user,))
        # about 20 stars an hour for 20 days, up to 95 days ago
        query("""UPDATE repositories SET is_active = FALSE, updated_at = now() - interval '2 days', current_price = 25,
                        raw_stars = 20000, pricing_version = 'PRICING-2', repo_created_at = now() - interval '300 days',
                        priced_at = now()::date - 95 + interval '13.5 hours'""")
        query("""INSERT INTO price_history (ticker, price, stars, pricing_version, created_at)
                 SELECT ticker, 25, 20000 - h * 20 - mod(h, 5) * 40, 'PRICING-2', priced_at - h * interval '1 hour'
                 FROM repositories, generate_series(0, 480) AS h""")
        if thin:
            thin_all()
        rows = query("SELECT count(*) FROM price_history")[0][0]
        run_pass(GitHub(repo("o/back", "R_back", stars=20500, days_old=300)))
        return rows, query("""SELECT r.current_price, r.stars_day_ago, r.stars_week_ago, p.average_price, a.new_price, a.ratio
                              FROM repositories r JOIN portfolios p USING (ticker) JOIN price_adjustments a USING (ticker)""")

    (every_row, expected), (fewer_rows, got) = back(thin=False), back(thin=True)
    check("a thinned listing that comes back gets the same price, and so does its holder", (len(got), got), (1, expected))
    # the last 8 days are still hourly, and there's one from each of the 12 days before
    check("with more than half of its prices gone", (every_row, fewer_rows), (481, 8 * 24 + 1 + 12))


def test_database_down():
    worker.GITHUB_TOKEN = None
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


def test_certificate():
    address, roots = worker.DATABASE_URL, worker.SUPABASE_CA

    def connect(name=Pooler.NAME, trusted=roots, **settings):
        """what the worker gets from the pooler at `name`: an answer, or the reason it didn't connect."""
        worker.DATABASE_URL = make_dsn(**{**login, "host": name, "hostaddr": "127.0.0.1", "port": pooler.port,
                                          **settings})
        worker.SUPABASE_CA, pooler.startups = trusted, 0
        try:
            with worker.get_db_connection() as conn, conn.cursor() as cursor:
                cursor.execute("SELECT 'connected'")
                return cursor.fetchone()[0]
        except psycopg2.OperationalError as e:
            reasons = ("certificate verify failed", "does not match host name", "root certificate file")
            return next((reason for reason in reasons if reason in str(e)), str(e)), pooler.startups

    with tempfile.TemporaryDirectory() as folder:
        pooler = Pooler((server["hostaddr"], int(server["port"])), folder)
        refused = ("certificate verify failed", 0)
        check("a certificate that isn't from supabase is refused before the worker says who it is", connect(), refused)
        check("and the address can't turn that off",
              [connect(sslmode=mode) for mode in ("disable", "prefer", "require")], [refused] * 3)
        check("a trusted one works for the name on it", connect(trusted=pooler.certificate), "connected")
        check("and no other", connect("other.example.test", pooler.certificate), ("does not match host name", 0))
        check("without the root certificates nothing connects", connect(trusted=Path(folder) / "none"),
              ("root certificate file", 0))

    worker.DATABASE_URL, worker.SUPABASE_CA = make_dsn(**login), roots
    with worker.get_db_connection() as conn, conn.cursor() as cursor:
        cursor.execute("SELECT 'connected'")
        check("a database on this computer works without tls", cursor.fetchone()[0], "connected")
    worker.DATABASE_URL = address


server = local_server()
proxy = Proxy((server["hostaddr"], int(server["port"])))
with test_database(server) as (connection, query):
    # without ssl, so the proxy can read what the worker sends
    login = worker_login(server, connection)
    worker.DATABASE_URL = make_dsn(**{**login, "hostaddr": "127.0.0.1", "port": proxy.port,
                                      "sslmode": "disable", "gssencmode": "disable"})
    for token in ("stubbed", None):
        worker.GITHUB_TOKEN = token
        print(f"\n{'one at a time' if token is None else 'in batches'}:")
        test_known_listings()
        test_new_listings()
        test_growth()
        test_names()
    worker.GITHUB_TOKEN = "stubbed"
    print("\nboth:")
    test_certificate()
    test_batches()
    test_failed_batch()
    test_inactive()
    test_thinning()
    test_thinning_locks()
    test_thinned_listing_comes_back()
    test_database_down()

if failures:
    print(f"\n{failures} worker database check(s) FAILED")
    sys.exit(1)
print("\nAll worker database checks pass.")
