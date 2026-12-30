"""github's answers for the worker's tests. a repo is written once, the way the single-repo endpoint
gives it, and batch_answer() turns it into what the graphql api says about the same repo.
"""

import json


class Response:
    def __init__(self, status_code, body=None, headers=None):
        self.status_code = status_code
        self.body = body
        self.headers = headers or {}
        self.text = json.dumps(body)

    def json(self):
        if self.body is None:
            raise ValueError("no body")
        return self.body


def not_found(alias):
    """graphql's error for a repo that's deleted, private or blocked. it doesn't say which."""
    return {"type": "NOT_FOUND", "path": [alias], "message": "Could not resolve to a Repository."}


def batch_answer(variables, answer):
    """the graphql response for the repos in a batch's variables. answer(ticker) is a repo, None
    for one github can't find, or an error for it."""
    data, errors = {}, []
    for i in range(len(variables) // 2):
        alias = f"r{i}"
        repo = answer(f"{variables[f'owner{i}']}/{variables[f'name{i}']}")
        data[alias] = None
        if repo is None:
            errors.append(not_found(alias))
        elif "full_name" not in repo:
            errors.append({**repo, "path": [alias]})
        else:
            data[alias] = graphql_repo(repo)
    return Response(200, {"data": data, **({"errors": errors} if errors else {})}, {"X-RateLimit-Remaining": "4990"})


def graphql_repo(r):
    """with issues or pull requests turned off, graphql counts none of them, and the single-repo
    endpoint still has the open ones in open_issues_count."""
    issues, pulls = r.get("has_issues", True), r.get("has_pull_requests", True)
    prs = r.get("prs", 0)
    return {
        "id": r.get("node_id"), "databaseId": r.get("id"), "nameWithOwner": r["full_name"],
        "isPrivate": r.get("private", False), "description": r.get("description"),
        "createdAt": r.get("created_at"), "pushedAt": r.get("pushed_at"),
        "stargazerCount": r.get("stargazers_count", 0), "forkCount": r.get("forks_count", 0),
        "watchers": {"totalCount": r.get("subscribers_count", 0)},
        "hasIssuesEnabled": issues,
        "issues": {"totalCount": r.get("open_issues_count", 0) - prs if issues else 0},
        "hasPullRequestsEnabled": pulls,
        "pullRequests": {"totalCount": prs if pulls else 0},
    }


def pulls_answer(r):
    """the open prs of a repo, asked for one per page, or a 404 with pull requests turned off."""
    if not r.get("has_pull_requests", True):
        return Response(404, {"message": "Not Found"})
    prs = r.get("prs", 0)
    last = f'<https://api.github.com/repositories/1/pulls?state=open&per_page=1&page={prs}>; rel="last"'
    return Response(200, [{}] * min(prs, 1), {"Link": last} if prs > 1 else {})
