"""checks how the worker reads github's answers: blocked repos, renamed repos, names that pass to
another repo, and when a repo stops being new. github's responses are stubbed, so no network and
no database. plain python, exits non-zero on failure.
"""

import sys
from datetime import datetime, timedelta, timezone

import worker

failures = 0


def check(name, got, expected):
    global failures
    if got == expected:
        print(f"ok    {name}")
    else:
        failures += 1
        print(f"FAIL  {name}\n      expected {expected!r}, got {got!r}")


class Response:
    def __init__(self, status_code, body=None, headers=None):
        self.status_code = status_code
        self.body = body
        self.headers = headers or {}

    def json(self):
        if self.body is None:
            raise ValueError("no body")
        return self.body


def fetch(repo_response):
    """fetch_repo_metrics() with github's answer for the repo stubbed and no open prs."""
    worker.github_get = lambda url, params=None: Response(200, []) if url.endswith("/pulls") else repo_response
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
            return [("owner/repo", self.node_id)]
        self.done.append(work.__name__)


def update(listed_id, **repo):
    """what a pass does to a listing with this id when github answers with `repo`, and the ids
    it tells the search to skip."""
    fetch(Response(200, {"full_name": "owner/repo", "stargazers_count": 5, **repo}))
    db = Recorder(listed_id)
    _, known_ids = worker.update_known_assets(db)
    return db.done, known_ids


worker.time.sleep = lambda seconds: None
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

if failures:
    print(f"\n{failures} worker check(s) FAILED")
    sys.exit(1)
print("\nAll worker checks pass.")
