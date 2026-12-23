"""runs whole worker passes against a real postgres and checks what they write when the database
connection drops partway, and when a listing's name passes to another repo. the worker connects
through a small proxy that can cut it off at a chosen moment. github is stubbed. plain python,
exits non-zero on failure.

TEST_DATABASE_URL picks the postgres server, and it has to be a local one. the tests create
their own database there and drop it at the end.
"""

import os
import select
import socket
import sys
import threading
import uuid
from contextlib import suppress
from datetime import datetime, timezone
from pathlib import Path

import psycopg2
from psycopg2.extensions import make_dsn, parse_dsn

# set before the import, so the worker can't pick up a database or a token from .env
os.environ["DATABASE_URL"] = ""
os.environ["GITHUB_TOKEN"] = "stubbed"
import worker  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
LOCAL_HOSTS = ("localhost", "127.0.0.1", "::1")

failures = 0


def check(name, got, expected):
    global failures
    if got == expected:
        print(f"ok    {name}")
    else:
        failures += 1
        print(f"FAIL  {name}\n      expected {expected!r}, got {got!r}")


def local_server(url):
    """the connection settings in a postgres url. exits unless it's for this machine."""
    server = parse_dsn(url)
    host = server.get("hostaddr") or server.get("host") or "no host"
    if host not in LOCAL_HOSTS or "service" in server:
        sys.exit(f"These tests only run against a local Postgres, and TEST_DATABASE_URL points at {host}.")
    # hostaddr is where it really connects, whatever the environment says
    return {**server, "hostaddr": "::1" if host == "::1" else "127.0.0.1", "port": server.get("port", "5432")}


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


def repo(name, node_id, stars=0):
    """github's answer for a repo. with no stars it's priced at $5.00, and 1,000 add $1.00."""
    return {
        "full_name": name, "node_id": node_id, "stargazers_count": stars, "created_at": "2020-01-01T00:00:00Z",
        "pushed_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }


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


def query(sql, params=None):
    with admin.cursor() as cursor:
        cursor.execute(sql, params)
        return cursor.fetchall() if cursor.description else None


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
ONCE = {name: ("5.00", ["5.00"]) for name in NAMES}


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
    listed = {"n/x": ("5.00", ["5.00"]), "n/y": ("6.00", ["6.00"])}

    list_repos()
    proxy.cut_at(b"INSERT INTO price_history")
    error, _ = run_pass(GitHub(*new, found=new))
    check("new repos cut off halfway are listed again, once", (error, prices()), (None, listed))

    list_repos()
    error, _ = run_pass(GitHub(*new, found=new, during={"n/y": lose_next_commit}))
    check("new repos whose commit went through unheard get one price", (error, prices()), (None, listed))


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
          {"o/name": ["R_small", True, "user", ["5.00 at 0"]]})

    github.repos["o/name"] = repo("o/renamed", "R_small", stars=1000)  # github follows the rename
    run_pass(github)
    check("a renamed repo is still priced", listings(),
          {"o/name": ["R_small", True, "user", ["5.00 at 0", "6.00 at 1000"]]})

    big = repo("o/name", "R_big", stars=10000)
    github.repos["o/name"], github.found = big, [big]
    run_pass(github)
    replaced = ["R_small", False, "user", ["5.00 at 0", "6.00 at 1000"]]
    check("a bigger repo that takes the name isn't priced or promoted", listings(), {"o/name": replaced})
    check("and the listing keeps its last price", prices()["o/name"][0], "6.00")

    small = repo("o/renamed", "R_small", stars=1000)
    github.repos["o/renamed"], github.found = small, [big, small]
    run_pass(github)
    check("the first repo can be listed again under its new name", listings(),
          {"o/name": replaced, "o/renamed": ["R_small", True, "worker", ["6.00 at 1000"]]})

    github.repos["o/name"], github.found = repo("o/name", "R_small", stars=2000), []
    run_pass(github)
    check("and its listing comes back if it gets the name back", listings()["o/name"],
          ["R_small", True, "user", ["5.00 at 0", "6.00 at 1000", "7.00 at 2000"]])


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


server = local_server(os.getenv("TEST_DATABASE_URL") or "postgres://postgres@localhost:55432/postgres")
database = f"trx_test_{uuid.uuid4().hex}"
proxy = Proxy((server["hostaddr"], int(server["port"])))
# without ssl, so the proxy can read what the worker sends
worker.DATABASE_URL = make_dsn(**{**server, "hostaddr": "127.0.0.1", "port": proxy.port,
                                  "dbname": database, "sslmode": "disable", "gssencmode": "disable"})

root = psycopg2.connect(**{**server, "dbname": "postgres"})
root.autocommit = True
root.cursor().execute(f"CREATE DATABASE {database} TEMPLATE template0")
admin = None
try:
    admin = psycopg2.connect(**{**server, "dbname": database})
    admin.autocommit = True
    for file in [ROOT / "ledger/integration/supabase.sql", *sorted((ROOT / "migrations").glob("*.sql"))]:
        query(file.read_text())

    test_known_listings()
    test_new_listings()
    test_names()
    test_database_down()
finally:
    if admin:
        admin.close()
    root.cursor().execute(f"DROP DATABASE {database} WITH (FORCE)")
    root.close()

if failures:
    print(f"\n{failures} worker database check(s) FAILED")
    sys.exit(1)
print("\nAll worker database checks pass.")
