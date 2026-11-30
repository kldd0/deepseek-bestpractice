"""Independent GitHub reads must overlap rather than multiply a gate's time budget."""

from copy import deepcopy
import threading
import unittest

from helpers import LIB
from claude_bestpractice import hosted


class TestParallelHostedReads(unittest.TestCase):
    def test_requests_overlap_and_results_keep_request_order(self):
        ready = threading.Barrier(3)

        def request(index):
            ready.wait(timeout=2)
            return index

        self.assertEqual([0, 1, 2], hosted._parallel(
            lambda: request(0), lambda: request(1), lambda: request(2)))

    def test_same_run_binds_immutable_pr_association_not_just_sha(self):
        run = {"id": 1, "run_number": 1, "run_attempt": 1, "head_sha": "a" * 40,
               "workflow_id": 2, "status": "completed", "conclusion": "success",
               "event": "pull_request", "head_branch": "topic", "pull_requests": [{
                   "number": 1,
                   "head": {"sha": "a" * 40, "ref": "topic", "repo": {"id": 9}},
                   "base": {"ref": "main", "repo": {"id": 9}},
               }]}
        self.assertTrue(hosted._same_run(run, deepcopy(run)))
        variants = [dict(run, event="push"), dict(run, head_branch="other")]
        for part, key, value in (("head", "sha", "b" * 40), ("head", "ref", "other"),
                                 ("head", "repo", {"id": 8}), ("base", "ref", "other"),
                                 ("base", "repo", {"id": 8})):
            changed = deepcopy(run)
            changed["pull_requests"][0][part][key] = value
            variants.append(changed)
        changed = deepcopy(run)
        changed["pull_requests"][0]["number"] = 2
        variants.append(changed)
        for changed in variants:
            with self.subTest(changed=changed):
                self.assertFalse(hosted._same_run(run, changed))

    def test_transport_error_is_not_swallowed(self):
        def failed():
            raise ValueError("unavailable evidence")

        with self.assertRaisesRegex(ValueError, "unavailable evidence"):
            hosted._parallel(lambda: "other evidence", failed)
