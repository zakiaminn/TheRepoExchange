"""checks how the worker reads github's answers: blocked repos, renamed repos, names that pass to
another repo, when a repo stops being new, and what a batch does about repos and requests that
fail. github's responses are stubbed, so no network and no database. plain python, exits non-zero
on failure.
"""

import os
import sys
import time
from datetime import datetime, timedelta, timezone

from github_stub import Response, batch_answer, pulls_answer

# set before the import, so the worker can't pick up a database or a token from .env
os.environ["DATABASE_URL"] = ""
os.environ["GITHUB_TOKEN"] = "stubbed"
import worker  # noqa: E402

failures = 0
github_request = worker.github_request   # the real one, for the tests of retries


def check(name, got, expected):
    global failures
    if got == expected:
        print(f"ok    {name}")
    else:
        failures += 1
        print(f"FAIL  {name}\n      expected {expected!r}, got {got!r}")


def fetch(repo_response):
    """fetch_repo_metrics() with github's answer for the repo stubbed, and the same answer for a
    batch that asks about it."""
    body = repo_response.json() if repo_response is not None and repo_response.status_code == 200 else None
    worker.github_get = lambda url, params=None: pulls_answer(body) if url.endswith("/pulls") else repo_response
    worker.github_request = lambda method, url, **options: batch_answer(options["json"]["variables"], lambda ticker: body)
    return worker.fetch_repo_metrics("owner/repo")


def ago(days):
    return (datetime.now(timezone.utc) - timedelta(days=days)).strftime("%Y-%m-%dT%H:%M:%SZ")


block = {"message": "Repository access blocked", "block": {"reason": "dmca"}}
check("a deleted or private repo is missing", fetch(Response(404)), "missing")
check("a repo taken down for legal reasons is missing", fetch(Response(451, block)), "missing")
check("a repo blocked with a 403 is missing", fetch(Response(403, block)), "missing")
check("a 403 for anything else is skipped", fetch(Response(403, {"message": "Forbidden"})), None)
check("a 403 with no json body is skipped", fetch(Response(403)), None)
check("no answer from github is skipped", fetch(None), None)

renamed = fetch(Response(200, {"full_name": "owner/new-name", "node_id": "R_1", "stargazers_count": 5}))
check("a renamed repo keeps its id", renamed["node_id"], "R_1")
check("a renamed repo comes back with its current name", renamed["name"], "owner/new-name")



class Recorder:
    """stands in for worker.Database. it has one listing, and records what's done to it."""

    def __init__(self, node_id):
        self.node_id = node_id
        self.done = []

    def run(self, work, *args):
        if work is worker.known_listings:
            return [("owner/repo", self.node_id, True)]
        self.done.append(work.__name__)


def update(listed_id, **repo):
    """what a pass does to a listing with this id when github answers with `repo`, and the ids
    it tells the search to skip. with and without batches has to come to the same."""
    fetch(Response(200, {"full_name": "owner/repo", "stargazers_count": 5, **repo}))
    results = []
    for token in ("stubbed", None):
        worker.GITHUB_TOKEN = token
        db = Recorder(listed_id)
        _, known_ids, _ = worker.update_known_assets(db, worker.RepoReader())
        results.append((db.done, known_ids))
    worker.GITHUB_TOKEN = "stubbed"
    return results[0] if results[0] == results[1] else results


waits = []
worker.time.sleep = waits.append
# github's two ids for one repo, in the older format and the newer one
OLD_ID, NEW_ID = "MDEwOlJlcG9zaXRvcnkxMDI3MDI1MA==", "R_kgDOAJy2Kg"
check("a listing is priced from the repo it started with", update("R_1", node_id="R_1"), (["record_price"], {"R_1"}))
check("a rename keeps the id, so it's still priced", update("R_1", node_id="R_1", full_name="owner/new-name"),
      (["record_price"], {"R_1"}))
check("a listing with no id yet takes the first one", update(None, node_id="R_1"), (["record_price"], {"R_1"}))
check("another repo under the name isn't priced", update("R_1", node_id="R_2"), (["deactivate"], set()))
check("a repo whose id changes format is still the same one", update(OLD_ID, node_id=NEW_ID, id=10270250),
      (["record_price"], {NEW_ID}))
check("another repo in the newer format isn't", update(OLD_ID, node_id="R_2", id=2), (["deactivate"], set()))

check("a repo created yesterday is new", worker.is_new(ago(1)), True)
check("a repo created 29 days ago is new", worker.is_new(ago(29)), True)
check("a repo created 31 days ago isn't", worker.is_new(ago(31)), False)
check("a repo with no creation date isn't", worker.is_new(None), False)

new_repos = worker.CATEGORIES[worker.NEW_REPOS]
check("the search for new repos goes back 30 days",
      worker.search_query(new_repos, datetime(2026, 12, 31, 0, 30, tzinfo=timezone.utc)), "created:>2026-12-01 stars:>500")
check("and moves on with the date, however long the worker has run",
      worker.search_query(new_repos, datetime(2027, 1, 10, tzinfo=timezone.utc)), "created:>2026-12-11 stars:>500")
check("the other searches have no date in them",
      [q for name, q in worker.CATEGORIES.items() if name != worker.NEW_REPOS and worker.search_query(q, datetime.now(timezone.utc)) != q], [])



def without_time(m):
    return {k: v for k, v in m.items() if k != "read_at"} if isinstance(m, dict) else m


def both_ways(**repo):
    """a repo's metrics from a batch and from the single-repo endpoint, and whether the batch
    settled it."""
    alone = fetch(Response(200, {"full_name": "owner/repo", "node_id": "R_1", "id": 1, **repo}))
    found = worker.RepoReader().read_batch([("owner/repo", None)])
    (_, read), = worker.RepoReader().read([("owner/repo", None)])
    return without_time(read), without_time(alone), "owner/repo" in found


def check_both_ways(name, settled, **repo):
    read, alone, in_batch = both_ways(**repo)
    check(name, (read, in_batch), (alone, settled))


full = {"stargazers_count": 1200, "forks_count": 80, "subscribers_count": 33, "open_issues_count": 60, "prs": 21,
        "pushed_at": "2026-12-01T00:00:00Z", "created_at": "2024-01-01T00:00:00Z", "description": "A repo."}
check_both_ways("a batch gives the same numbers", True, **full)
check("and they're the ones on github", both_ways(**full)[0],
      {"stars": 1200, "forks": 80, "watchers": 33, "open_issues": 39, "open_prs": 21, "name": "owner/repo",
       "pushed_at": "2026-12-01T00:00:00Z", "created_at": "2024-01-01T00:00:00Z", "description": "A repo.",
       "node_id": "R_1", "number": 1})
check_both_ways("so does a repo with a long description", True, description="x" * 501)
check_both_ways("an empty repo with no description", True, created_at=ago(3), pushed_at=ago(3), description=None)
check_both_ways("and a renamed one", True, full_name="owner/new-name")
check_both_ways("one with issues turned off is read on its own", False, **{**full, "has_issues": False})
check_both_ways("so is one with pull requests turned off", False, **{**full, "has_pull_requests": False})
check_both_ways("and one that's private", False, **{**full, "private": True})
check("a private repo is missing", both_ways(private=True)[0], "missing")


class Session:
    """stands in for the connection to github. gives these answers in turn, and raises the ones
    that are errors."""

    def __init__(self, *answers):
        self.answers = list(answers)
        self.asked = []

    def request(self, method, url, **options):
        self.asked.append((method, url.removeprefix("https://api.github.com")))
        answer = self.answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return answer(options) if callable(answer) else answer


REPO = {"full_name": "owner/repo", "node_id": "R_1", "stargazers_count": 5}
POST, GET, PULLS = ("POST", "/graphql"), ("GET", "/repos/owner/repo"), ("GET", "/repos/owner/repo/pulls")


def says(repo):
    """a batch's answer with this for the repo: other numbers, an error, or None if it's not found."""
    return lambda options: batch_answer(options["json"]["variables"], lambda ticker: repo)


good = says(REPO)


def request(*answers, token="stubbed"):
    """reads one repo while github gives these answers. returns its stars or what's said about it,
    the requests made and the waits."""
    worker.github_request, worker.GITHUB_TOKEN = github_request, token
    worker.github_get = lambda url, params=None: github_request("GET", url, params=params, timeout=10)
    worker.session = Session(*answers)
    waits.clear()
    (_, m), = worker.RepoReader().read([("owner/repo", "R_1")])
    worker.GITHUB_TOKEN = "stubbed"
    return m["stars"] if isinstance(m, dict) else m, worker.session.asked, [int(w) for w in waits]


ONE_AT_A_TIME = [Response(200, REPO), Response(200, [])]
limited = {"errors": [{"type": "RATE_LIMITED", "message": "API rate limit exceeded"}]}
timed_out = {"data": None, "errors": [{"message": "Something went wrong while executing your query."}]}

check("a batch is one request", request(good), (5, [POST], []))
check("a rate limit reported with a 200 waits until it resets",
      request(Response(200, limited, {"X-RateLimit-Remaining": "0", "X-RateLimit-Reset": str(int(time.time()) + 60)}), good)[:2],
      (5, [POST, POST]))
check("for about as long as that takes", 58 <= waits[0] <= 62, True)
check("a secondary limit waits as long as it says", request(Response(403, limited, {"Retry-After": "45"}), good),
      (5, [POST, POST], [45]))
check("a query github gave up on is tried again", request(Response(200, timed_out), good), (5, [POST, POST], [2]))
check("so are a server error, a timeout and a dropped connection",
      request(Response(502), worker.requests.exceptions.ReadTimeout("slow"),
              worker.requests.exceptions.ConnectionError("gone"), good), (5, [POST] * 4, [2, 4, 8]))
check("a batch that keeps failing is read one repo at a time", request(*[Response(502)] * 5, *ONE_AT_A_TIME),
      (5, [POST] * 5 + [GET, PULLS], [2, 4, 8, 16, 1]))
check("a refused token goes straight to that", request(Response(401, {"message": "Bad credentials"}), *ONE_AT_A_TIME),
      (5, [POST, GET, PULLS], [1]))
check("without a token there are no batches", request(*ONE_AT_A_TIME, token=None), (5, [GET, PULLS], [1]))
check("a repo with an error of its own is read on its own",
      request(says({"type": "FORBIDDEN", "message": "Resource not accessible"}), *ONE_AT_A_TIME),
      (5, [POST, GET, PULLS], [1]))
check("and is skipped, not missing, if that fails too",
      request(says({"message": "Something went wrong"}), Response(403, {"message": "Forbidden"})), (None, [POST, GET], [1]))
check("one that a batch can't find is only missing if the single-repo endpoint agrees",
      request(says(None), *ONE_AT_A_TIME), (5, [POST, GET, PULLS], [1]))
check("and one that a batch gives another id is only replaced if it agrees",
      request(says({**REPO, "node_id": "R_2"}), *ONE_AT_A_TIME), (5, [POST, GET, PULLS], [1]))
check("it does for a deleted one", request(says(None), Response(404)), ("missing", [POST, GET], [1]))
check("and a blocked one", request(says(None), Response(451, block)), ("missing", [POST, GET], [1]))


def answer(errors, **data):
    return worker.batch_answer(Response(200, {"data": data, "errors": errors}))


check("an error only counts against its own repo", answer([{"path": ["r1", "watchers"]}], r0={"id": "R_0"}, r1={"id": "R_1"}),
      {"r0": {"id": "R_0"}, "r1": None})
check("an error that isn't about one repo fails the batch",
      answer([{"type": "RESOURCE_LIMITS_EXCEEDED"}], r0={"id": "R_0"}, r1=None), None)

if failures:
    print(f"\n{failures} worker check(s) FAILED")
    sys.exit(1)
print("\nAll worker checks pass.")
