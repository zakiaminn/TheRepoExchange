"""a throwaway database for the tests that need a real postgres. TEST_DATABASE_URL picks the server,
and it has to be a local one. the database is built from migrations/ and dropped at the end.
"""

import os
import sys
import uuid
from contextlib import contextmanager
from pathlib import Path

import psycopg2
from psycopg2.extensions import parse_dsn

ROOT = Path(__file__).resolve().parent.parent
LOCAL_HOSTS = ("localhost", "127.0.0.1", "::1")


def local_server():
    """the connection settings of the test server. exits unless it's on this machine."""
    server = parse_dsn(os.getenv("TEST_DATABASE_URL") or "postgres://postgres@localhost:55432/postgres")
    host = server.get("hostaddr") or server.get("host") or "no host"
    if host not in LOCAL_HOSTS or "service" in server:
        sys.exit(f"These tests only run against a local Postgres, and TEST_DATABASE_URL points at {host}.")
    # hostaddr is where it really connects, whatever the environment says
    return {**server, "hostaddr": "::1" if host == "::1" else "127.0.0.1", "port": server.get("port", "5432")}


@contextmanager
def test_database(server):
    """creates the database and gives its connection settings and a query() that commits."""
    database = f"trx_test_{uuid.uuid4().hex}"
    root = psycopg2.connect(**{**server, "dbname": "postgres"})
    root.autocommit = True
    root.cursor().execute(f"CREATE DATABASE {database} TEMPLATE template0")
    admin = None
    try:
        admin = psycopg2.connect(**{**server, "dbname": database})
        admin.autocommit = True

        def query(sql, params=None):
            with admin.cursor() as cursor:
                cursor.execute(sql, params)
                return cursor.fetchall() if cursor.description else None

        for file in [ROOT / "ledger/integration/supabase.sql", *sorted((ROOT / "migrations").glob("*.sql"))]:
            query(file.read_text())
        yield {**server, "dbname": database}, query
    finally:
        if admin:
            admin.close()
        root.cursor().execute(f"DROP DATABASE {database} WITH (FORCE)")
        root.close()
