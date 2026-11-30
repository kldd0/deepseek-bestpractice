"""Hosted proof must fail closed without changing any local evidence."""

from copy import deepcopy
from pathlib import Path
import subprocess
import time
import unittest
from unittest.mock import patch

from helpers import RepoCase, gate_module, git
from claude_bestpractice import config, hosted
from claude_bestpractice.gitctx import GitContext


class TestHostedVerification(unittest.TestCase):
    def setUp(self):
        self.sha = "a" * 40
        self.ctx = GitContext(Path.cwd(), Path.cwd() / ".git", self.sha, "topic", False)
        self.repo = {"id": 10, "full_name": "owner/project", "default_branch": "main"}
        self.workflow = {"id": 20, "path": ".github/workflows/check.yml", "state": "active"}
        head = {"sha": self.sha, "ref": "topic", "repo": self.repo}
        base = {"sha": "b" * 40, "ref": "main", "repo": self.repo}
        self.pr = {"number": 7, "head": deepcopy(head), "base": deepcopy(base)}
        self.run = {
            "id": 30, "run_number": 3, "run_attempt": 1,
            "workflow_id": 20, "path": ".github/workflows/check.yml", "head_sha": self.sha,
            "repository": self.repo, "head_repository": self.repo, "head_branch": "topic",
            "event": "pull_request", "status": "completed", "conclusion": "success",
            "pull_requests": [{"number": 7, "head": head, "base": base}],
        }
        # Actions associations use a compact repo shape, unlike the live PR API.
        for part in ("head", "base"):
            self.run["pull_requests"][0][part]["repo"] = {
                "id": 10, "name": "project", "url": "https://api.github.com/repos/owner/project"}
        self.jobs = {"total_count": 19, "jobs": [
            {"id": 100 + i, "name": name, "run_id": 30, "run_attempt": 1,
             "run_url": "https://api.github.com/repos/owner/project/actions/runs/30",
             "head_sha": self.sha, "status": "completed", "conclusion": "success",
             "completed_at": "2026-01-01T00:00:00Z"}
            for i, name in enumerate(sorted(hosted._EXPECTED_JOBS))
        ]}
        self.runs = {"total_count": 1, "workflow_runs": [deepcopy(self.run)]}
        self.calls = []
        self.api_patch = patch.object(hosted, "_api", side_effect=self.api)
        self.api_patch.start()
        self.addCleanup(self.api_patch.stop)
        self.git_patch = patch.object(hosted, "_git", side_effect=self.git)
        self.git_patch.start()
        self.addCleanup(self.git_patch.stop)

    def git(self, ctx, args):
        self.assertEqual(self.ctx, ctx)
        if args[:2] == ["remote", "get-url"]:
            return "git@github.com:owner/project.git\n"
        if args[0] == "rev-parse":
            return self.sha + "\n"
        if args[0] == "status":
            return ""
        raise AssertionError(args)

    def api(self, ctx, endpoint, deadline):
        self.assertEqual(self.ctx, ctx)
        self.calls.append(endpoint)
        self.assertGreater(deadline, time.monotonic())
        if endpoint == "repos/owner/project":
            return deepcopy(self.repo)
        if "/workflows/check.yml" in endpoint:
            return deepcopy(self.workflow)
        if "/workflows/20/runs?" in endpoint:
            self.assertIn("head_sha=" + self.sha, endpoint)
            self.assertNotIn("status=", endpoint)
            return deepcopy(self.runs)
        if endpoint.endswith("/pulls/7"):
            return deepcopy(self.pr)
        if "/jobs?" in endpoint:
            self.assertIn("filter=latest", endpoint)
            self.assertIn("per_page=100&page=1", endpoint)
            return deepcopy(self.jobs)
        if endpoint.endswith("/runs/30"):
            return deepcopy(self.run)
        raise AssertionError(endpoint)

    def test_exact_current_pr_run_is_accepted(self):
        self.assertEqual("", hosted.problem(self.ctx, require_clean=True))
        self.assertEqual(2, sum("/pulls/7" in call for call in self.calls))

    def test_push_is_only_trusted_on_origin_default_branch(self):
        self.run.update(event="push", head_branch="main", pull_requests=[])
        self.runs["workflow_runs"] = [deepcopy(self.run)]
        self.assertEqual("", hosted.problem(self.ctx))
        self.run["head_branch"] = "topic"
        self.runs["workflow_runs"] = [deepcopy(self.run)]
        self.assertTrue(hosted.problem(self.ctx))

    def test_requested_pr_must_be_the_linked_current_pr(self):
        self.assertEqual("", hosted.problem(self.ctx, expected_pr=7))
        for number in (8, -1, True, "7"):
            self.assertTrue(hosted.problem(self.ctx, expected_pr=number))
        self.run.update(event="push", head_branch="main", pull_requests=[])
        self.runs["workflow_runs"] = [deepcopy(self.run)]
        self.assertTrue(hosted.problem(self.ctx, expected_pr=7))

    def test_metadata_must_match_origin_workflow_sha_and_event(self):
        original = deepcopy(self.run)
        changes = {
            "head_sha": "b" * 40, "workflow_id": 999, "path": ".github/workflows/other.yml",
            "event": "pull_request_target", "status": "in_progress", "conclusion": "failure",
            "repository": {"id": 11, "full_name": "other/project"},
            "head_repository": {"id": 11, "full_name": "owner/project"},
            "pull_requests": [], "head_branch": "another",
        }
        for key, value in changes.items():
            with self.subTest(key=key):
                self.run = {**deepcopy(original), key: value}
                self.runs["workflow_runs"] = [deepcopy(self.run)]
                self.assertTrue(hosted.problem(self.ctx))

    def test_missing_run_metadata_fails_closed(self):
        original = deepcopy(self.run)
        for key in original:
            with self.subTest(key=key):
                self.run = deepcopy(original)
                del self.run[key]
                self.assertTrue(hosted.problem(self.ctx))

    def test_pr_number_and_actual_current_head_are_required(self):
        original = deepcopy(self.pr)
        for mutation in (lambda p: p.update(number=8),
                         lambda p: p["head"].update(sha="b" * 40),
                         lambda p: p["head"].update(ref="other"),
                         lambda p: p["base"].update(repo={"id": 88, "full_name": "fork/repo"}),
                         lambda p: p["head"].update(repo={"id": 88, "full_name": "fork/repo"})):
            self.pr = deepcopy(original)
            mutation(self.pr)
            self.assertTrue(hosted.problem(self.ctx))

    def test_every_job_has_exact_provenance_and_success(self):
        original = deepcopy(self.jobs)
        for key, value in {"run_id": 99, "run_attempt": 2, "head_sha": "b" * 40,
                           "run_url": "https://api.github.com/repos/fork/repo/actions/runs/30",
                           "status": "queued", "conclusion": "skipped", "completed_at": "",
                           "name": "unrelated"}.items():
            with self.subTest(key=key):
                self.jobs = deepcopy(original)
                self.jobs["jobs"][0][key] = value
                self.assertTrue(hosted.problem(self.ctx))
        for key in original["jobs"][0]:
            with self.subTest(missing=key):
                self.jobs = deepcopy(original)
                del self.jobs["jobs"][0][key]
                self.assertTrue(hosted.problem(self.ctx))

    def test_empty_truncated_duplicate_and_missing_shards_refused(self):
        original = deepcopy(self.jobs)
        variants = [None, {}, {"total_count": 0, "jobs": []},
                    {"total_count": 20, "jobs": original["jobs"]},
                    {"total_count": 18, "jobs": original["jobs"][:-1]}]
        duplicate = deepcopy(original)
        duplicate["jobs"][1] = deepcopy(duplicate["jobs"][0])
        variants.append(duplicate)
        duplicate_name = deepcopy(original)
        duplicate_name["jobs"][1]["name"] = duplicate_name["jobs"][0]["name"]
        variants.append(duplicate_name)
        for jobs in variants:
            with self.subTest(jobs=jobs):
                self.jobs = jobs
                self.assertTrue(hosted.problem(self.ctx))

    def test_newer_failure_or_running_run_never_reuses_old_success(self):
        for status, conclusion in (("completed", "failure"), ("in_progress", None)):
            newer = {**self.run, "id": 31, "run_number": 4, "status": status, "conclusion": conclusion}
            self.runs = {"total_count": 2, "workflow_runs": [deepcopy(self.run), newer]}
            self.assertTrue(hosted.problem(self.ctx))

    def test_stale_list_and_stale_rerun_attempt_are_refused(self):
        self.runs["workflow_runs"][0]["run_attempt"] = 2
        self.assertTrue(hosted.problem(self.ctx))
        self.runs = {"total_count": 2, "workflow_runs": [deepcopy(self.run)]}
        self.assertTrue(hosted.problem(self.ctx))

    def test_new_run_or_pr_movement_during_lookup_invalidates_proof(self):
        original_api = self.api
        def moving(ctx, endpoint, deadline):
            result = original_api(ctx, endpoint, deadline)
            if "/jobs?" in endpoint:
                self.pr["head"]["sha"] = "b" * 40
            return result
        with patch.object(hosted, "_api", side_effect=moving):
            self.assertTrue(hosted.problem(self.ctx))
        self.pr["head"]["sha"] = self.sha
        def rerun(ctx, endpoint, deadline):
            result = original_api(ctx, endpoint, deadline)
            if "/jobs?" in endpoint:
                self.run["run_attempt"] = 2
            return result
        with patch.object(hosted, "_api", side_effect=rerun):
            self.assertTrue(hosted.problem(self.ctx))

    def test_no_data_errors_and_invalid_shas_refused(self):
        for error in (OSError("no gh"), ValueError("invalid json"),
                      subprocess.TimeoutExpired("gh", 1), subprocess.CalledProcessError(1, "gh")):
            with patch.object(hosted, "_api", side_effect=error):
                self.assertTrue(hosted.problem(self.ctx))
        with patch.object(hosted, "_api", return_value=None):
            self.assertTrue(hosted.problem(self.ctx))
        for sha in ("HEAD", "abc", "a" * 39, "a" * 41, "a" * 40 + "\n"):
            self.assertTrue(hosted.problem(self.ctx, head=sha))
        self.assertTrue(hosted.problem(GitContext(Path.cwd(), Path.cwd(), "", "", False)))

    def test_dirty_and_actual_head_not_cached_context(self):
        original = self.git
        for dirty in (" M tracked.py\0", "?? new.py\0", "M  staged.py\0"):
            with patch.object(hosted, "_git", side_effect=lambda c, a: dirty if a[0] == "status" else original(c, a)):
                self.assertTrue(hosted.problem(self.ctx, require_clean=True))
        with patch.object(hosted, "_git", side_effect=lambda c, a: "b" * 40 if a[0] == "rev-parse" else original(c, a)):
            self.assertTrue(hosted.problem(self.ctx, require_clean=True))
        with patch.object(hosted, "_git", side_effect=subprocess.CalledProcessError(1, "git")):
            self.assertTrue(hosted.problem(self.ctx, require_clean=True))

    def test_untrusted_origin_and_empty_runs_are_refused(self):
        for origin in ("https://evil.example/owner/project.git", "https://github.com.evil/owner/project",
                       "https://github.com/owner/project?redirect=evil", "file:///tmp/project"):
            with patch.object(hosted, "_git", return_value=origin):
                self.assertTrue(hosted.problem(self.ctx))
        for runs in (None, {}, {"total_count": 0, "workflow_runs": []}):
            self.runs = runs
            self.assertTrue(hosted.problem(self.ctx))

    def test_tree_becoming_dirty_during_network_lookup_is_refused(self):
        original = self.git
        statuses = iter(("", "?? new.py\\0"))
        with patch.object(hosted, "_git", side_effect=lambda c, a: next(statuses) if a[0] == "status" else original(c, a)):
            self.assertTrue(hosted.problem(self.ctx, require_clean=True))

    def test_transport_uses_explicit_host_get_and_shared_deadline(self):
        self.api_patch.stop()
        with patch.object(hosted.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "{}")) as call:
            hosted._api(self.ctx, "repos/owner/project", time.monotonic() + 0.5)
            self.assertIn("github.com", call.call_args.args[0])
            self.assertIn("GET", call.call_args.args[0])
            self.assertLessEqual(call.call_args.kwargs["timeout"], 0.5)
            with self.assertRaises(ValueError):
                hosted._api(self.ctx, "repos/owner/project", time.monotonic() - 1)


class TestHostedTree(RepoCase):
    def test_only_inert_untracked_metadata_is_ignored(self):
        ctx = self.ctx()
        self.write(".claude/claude-bestpractice/attempts/0001-example.md", "historical failure\n")
        self.write(".claude/claude-bestpractice/failing-suite.json", "{\"red\": true}\n")
        self.assertTrue(hosted._clean(ctx, ctx.head))
        self.write(".claude/claude-bestpractice/attempts/test_source.py", "assert False\n")
        self.assertFalse(hosted._clean(ctx, ctx.head))
        self.commit()
        ctx = self.ctx()
        self.write(".claude/claude-bestpractice/attempts/0001-example.md", "changed tracked material\n")
        self.assertFalse(hosted._clean(ctx, ctx.head))

    def test_real_tracked_untracked_and_staged_changes_are_dirty(self):
        self.write("source.py", "x = 1\n")
        sha = self.commit()
        ctx = self.ctx()
        self.assertTrue(hosted._clean(ctx, sha))
        self.write("source.py", "x = 2\n")
        self.assertFalse(hosted._clean(ctx, sha))
        git(["add", "source.py"], self.repo)
        self.assertFalse(hosted._clean(ctx, sha))
        sha = self.commit()
        self.write("new_test.py", "x = 3\n")
        self.assertFalse(hosted._clean(ctx, sha))
        self.commit()
        self.assertFalse(hosted._clean(ctx, sha))


class TestHostedConfig(RepoCase):
    def test_loading_valid_mode_and_invalid_default(self):
        self.configure(verification_mode="github")
        self.assertEqual("github", config.load(self.ctx()).verification_mode)
        self.configure(verification_mode="unknown")
        cfg, complaints = config.load_checked(self.ctx())
        self.assertEqual("local", cfg.verification_mode)
        self.assertTrue(any("verification_mode" in complaint for complaint in complaints))

    def test_existing_set_authorization_is_required_and_consumed(self):
        cli = gate_module("claude-bp")
        ctx = self.ctx()
        self.assertEqual(1, cli.cmd_set(ctx, "verification_mode", "github"))
        self.assertEqual("local", config.load(ctx).verification_mode)
        config.record_switches(ctx, config.switches_in("verification_mode github"))
        self.assertEqual(0, cli.cmd_set(ctx, "verification_mode", "github"))
        self.assertEqual("github", config.load(ctx).verification_mode)
        self.assertIsNone(config.asked_for(ctx, "verification_mode"))
        self.assertEqual(1, cli.cmd_set(ctx, "verification_mode", "local"))

    def test_mode_default_roundtrip_and_literal_grant(self):
        self.assertEqual("local", config.Config().verification_mode)
        self.assertEqual("local", config.Config().to_dict()["verification_mode"])
        self.assertEqual(("github", ""), config.coerce("verification_mode", "github"))
        self.assertEqual({"verification_mode": "github"}, config.switches_in("verification_mode github"))
        self.assertEqual({}, config.switches_in("давай без локального прогона тестов"))
        self.assertEqual({}, config.switches_in("Please use GitHub CI instead of local tests"))
        self.assertNotIn("verification_mode", config.EVIDENCE_KEYS)
        self.assertIn("verification_mode", config._EXPECTED)
        for value in ("off", "auto", "GITHUB", True, 1, [], None):
            self.assertTrue(config.coerce("verification_mode", value)[1])
