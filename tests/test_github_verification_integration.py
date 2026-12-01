"""Hosted verification changes its source, not the local history or founder acceptance."""

import json
import os
import shlex
from unittest import mock

from helpers import RepoCase, git, stub_program
from test_pullrequest import TranscriptCase
from test_the_founder_speaks import a_session_over_a_slow_suite
from claude_bestpractice import delivery, evidence, mergecheck, store


class TestGithubStop(RepoCase):
    def test_both_stop_entrypoints_leave_the_suite_and_local_records_untouched(self):
        transcript = a_session_over_a_slow_suite(self)
        self.configure(verification_mode="github", clean_rerun=True, notes_after_calls=0)
        marker = self.tmp / "suite-started"
        self.write("tests/test_slow.py", "from pathlib import Path\n"
                   + "Path(" + repr(str(marker)) + ").write_text('ran')\n")
        self.write("app.py", "VERSION = 1\n")
        self.commit("source selection and work")
        ctx = self.ctx()
        evidence.record_red(ctx, ["npm", "test"], "stopped fixture run", executed=1)
        red_path = store.tier_a(ctx, evidence.RED_SUITE_FILE)
        before = red_path.read_bytes()
        for entry in ("evidence-gate", "evidence-gate-after-the-turn"):
            with self.subTest(entry=entry):
                result = self.run_hook(entry, {"session_id": "s1", "hook_event_name": "Stop",
                    "stop_hook_active": False, "transcript_path": str(transcript)},
                    env={**os.environ, "CLAUDE_BESTPRACTICE_NO_HANDOVER": "1"})
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertIn("local tests were not run", result.stderr)
                self.assertFalse(marker.exists())
                self.assertEqual(before, red_path.read_bytes())
                self.assertIsNone(evidence.last_green(ctx))
                self.assertFalse(delivery._unverified_here(ctx))

    def test_explicit_verify_does_not_override_the_selected_source(self):
        self.configure(verification_mode="github")
        ctx = self.ctx()
        evidence.record_red(ctx, ["npm", "test"], "stopped fixture run", executed=1)
        before = store.tier_a(ctx, evidence.RED_SUITE_FILE).read_bytes()
        with mock.patch.object(evidence, "_clearing_run", side_effect=AssertionError("local used")):
            named, verdict, cleared = evidence.verify_now(ctx)
        self.assertIn("verification_mode github", named)
        self.assertIsNone(verdict)
        self.assertFalse(cleared)
        self.assertEqual(before, store.tier_a(ctx, evidence.RED_SUITE_FILE).read_bytes())

    def test_readiness_does_not_require_a_local_run_before_opening_ci_pr(self):
        self.configure(verification_mode="github")
        self.commit("configure github source")
        ctx = self.ctx()
        evidence.record_red(ctx, ["npm", "test"], "stopped fixture run", executed=1)
        with mock.patch.object(evidence, "red_problem", side_effect=AssertionError("local red used")), \
                mock.patch.object(evidence, "unproven", side_effect=AssertionError("local proof used")):
            delivery.ready(ctx, "main")
        self.assertIsNotNone(evidence.red(ctx))


class TestUnknownGithubTarget(TranscriptCase):
    def test_real_pretool_rejects_an_unregistered_target_despite_spoof_green(self):
        self.configure(verification_mode="github")
        self.commit("select github verification")
        git(["remote", "add", "origin", "https://github.com/o/r.git"], self.repo)
        stubs = self.tmp / "stubs"
        stubs.mkdir()
        fake = json.dumps({"headRefOid": self.ctx().head,
                           "statusCheckRollup": [{"conclusion": "SUCCESS"}]})
        stub_program(stubs, "gh", "#!/bin/sh\nprintf '%s' " + shlex.quote(fake) + "\n")
        self.start()
        self.accept()
        with mock.patch.dict(os.environ, PATH=str(stubs) + os.pathsep + os.environ.get("PATH", "")):
            for name, args in (
                ("Bash", {"command": "gh pr merge 777 --squash"}),
                ("mcp__github__merge_pull_request", {"owner": "o", "repo": "r", "pullNumber": 777}),
            ):
                with self.subTest(route=name):
                    result = self.tool(name, args)
                    self.assertEqual("deny", self.decision(result), self.reason(result))
                    self.assertIn("registered target PR", self.reason(result))


class TestPinnedGithubMerge(RepoCase):
    def test_judge_requires_hosted_proof_and_never_asks_local_helpers(self):
        from claude_bestpractice import hosted

        self.configure(verification_mode="github")
        ctx = self.ctx()
        head = "a" * 40
        command = f"gh pr merge 1 --merge --match-head-commit {head}"
        with mock.patch.object(mergecheck, "_diff_of", return_value=mergecheck._Diff("", head, {})), \
                mock.patch.object(mergecheck, "_behind"), \
                mock.patch.object(mergecheck, "_green_at_head", side_effect=AssertionError("local used")), \
                mock.patch.object(mergecheck, "_github", side_effect=AssertionError("advisory used")), \
                mock.patch.object(hosted, "problem", return_value="CI pending") as proof:
            judged = mergecheck.judge(ctx, {"number": 1}, "main", ctx.branch, "s1", "", command)
        self.assertIn("CI pending", judged.problems)
        self.assertEqual((ctx, head), proof.call_args.args)
        self.assertTrue(proof.call_args.kwargs["require_clean"])
        self.assertEqual(1, proof.call_args.kwargs["expected_pr"])

    def test_unknown_head_fails_closed_in_github_mode(self):
        self.configure(verification_mode="github")
        ctx = self.ctx()
        with mock.patch.object(mergecheck, "_diff_of", return_value=mergecheck._Diff("", "", {})):
            judged = mergecheck.judge(ctx, {}, "main", ctx.branch, "s1", "")
        self.assertTrue(judged.problems)

    def test_conditional_merge_requires_one_real_matching_flag(self):
        head = "a" * 40
        for command, expected in (
            (f"gh pr merge 1 --merge --match-head-commit {head}", True),
            (f"gh pr merge 1 --match-head-commit={head}", True),
            ("gh pr merge 1 --merge", False),
            (f"gh pr merge 1 --subject '--match-head-commit={head}'", False),
            (f"gh pr merge 1 --match-head-commit {head} --match-head-commit {head}", False),
            ("gh pr merge 1 --match-head-commit " + "b" * 40, False),
        ):
            with self.subTest(command=command):
                self.assertEqual(expected, mergecheck._pins_head(command, head))
