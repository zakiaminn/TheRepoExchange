import base64
import os
import sys
import time
import random
import logging
import requests
import re
import psycopg2
from psycopg2.extensions import parse_dsn
from psycopg2.extras import execute_batch
from dotenv import load_dotenv
from datetime import datetime, timedelta, timezone
from pathlib import Path
from pricing import compute_price, past_stars, PRICING_VERSION
from readings import past_counts
from switch_pricing import switch_listing

# basic logging setup so we get timestamps and log levels instead of just print statements everywhere
logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s")
logger = logging.getLogger(__name__)

# pulls in whatever's in the .env file (DATABASE_URL, GITHUB_TOKEN) when running locally.
# on github actions these get set as real env vars instead, but load_dotenv() just
# no-ops if there's no .env file so it's safe either way
load_dotenv()

GITHUB_TOKEN = os.getenv("GITHUB_TOKEN")
DATABASE_URL = os.getenv("DATABASE_URL")
# supabase's own root certificates, in the file the ledger uses too
SUPABASE_CA = Path(__file__).resolve().parent.parent / "ledger" / "supabase-ca.crt"
LOCAL_HOSTS = ("localhost", "127.0.0.1", "::1")

# a repo counts as new for 30 days after it's created. after that it moves to "more repos"
NEW_REPO_DAYS = 30
NEW_REPOS = "New repos"
MORE_REPOS = "More repos"

# these are literally just github search queries. each key becomes a category on the
# board, and a new key shows up as a new category with no other code changes. {new_since} is
# filled in by search_query
CATEGORIES = {
    "Machine learning": "topic:machine-learning stars:>10000",
    "Rust and C++": "language:rust language:c++ stars:>20000",
    "TypeScript and JavaScript": "language:typescript language:javascript stars:>30000",
    NEW_REPOS: "created:>{new_since} stars:>500"
}

GITHUB_SEARCH_URL = "https://api.github.com/search/repositories"
GITHUB_GRAPHQL_URL = "https://api.github.com/graphql"
# repos read in one graphql request. github ends a query after 10 seconds, and 25 repos take
# about two
BATCH_SIZE = 25
MAX_ATTEMPTS = 5
MAX_WAIT_SECONDS = 300
# tries at a transaction while the database can't be reached. the waits come to two minutes
MAX_DB_ATTEMPTS = 7

# the pricing formula is in pricing.py. this module only fetches the raw metrics and
# hands them to compute_price

# deletes a listing's older prices, except the last one of each day
THIN_LISTING = Path(__file__).with_name("thin_history.sql").read_text()

# keeps the connection to github open between requests
session = requests.Session()

# what a batch asks about each repo
REPO_FIELDS = """
fragment metrics on Repository {
  id databaseId nameWithOwner isPrivate description createdAt pushedAt
  stargazerCount forkCount watchers { totalCount }
  hasIssuesEnabled issues(states: OPEN) { totalCount }
  hasPullRequestsEnabled pullRequests(states: OPEN) { totalCount }
}
"""


def github_headers():
    headers = {
        "Accept": "application/vnd.github.v3+json",
        "User-Agent": "Quantitative-Exchange-Worker"  # names the worker in github's request logs
    }
    if GITHUB_TOKEN:
        # authed requests get 5000 requests/hr instead of 60, so this matters a lot
        headers["Authorization"] = f"Bearer {GITHUB_TOKEN}"
    return headers


def backoff_seconds(response, attempt):
    """how long to wait before retrying a rate-limited or failed github request. github's
    own Retry-After or rate-limit reset wins when it sends one, otherwise the wait doubles
    each attempt (2s, 4s, 8s, 16s) with a little jitter. capped at five minutes."""
    if response is not None:
        retry_after = response.headers.get("Retry-After")
        if retry_after and retry_after.isdigit():
            return min(int(retry_after), MAX_WAIT_SECONDS)
        if response.headers.get("X-RateLimit-Remaining") == "0":
            reset = response.headers.get("X-RateLimit-Reset")
            if reset and reset.isdigit():
                return min(max(1, int(reset) - int(time.time()) + 1), MAX_WAIT_SECONDS)
    return min(2 ** (attempt + 1) + random.uniform(0, 1), MAX_WAIT_SECONDS)


def is_rate_limited(response):
    """github answers a rate limit with 429, or with 403 plus a zeroed remaining count or a
    Retry-After header (the secondary limits)."""
    if response.status_code == 429:
        return True
    if response.status_code == 403:
        return (response.headers.get("X-RateLimit-Remaining") == "0"
                or "Retry-After" in response.headers)
    return False


def github_request(method, url, failed=lambda response: False, **options):
    """a github request with exponential backoff on rate limits, server errors, network blips,
    and answers that `failed` turns down. returns the final response, or None if every attempt
    failed to connect."""
    response = None
    for attempt in range(MAX_ATTEMPTS):
        try:
            response = session.request(method, url, headers=github_headers(), **options)
        except requests.exceptions.RequestException as e:
            response = None
            logger.warning(f"GitHub request failed ({e}). Attempt {attempt + 1}/{MAX_ATTEMPTS}.")
        else:
            if not (is_rate_limited(response) or response.status_code >= 500 or failed(response)):
                return response
            logger.warning(f"GitHub returned {response.status_code} for {url}. Attempt {attempt + 1}/{MAX_ATTEMPTS}.")
        if attempt < MAX_ATTEMPTS - 1:
            time.sleep(backoff_seconds(response, attempt))
    return response


def github_get(url, params=None):
    return github_request("GET", url, params=params, timeout=10)


def get_open_pr_count(ticker):
    """how many open prs a repo has, in a single call. little trick: ask for 1 pr per
    page and just read the last page number out of the Link header, so we don't have to
    actually page through all of them. a repo with pull requests turned off answers 404,
    which counts as none open. returns None if it breaks."""
    resp = github_get(f"https://api.github.com/repos/{ticker}/pulls", {"state": "open", "per_page": 1})
    if resp is not None and resp.status_code == 404:
        return 0
    if resp is None or resp.status_code != 200:
        return None
    link = resp.headers.get("Link", "")
    m = re.search(r'[?&]page=(\d+)>;\s*rel="last"', link)
    if m:
        return int(m.group(1))     # several pages -> last page number == pr count
    return len(resp.json())        # 0 or 1 open prs (no Link header)


def is_blocked(response):
    """whether github has blocked a repo: a 451 for a legal takedown, or a 403 whose body
    says why."""
    if response.status_code == 451:
        return True
    if response.status_code != 403:
        return False
    try:
        return "block" in response.json()
    except ValueError:
        return False


def is_new(created_at):
    """whether a repo was created in the last 30 days, from github's timestamp."""
    try:
        created = datetime.strptime(created_at, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    except (ValueError, TypeError):
        return False
    return datetime.now(timezone.utc) - created <= timedelta(days=NEW_REPO_DAYS)


def is_same_repo(known_id, m):
    """whether github's answer is still about the repo with this id. a rename keeps the id, but
    another repo can be given the name afterwards. ids come in two formats, and the older one is
    just the repo's number in base64, so a repo that moves to the newer one still matches."""
    old_format = base64.b64encode(f"010:Repository{m['number']}".encode()).decode()
    return known_id in (m["node_id"], old_format)


def shorten(description):
    """a repo's description, capped so it doesn't blow up the ui or the db column."""
    description = description or ""
    return description if len(description) <= 500 else description[:497] + "..."


def fetch_repo_metrics(ticker):
    """everything the price needs for one repo, from the single-repo endpoint plus the open
    pr count. returns a dict, "missing" if the repo is gone, private or blocked by github, or
    None if github couldn't be reached."""
    resp = github_get(f"https://api.github.com/repos/{ticker}")
    if resp is None:
        return None
    if resp.status_code == 404 or is_blocked(resp):
        return "missing"
    if resp.status_code != 200:
        logger.error(f"GitHub returned {resp.status_code} for {ticker}.")
        return None
    data = resp.json()
    if data.get("private"):
        return "missing"

    read_at = datetime.now(timezone.utc)
    open_prs = get_open_pr_count(ticker)
    if open_prs is None:
        return None
    oi_total = data.get("open_issues_count", 0)   # open issues + open prs

    return {
        "read_at": read_at,
        "stars": data.get("stargazers_count", 0),
        "forks": data.get("forks_count", 0),
        "watchers": data.get("subscribers_count", 0),
        "open_prs": open_prs,
        # github lumps issues and prs together in open_issues_count, so the prs come out
        "open_issues": max(0, oi_total - open_prs),
        "pushed_at": data.get("pushed_at"),
        "description": shorten(data.get("description")),
        "created_at": data.get("created_at"),
        "node_id": data.get("node_id"),
        "number": data.get("id"),
        "name": data.get("full_name"),  # differs from the ticker once a repo is renamed
    }


def batch_query(tickers):
    """the graphql query that asks about these repos, as r0, r1 and so on, and its variables."""
    variables = {}
    for i, ticker in enumerate(tickers):
        variables[f"owner{i}"], _, variables[f"name{i}"] = ticker.partition("/")
    declared = ", ".join(f"${name}: String!" for name in variables)
    repos = " ".join(f"r{i}: repository(owner: $owner{i}, name: $name{i}) {{ ...metrics }}"
                     for i in range(len(tickers)))
    return f"query({declared}) {{ {repos} }} {REPO_FIELDS}", variables


def batch_answer(response):
    """what a graphql response has under r0, r1 and so on, with None for a repo that came back
    with an error. returns None if the request as a whole failed, which github can also report
    with a 200."""
    if response is None or response.status_code != 200:
        return None
    try:
        body = response.json()
    except ValueError:
        return None
    data = body.get("data") if isinstance(body, dict) else None
    if not isinstance(data, dict):
        return None
    for error in body.get("errors") or []:
        repo = (error.get("path") or [None])[0]
        if repo not in data:
            return None
        data[repo] = None
    return data


def batch_metrics(repo, known_id):
    """a repo in a graphql answer as the dict fetch_repo_metrics() gives, or None if it has to be
    read on its own: it had an error, it's private, or another repo has the name now. so does one
    with issues or pull requests turned off, because the single-repo endpoint still counts the
    ones that were open and a batch doesn't."""
    if not repo or repo["isPrivate"] or not (repo["hasIssuesEnabled"] and repo["hasPullRequestsEnabled"]):
        return None
    m = {
        "stars": repo["stargazerCount"],
        "forks": repo["forkCount"],
        "watchers": repo["watchers"]["totalCount"],
        "open_prs": repo["pullRequests"]["totalCount"],
        "open_issues": repo["issues"]["totalCount"],
        "pushed_at": repo["pushedAt"],
        "description": shorten(repo["description"]),
        "created_at": repo["createdAt"],
        "node_id": repo["id"],
        "number": repo["databaseId"],
        "name": repo["nameWithOwner"],
    }
    return m if known_id is None or is_same_repo(known_id, m) else None


class RepoReader:
    """reads repos from github for one pass, in batches. what a batch doesn't settle is read one
    repo at a time, so a listing only comes off the board on the single-repo endpoint's word. so
    is everything after a batch that failed, and everything without a token, because graphql
    needs one."""

    def __init__(self):
        self.batches = bool(GITHUB_TOKEN)

    def read(self, repos):
        """yields the ticker and the fetch_repo_metrics() result for each of these (ticker, known
        id or None) pairs, a batch at a time. the ones read on their own come last."""
        alone = []
        for start in range(0, len(repos), BATCH_SIZE):
            batch = repos[start:start + BATCH_SIZE]
            found = self.read_batch(batch) if self.batches else {}
            yield from found.items()
            alone += [ticker for ticker, _ in batch if ticker not in found]

        if alone:
            logger.info(f"Reading {len(alone)} repositories one at a time.")
        for ticker in alone:
            yield ticker, fetch_repo_metrics(ticker)
            # pause between repos to stay under github's rate limit
            time.sleep(1)

    def read_batch(self, batch):
        """the metrics of the repos that one request settles, by ticker."""
        query, variables = batch_query([ticker for ticker, _ in batch])
        response = github_request(
            "POST", GITHUB_GRAPHQL_URL, json={"query": query, "variables": variables}, timeout=15,
            failed=lambda response: response.status_code == 200 and batch_answer(response) is None)
        answer = batch_answer(response)
        if answer is None:
            self.batches = False
            reason = "no response" if response is None else f"{response.status_code} {' '.join(response.text.split())[:200]}"
            logger.error(f"GitHub's batch API failed, so the rest are read one at a time: {reason}")
            return {}

        read_at = datetime.now(timezone.utc)
        found = {}
        for i, (ticker, known_id) in enumerate(batch):
            m = batch_metrics(answer.get(f"r{i}"), known_id)
            if m:
                found[ticker] = {**m, "read_at": read_at}
        logger.info(f"Read {len(found)} of {len(batch)} repositories in one request "
                    f"({response.headers.get('X-RateLimit-Remaining')} points left).")
        return found


def created_on(m):
    """when a repo was created, or None if github didn't say."""
    return datetime.fromisoformat(m["created_at"]) if m["created_at"] else None


def price_of(m, stars_day_ago, stars_week_ago):
    return compute_price(m["stars"], m["forks"], m["watchers"], m["open_issues"], m["open_prs"],
                         stars_day_ago, stars_week_ago)


def tls_settings(dsn):
    """has the server prove it's the one in the address, with a certificate from supabase for that
    name, whatever the address itself says about ssl. a database on this computer doesn't have to."""
    server = parse_dsn(dsn)
    if (server.get("host") or server.get("hostaddr")) in LOCAL_HOSTS:
        return {}
    return {"sslmode": "verify-full", "sslrootcert": str(SUPABASE_CA)}


def get_db_connection():
    """connect to postgres and hand back the connection."""
    if not DATABASE_URL:
        # fail loud and early instead of letting psycopg2 throw some cryptic connection error later
        raise ValueError("DATABASE_URL environment variable is not set.")
    # these end a connection that has gone silent in about a minute, so it can't hang the run
    return psycopg2.connect(DATABASE_URL, connect_timeout=10, tcp_user_timeout=30000,
                            keepalives_idle=30, keepalives_interval=10, keepalives_count=3,
                            **tls_settings(DATABASE_URL))


class DatabaseUnavailable(Exception):
    """the database still couldn't be reached after the last retry."""


class Database:
    """the worker's connection to postgres. a pass takes minutes and the connection can drop
    partway, so run() reconnects and repeats the transaction that was cut off."""

    def __init__(self):
        self.conn = None

    def run(self, work, *args):
        """runs work(cursor, *args) as one transaction and returns its result. a lost
        connection can hide a commit that went through, so work has to be safe to repeat. any
        other database error is rolled back and raised."""
        for attempt in range(MAX_DB_ATTEMPTS):
            try:
                if self.conn is None:
                    self.conn = get_db_connection()
                with self.conn.cursor() as cursor:
                    result = work(cursor, *args)
                self.conn.commit()
                return result
            except psycopg2.Error as e:
                if self.rollback():
                    raise
                error = e
            logger.warning(f"No database connection ({str(error).strip()}). "
                           f"Attempt {attempt + 1}/{MAX_DB_ATTEMPTS}.")
            if attempt < MAX_DB_ATTEMPTS - 1:
                time.sleep(backoff_seconds(None, attempt))
        raise DatabaseUnavailable(
            f"The database couldn't be reached in {MAX_DB_ATTEMPTS} attempts, so this run stopped early."
        ) from error

    def rollback(self):
        """undoes a failed transaction. returns False if there's no working connection left."""
        try:
            if self.conn is not None:
                self.conn.rollback()
                if not self.conn.closed:
                    return True
        except psycopg2.Error:
            pass
        self.close()
        return False

    def close(self):
        if self.conn is not None:
            self.conn.close()
            self.conn = None


def search_query(query, now):
    """a category's query, with the day repos have to be created after to count as new at `now`."""
    return query.replace("{new_since}", (now - timedelta(days=NEW_REPO_DAYS)).strftime('%Y-%m-%d'))


def fetch_repositories_for_category(category_name: str, query: str) -> list:
    """grab the top 10 repos from github for whatever category we're looking at."""
    if not GITHUB_TOKEN:
        logger.warning("GITHUB_TOKEN is not set. API rate limits will be strictly limited.")

    params = {
        "q": query,
        "sort": "stars",
        "order": "desc",
        "per_page": 10  # just the top 10, keeps us under rate limits
    }

    response = github_get(GITHUB_SEARCH_URL, params)
    if response is None or response.status_code != 200:
        # log it and move on with an empty list so one bad category doesn't kill the whole run
        status = response.status_code if response is not None else "no response"
        logger.error(f"Failed to fetch repositories for {category_name}: {status}")
        return []
    return response.json().get("items", [])


def record_price(cursor, ticker, m):
    """prices a listing and writes the price and its inputs onto it, plus a history point that
    also carries the star count calls are settled against. a listing still on the older formula
    is moved to this one first, with the people holding it. one that isn't new any more moves to
    "more repos". running it again with the same reading doesn't add a second point."""
    created, priced_at = created_on(m), m["read_at"]
    switch_listing(cursor, ticker, created=created, now=True)
    stars_day_ago, stars_week_ago = past_counts(cursor, ticker, priced_at, m["stars"], created)
    current_price = price_of(m, stars_day_ago, stars_week_ago)
    cursor.execute(
        """
        UPDATE repositories SET
            current_price = %s,
            raw_stars = %s,
            stars_day_ago = %s,
            stars_week_ago = %s,
            raw_forks = %s,
            raw_watchers = %s,
            raw_open_issues = %s,
            raw_open_prs = %s,
            pushed_at = %s,
            repo_created_at = %s,
            priced_at = %s,
            pricing_version = %s,
            github_node_id = %s,
            github_name = %s,
            category = CASE WHEN category = %s AND NOT %s THEN %s ELSE category END,
            is_active = TRUE
        WHERE ticker = %s;
        """,
        (current_price, m["stars"], stars_day_ago, stars_week_ago, m["forks"], m["watchers"],
         m["open_issues"], m["open_prs"], m["pushed_at"], created, priced_at, PRICING_VERSION,
         m["node_id"], m["name"],
         NEW_REPOS, is_new(m["created_at"]), MORE_REPOS, ticker),
    )
    cursor.execute(
        """
        INSERT INTO price_history (ticker, price, stars, pricing_version, created_at)
        SELECT %s, %s, %s, %s, %s
        WHERE NOT EXISTS (SELECT 1 FROM price_history WHERE ticker = %s AND created_at = %s)
        """,
        (ticker, current_price, m["stars"], PRICING_VERSION, priced_at, ticker, priced_at),
    )


def deactivate(cursor, ticker):
    """takes a listing off the board. the row stays, so holders can sell at its last price, and
    a later pass that finds the repo there again puts it back. updated_at is when it was last
    looked for."""
    cursor.execute("UPDATE repositories SET is_active = FALSE, updated_at = now() WHERE ticker = %s", (ticker,))


def known_listings(cursor):
    """every listing's ticker and github id, and whether to read it this pass. an inactive one is
    looked for once a day, or every pass while it has been gone for less than a day, someone
    holds it or it has an open call. 22 hours leaves time for a pass that fails or starts late."""
    cursor.execute(
        """
        SELECT ticker, github_node_id,
               is_active
               OR updated_at IS NULL OR updated_at < now() - interval '22 hours'
               OR priced_at > now() - interval '1 day'
               OR EXISTS (SELECT 1 FROM portfolios p WHERE p.ticker = r.ticker AND p.shares > 0)
               OR EXISTS (SELECT 1 FROM calls c WHERE c.ticker = r.ticker AND c.status = 'open')
        FROM repositories r
        """
    )
    return cursor.fetchall()


def refresh_listings(db, github, listings, known_ids):
    """reads these listings from github and prices them, or takes them off the board. each one
    commits on its own, so a run that gets cut off keeps what it already priced. a listing keeps
    the first github id it gets, and isn't priced from a repo with another one. `listings` has a
    github id for each ticker, and the ids phase 2 should skip are added to known_ids."""
    for ticker, m in github.read(list(listings.items())):
        node_id = listings[ticker]
        # another repo has the name now. the listed one may be on github under a new name, so its
        # id stays out of known_ids and phase 2 can list it there
        replaced = isinstance(m, dict) and node_id is not None and not is_same_repo(node_id, m)
        if not replaced:
            known_ids.add(m["node_id"] if isinstance(m, dict) else node_id)

        try:
            if replaced:
                logger.warning(f"{ticker} is a different repository now. Marking as inactive.")
                db.run(deactivate, ticker)
            elif m == "missing":
                # repo got deleted, blocked, or made private
                logger.warning(f"Repository {ticker} not found. Marking as inactive.")
                db.run(deactivate, ticker)
            elif m is None:
                logger.error(f"Skipping {ticker} this pass, GitHub couldn't be reached.")
            else:
                db.run(record_price, ticker, m)
                logger.info(f"Updated known asset {ticker} (Stars: {m['stars']}).")
        except psycopg2.Error as e:
            # something about this repo's data, so the rest still get priced
            logger.error(f"Database error updating {ticker}: {e}")
    known_ids.discard(None)


def update_known_assets(db, github) -> tuple:
    """phase 1: go through the repos we already know about and refresh their prices. returns the
    tickers and github ids phase 2 should skip, and the inactive listings that weren't due."""
    logger.info("Phase 1: Updating known assets.")
    known_ids = set()
    due, resting = {}, {}
    for ticker, node_id, is_due in db.run(known_listings):
        (due if is_due else resting)[ticker] = node_id
    known_tickers = {ticker.lower() for ticker in (*due, *resting)}
    if not known_tickers:
        logger.info("No known assets found in database.")

    refresh_listings(db, github, due, known_ids)
    logger.info(f"Phase 1 complete. {len(due)} listings checked, {len(resting)} inactive ones not due.")
    return known_tickers, known_ids, resting


def save_new_repositories(cursor, category_name, records, promoted):
    """phase 2's writes for one category: the listings to promote and the repos to list."""
    # a user-added repo that the search now finds becomes a main listing
    execute_batch(
        cursor,
        """
        UPDATE repositories SET source = 'worker', category = %s
        WHERE (github_node_id = %s OR (github_node_id IS NULL AND lower(ticker) = lower(%s)))
          AND (source = 'user' OR category = %s)
        """,
        promoted,
    )

    for ticker, m in records:
        # there are no readings yet, so both past counts come from the repo's average since it
        # was created
        created, priced_at = created_on(m), m["read_at"]
        stars_day_ago, stars_week_ago = (
            past_stars(days, (priced_at, m["stars"]), created=created) for days in (1, 7))
        current_price = price_of(m, stars_day_ago, stars_week_ago)
        # on conflict covers the same repo turning up in two categories in one run, and a
        # transaction that runs again after its commit went through
        cursor.execute(
            """
            INSERT INTO repositories (ticker, current_price, description, category, raw_stars,
                                      stars_day_ago, stars_week_ago, raw_forks, raw_watchers,
                                      raw_open_issues, raw_open_prs, pushed_at, repo_created_at,
                                      priced_at, is_active, source, pricing_version,
                                      github_node_id, github_name)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, TRUE, 'worker', %s, %s, %s)
            ON CONFLICT (ticker) DO NOTHING
            """,
            (ticker, current_price, m["description"], category_name, m["stars"], stars_day_ago,
             stars_week_ago, m["forks"], m["watchers"], m["open_issues"], m["open_prs"],
             m["pushed_at"], created, priced_at, PRICING_VERSION, m["node_id"], m["name"]),
        )
        if cursor.rowcount == 1:
            # a new listing starts with a single real price point and the chart fills in from
            # there
            cursor.execute(
                """
                INSERT INTO price_history (ticker, price, stars, pricing_version, created_at)
                VALUES (%s, %s, %s, %s, %s)
                """,
                (ticker, current_price, m["stars"], PRICING_VERSION, priced_at),
            )


def full_name(item):
    """the owner/repo of a search result."""
    return item.get("full_name") or f"{item.get('owner', {}).get('login', '')}/{item.get('name', '')}"


def process_and_upsert_new_repositories(category_name: str, items: list, known_tickers: set,
                                        known_ids: set, resting: dict, db, github):
    """phase 2: lists repos we haven't seen before, priced on the same full metrics as phase
    1. a repo someone added from the app that turns up in a search moves onto the main board,
    and one in "more repos" moves to the search's category."""
    # an inactive listing that wasn't due is checked after all when a search finds its repo or its
    # name, because what happens to the search result depends on it
    names = {full_name(item).lower() for item in items}
    found = {
        ticker: node_id for ticker, node_id in resting.items()
        if ticker.lower() in names or any(
            is_same_repo(node_id, {"node_id": item.get("node_id"), "number": item.get("id")}) for item in items)
    }
    refresh_listings(db, github, found, known_ids)
    for ticker in found:
        del resting[ticker]

    new = []
    promoted = []
    for item in items:
        ticker = full_name(item)
        # already tracking this one, maybe under an old name. phase 1 already refreshed its price
        if ticker.lower() in known_tickers or item.get("node_id") in known_ids:
            promoted.append((category_name, item.get("node_id"), ticker, MORE_REPOS))
        else:
            new.append((ticker, None))

    records = []
    for ticker, m in github.read(new):
        if not isinstance(m, dict):
            logger.warning(f"Couldn't read {ticker} from GitHub, skipping it this pass.")
            continue
        records.append((ticker, m))
        known_tickers.add(ticker.lower())  # so it isn't listed twice if it shows up again this run
        known_ids.add(m["node_id"])

    try:
        db.run(save_new_repositories, category_name, records, promoted)
        logger.info(f"Listed {len(records)} new repositories for {category_name}.")
    except psycopg2.Error as e:
        logger.error(f"Database error during Phase 2 for {category_name}: {e}")


def all_tickers(cursor):
    cursor.execute("SELECT ticker FROM repositories ORDER BY ticker")
    return [ticker for ticker, in cursor.fetchall()]


def thin_listing(cursor, ticker):
    """thins one listing's older prices and returns how many went. it gives up if it has to wait."""
    cursor.execute("SET LOCAL lock_timeout = '2s'; SET LOCAL statement_timeout = '10s'")
    cursor.execute(THIN_LISTING, {"ticker": ticker})
    return cursor.rowcount


def thin_history(db, now):
    """deletes the prices from more than 90 days ago, except the last one of each day. every hour of
    the day has its own share of the listings, so a pass has little to do and each listing gets its
    turn once a day. each one commits on its own, and what a pass doesn't get to waits a day."""
    tickers = db.run(all_tickers)[now.hour::24]
    deleted = sum(db.run(thin_listing, ticker) for ticker in tickers)
    logger.info(f"Thinned the older prices of {len(tickers)} listings. {deleted} deleted.")


def run_ingestion_pipeline():
    """kicks off the whole pipeline: refresh known repos, scout for new ones, then thin old prices."""
    logger.info("Starting GitHub ingestion pipeline.")

    db = Database()
    github = RepoReader()
    try:
        # phase 1 first so known_tickers is populated before phase 2 checks against it
        known_tickers, known_ids, resting = update_known_assets(db, github)

        # now go find new stuff
        logger.info("Phase 2: Scouting for new trending assets.")
        for category_name, query in CATEGORIES.items():
            logger.info(f"Scouting category: {category_name}")
            items = fetch_repositories_for_category(category_name, search_query(query, datetime.now(timezone.utc)))
            if items:
                process_and_upsert_new_repositories(category_name, items, known_tickers, known_ids,
                                                    resting, db, github)

        try:
            thin_history(db, datetime.now(timezone.utc))
        except (psycopg2.Error, DatabaseUnavailable) as e:
            # every price is in already, so the pass still counts
            logger.error(f"Thinning the older prices stopped early: {e}")
    finally:
        # always close the connection, even if we blew up somewhere above
        db.close()
        logger.info("Database connection closed.")

    logger.info("GitHub ingestion pipeline completed.")


if __name__ == "__main__":
    # one pass and exit under github actions (the hourly cron) or with --once. otherwise it
    # runs as a long-lived process: one pass, then an hour's sleep
    if "--once" in sys.argv or os.getenv("GITHUB_ACTIONS") == "true":
        run_ingestion_pipeline()
        sys.exit(0)

    while True:
        try:
            run_ingestion_pipeline()
            logger.info("Cycle complete. Sleeping for 1 hour...")
            time.sleep(3600)

        except Exception as e:
            # catch literally anything so one bad cycle doesn't kill the whole worker.
            # log it, wait 5 minutes, then go around the loop and try again
            logger.critical(f"Unhandled exception in ingestion pipeline: {e}")
            logger.info("Sleeping for 5 minutes before retry...")
            time.sleep(300)
