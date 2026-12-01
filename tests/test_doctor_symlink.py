"""Exercise the sibling-staging doctor probe through an alternate path to its checkout."""

import os
import runpy
from unittest import mock

from helpers import BIN, RepoCase


class TestDoctorSymlink(RepoCase):
    def test_sibling_lease_is_visible_through_a_symlink(self):
        alias = self.tmp / "repo-alias"
        alias.symlink_to(self.repo, target_is_directory=True)
        with mock.patch.dict(os.environ, {"CLAUDE_BESTPRACTICE_NO_HANDOVER": "1"}):
            doctor = runpy.run_path(str(BIN / "claude-bp-doctor"))
            doctor["isolate"](self.tmp / "home")
            reason = doctor["_refused_a_sweep"](alias)
        self.assertIn("theirs.py", reason)
        self.assertIn("git add -- mine.py", reason)
