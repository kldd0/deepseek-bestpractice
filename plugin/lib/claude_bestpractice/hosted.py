"""Read-only GitHub Actions verification, independent of local evidence and gates.

The repository's check.yml contract is eighteen Python/shard jobs and checks. A
change to that contract must update this verifier; unknown or incomplete shapes
are not certificates. No result is cached or written as local test evidence.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from typing import Any
from urllib.parse import quote

from .gitctx import GitContext, quiet_env

_WORKFLOW = ".github/workflows/check.yml"
_SHA = re.compile(r"[0-9a-f]{40}")
_ORIGIN = re.compile(
    r"(?:https://github\.com/|git@github\.com:|ssh://git@github\.com/)"
    r"([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+?)(?:\.git)?/?"
)
_EXPECTED_JOBS = {"checks"} | {
    f"tests ({python}, {shard})"
    for python in ("3.9", "3.11", "3.13") for shard in range(1, 7)
}


def problem(ctx: GitContext, head: str = "", require_clean: bool = False,
            deadline: float | None = None, expected_pr: int = 0) -> str:
    """Return a refusal, or empty only for the exact commit's current trusted run.

    With require_clean, inspect actual HEAD (not the context's cached HEAD) before
    and after network access; reject tracked and nonignored untracked source
    changes (only inert untracked gate byproducts are exempt). PR runs need the
    live PR head and origin-owned head repo. expected_pr pins the target number;
    push runs are accepted only without a target PR, on origin's default branch.
    deadline is an absolute monotonic deadline shared with the caller.
    """
    deadline = time.monotonic() + 6.0 if deadline is None else deadline
    sha = head or ctx.head
    if not _exact_sha(sha):
        return "GitHub verification needs an exact full commit SHA."
    try:
        if require_clean and not _clean(ctx, sha):
            return ("GitHub verification cannot certify a dirty tree or a different HEAD. "
                    "Use the target PR checkout at its exact HEAD and commit or set aside source changes.")
        complaint = _proof(ctx, sha, deadline, expected_pr)
        if complaint:
            return complaint
        if require_clean and not _clean(ctx, sha):
            return ("GitHub verification cannot certify a dirty tree or a different HEAD. "
                    "Use the target PR checkout at its exact HEAD and commit or set aside source changes.")
        return ""
    except (OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError):
        return "GitHub verification is unavailable or returned invalid data; no certificate."


def _origin(ctx: GitContext) -> str:
    """The strict github.com origin name; reject aliases, credentials and other hosts."""
    match = _ORIGIN.fullmatch(_git(ctx, ["remote", "get-url", "origin"]).strip())
    if not match or any(part in (".", "..") for part in match[1].split("/")):
        raise ValueError("Ambiguous GitHub origin")
    return match[1]


def _workflow(ctx: GitContext, api: str, deadline: float) -> dict:
    """Resolve an active workflow by its exact path rather than its display name."""
    workflow = _api(ctx, f"{api}/actions/workflows/{quote('check.yml')}", deadline)
    if (not isinstance(workflow, dict) or not _positive(workflow.get("id"))
            or workflow.get("path") != _WORKFLOW or workflow.get("state") != "active"):
        raise ValueError("Unavailable check.yml workflow")
    return workflow


def _proof(ctx: GitContext, sha: str, deadline: float, expected_pr: int) -> str:
    """Resolve the current run, verify all jobs, then revalidate run and PR freshness."""
    repo = _origin(ctx)
    api = f"repos/{repo}"
    identity, workflow = _parallel(lambda: _api(ctx, api, deadline),
                                   lambda: _workflow(ctx, api, deadline))
    if not _repo(identity, repo):
        return "GitHub origin identity is unavailable or inconsistent."
    runs_path = f"{api}/actions/workflows/{workflow['id']}/runs?head_sha={sha}&per_page=100&page=1"
    latest = _latest(_api(ctx, runs_path, deadline))
    if not _trusted(latest, identity, workflow, sha):
        return "GitHub's latest check.yml run is not a trusted successful run for this SHA."
    run_path = f"{api}/actions/runs/{latest['id']}"
    run, current, jobs = _parallel(
        lambda: _api(ctx, run_path, deadline),
        lambda: _pr_current(ctx, api, latest, identity, sha, deadline, expected_pr),
        lambda: _api(ctx, f"{run_path}/jobs?filter=latest&per_page=100&page=1", deadline),
    )
    if not _trusted(run, identity, workflow, sha) or not _same_run(run, latest):
        return "GitHub's run details disagree with its current run list."
    if not current:
        return "GitHub's run does not belong to the current origin PR head."
    if not _jobs(jobs, run, sha, repo):
        return "GitHub check.yml jobs are incomplete, unsuccessful, or have inconsistent provenance."
    return _fresh(ctx, run, identity, workflow, deadline, expected_pr)


def _fresh(ctx: GitContext, run: dict, repo: dict, workflow: dict, deadline: float,
           expected_pr: int) -> str:
    """Detect a rerun, newer failure or PR movement during the preceding requests."""
    api, sha = f"repos/{repo['full_name']}", run["head_sha"]
    path = f"{api}/actions/workflows/{workflow['id']}/runs?head_sha={sha}&per_page=100&page=1"
    again, latest, current = _parallel(
        lambda: _api(ctx, f"{api}/actions/runs/{run['id']}", deadline),
        lambda: _latest(_api(ctx, path, deadline)),
        lambda: _pr_current(ctx, api, run, repo, sha, deadline, expected_pr),
    )
    if not _trusted(again, repo, workflow, sha) or not _same_run(run, again):
        return "GitHub's run changed during verification."
    if not _trusted(latest, repo, workflow, sha) or not _same_run(run, latest):
        return "GitHub's latest run changed during verification."
    if not current:
        return "GitHub's PR head changed during verification."
    return ""


def _exact_sha(value: Any) -> bool:
    """Only a full commit object id, never a branch, abbreviated SHA or revision."""
    return isinstance(value, str) and _SHA.fullmatch(value) is not None


def _positive(value: Any) -> bool:
    """Whether an API identifier/count is a positive integer, not a boolean."""
    return type(value) is int and value > 0


def _repo(value: Any, name: str, identifier: int | None = None) -> bool:
    """An explicit github.com repository identity, optionally with its stable id."""
    return (isinstance(value, dict) and _positive(value.get("id"))
            and isinstance(value.get("full_name"), str)
            and value["full_name"].lower() == name.lower()
            and (identifier is None or value["id"] == identifier))


def _identified(value: Any) -> bool:
    """Whether one collection row has an explicit positive API identifier."""
    return isinstance(value, dict) and _positive(value.get("id"))


def _complete(value: Any, key: str) -> list | None:
    """One whole API collection; refuse truncation rather than guessing more pages."""
    if not isinstance(value, dict):
        return None
    rows, count = value.get(key), value.get("total_count")
    if not isinstance(rows, list) or not _positive(count) or count != len(rows) or count > 100:
        return None
    if not all(_identified(row) for row in rows):
        return None
    return rows if len({row["id"] for row in rows}) == count else None


def _latest(value: Any) -> dict | None:
    """The newest run, without filtering away failures, running runs or reruns."""
    runs = _complete(value, "workflow_runs")
    if not runs or not all(_positive(run.get("run_number"))
                           and _positive(run.get("run_attempt")) for run in runs):
        return None
    numbers = [run["run_number"] for run in runs]
    if len(set(numbers)) != len(numbers):
        return None
    return max(runs, key=lambda run: run["run_number"])


def _same_run(left: Any, right: Any) -> bool:
    """The same run and latest attempt, not a stale response for an earlier rerun."""
    keys = ("id", "run_number", "run_attempt", "head_sha", "workflow_id", "status", "conclusion",
            "event", "head_branch")
    if not isinstance(left, dict) or not isinstance(right, dict):
        return False
    association = _association(left)
    return (association is not None and association == _association(right)
            and all(key in left and left[key] == right.get(key) for key in keys))


def _association(run: dict) -> tuple | None:
    """Only immutable PR identity, not incidental JSON fields that GitHub may update."""
    prs = run.get("pull_requests")
    if prs == []:
        return ()
    link = _linked_pr(prs, 0)
    if link is None:
        return None
    try:
        head, base = link["head"], link["base"]
        return (link["number"], head["sha"], head["ref"], head["repo"]["id"],
                base["ref"], base["repo"]["id"])
    except (KeyError, TypeError):
        return None


def _trusted(run: Any, repo: dict, workflow: dict, sha: str) -> bool:
    """Success from this origin's workflow and an allowed event, not check statuses."""
    if not _identified(run):
        return False
    expected = {"head_sha": sha, "workflow_id": workflow["id"], "path": _WORKFLOW,
                "status": "completed", "conclusion": "success"}
    return (all(run.get(key) == value for key, value in expected.items())
            and _positive(run.get("run_attempt")) and _positive(run.get("run_number"))
            and run.get("event") in ("pull_request", "push")
            and _repo(run.get("repository"), repo["full_name"], repo["id"])
            and _repo(run.get("head_repository"), repo["full_name"], repo["id"]))


def _pr_current(ctx: GitContext, api: str, run: dict, repo: dict, sha: str,
                deadline: float, expected_pr: int) -> bool:
    """Resolve the requested PR by number and check its actual current head and base."""
    if run["event"] == "push":
        return _default_push(run, repo, expected_pr)
    link = _linked_pr(run.get("pull_requests"), expected_pr)
    if link is None:
        return False
    pr = _api(ctx, f"{api}/pulls/{link['number']}", deadline)
    if not isinstance(pr, dict) or pr.get("number") != link["number"]:
        return False
    return _pr_identity(pr, link, repo, sha, run.get("head_branch"))


def _linked_pr(prs: Any, expected_pr: int) -> dict | None:
    """A single explicit linked PR matching the caller's target, if supplied."""
    if not isinstance(prs, list) or len(prs) != 1 or not isinstance(prs[0], dict):
        return None
    if not _target_number(prs[0].get("number"), expected_pr):
        return None
    return prs[0]


def _target_number(number: Any, expected_pr: int) -> bool:
    """An actual PR number and a valid optional target number; booleans are not ids."""
    return (type(expected_pr) is int and expected_pr >= 0 and _positive(number)
            and (expected_pr == 0 or number == expected_pr))


def _default_push(run: dict, repo: dict, expected_pr: int) -> bool:
    """Only an origin default-branch push, and never when certifying a target PR."""
    return (type(expected_pr) is int and expected_pr == 0
            and run.get("pull_requests") == [] and isinstance(repo.get("default_branch"), str)
            and bool(repo["default_branch"]) and run.get("head_branch") == repo["default_branch"])


def _pr_identity(pr: dict, link: dict, repo: dict, sha: str, branch: Any) -> bool:
    """The linked PR and live PR agree on origin ownership and current head."""
    if not all(_pr_part(pr.get(part), link.get(part), repo) for part in ("head", "base")):
        return False
    return (pr["head"].get("sha") == sha == link["head"].get("sha")
            and pr["head"].get("ref") == branch == link["head"].get("ref")
            and isinstance(branch, str) and bool(branch))


def _pr_part(actual: Any, associated: Any, repo: dict) -> bool:
    """Both API representations identify the same origin-owned PR head/base repo."""
    return (isinstance(actual, dict) and isinstance(associated, dict)
            and _repo(actual.get("repo"), repo["full_name"], repo["id"])
            and isinstance(associated.get("repo"), dict)
            and associated["repo"].get("id") == repo["id"])


def _jobs(value: Any, run: dict, sha: str, repo: str) -> bool:
    """All expected latest-attempt jobs, with complete list and per-job provenance."""
    jobs = _complete(value, "jobs")
    if not jobs or len(jobs) != len(_EXPECTED_JOBS):
        return False
    if {job.get("name") for job in jobs} != _EXPECTED_JOBS:
        return False
    expected = {"run_id": run["id"], "run_attempt": run["run_attempt"], "head_sha": sha,
                "run_url": f"https://api.github.com/repos/{repo}/actions/runs/{run['id']}",
                "status": "completed", "conclusion": "success"}
    return all(_job(job, expected) for job in jobs)


def _job(job: dict, expected: dict) -> bool:
    """One completed job from the certified run attempt, never a skipped job."""
    return (all(job.get(key) == value for key, value in expected.items())
            and isinstance(job.get("completed_at"), str) and bool(job["completed_at"]))


def _clean(ctx: GitContext, sha: str) -> bool:
    """Fail closed on dirty tracked/untracked material, submodules, or changed HEAD."""
    return (_git(ctx, ["rev-parse", "--verify", "HEAD"]).strip() == sha
            and _only_bookkeeping(_git(ctx, ["status", "--porcelain=v1", "-z",
                                             "--untracked-files=all", "--ignore-submodules=none"]))
            and _git(ctx, ["rev-parse", "--verify", "HEAD"]).strip() == sha)


def _only_bookkeeping(status: str) -> bool:
    """Ignore only inert untracked gate byproducts, never modified tracked state.

    This is deliberately narrower than delivery's founder-path filter and needs
    no import of delivery/evidence (which would cycle back through mergecheck).
    Porcelain -z plus untracked-files=all gives exact, unquoted individual paths.
    """
    return all(_inert_untracked(row) for row in status.split("\0") if row)


def _inert_untracked(row: str) -> bool:
    """An untracked attempt Markdown or failing-suite JSON, not code under .claude/."""
    if not row.startswith("?? "):
        return False
    path = row[3:]
    return (path == ".claude/claude-bestpractice/failing-suite.json"
            or (path.startswith(".claude/claude-bestpractice/attempts/") and path.endswith(".md")))


def _git(ctx: GitContext, args: list[str]) -> str:
    """A bounded read-only git call; failures never look like an empty clean status."""
    proc = subprocess.run(["git", *args], cwd=ctx.worktree_root, env=quiet_env(),
                          stdin=subprocess.DEVNULL, capture_output=True, timeout=30,
                          encoding="utf-8", errors="surrogateescape", check=True)
    return proc.stdout


def _parallel(*calls: Callable[[], Any]) -> list[Any]:
    """Independent read-only requests share the same deadline, not serial network latency."""
    with ThreadPoolExecutor(max_workers=len(calls)) as pool:
        pending = [pool.submit(call) for call in calls]
        return [future.result() for future in pending]


def _api(ctx: GitContext, endpoint: str, deadline: float) -> Any:
    """Read GitHub REST JSON within the caller's shared monotonic deadline."""
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise ValueError("GitHub verification deadline exhausted")
    proc = subprocess.run(
        ["gh", "api", "--hostname", "github.com", "--method", "GET", endpoint],
        cwd=ctx.worktree_root, stdin=subprocess.DEVNULL, capture_output=True, timeout=min(30, remaining),
        encoding="utf-8", errors="surrogateescape", check=True,
        env={**os.environ, "GH_PROMPT_DISABLED": "1", "GIT_TERMINAL_PROMPT": "0"},
    )
    return json.loads(proc.stdout)
