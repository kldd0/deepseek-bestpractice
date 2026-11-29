"""Check setup from the worktree itself, including the first pre-push installation."""

import os
import shutil
from pathlib import Path

from helpers import BIN, RepoCase


class TestSetupOutput(RepoCase):
    def setup_text(self, host: str) -> str:
        self.write(".github/workflows/check.yml", "# CLAUDE_BESTPRACTICE_CI\n")
        home = self.tmp / "home"
        home.mkdir()
        git = shutil.which("git")
        self.assertIsNotNone(git, "setup requires Git")
        env = {
            "PATH": str(Path(git).parent),
            "CLAUDE_BESTPRACTICE_NO_HANDOVER": "1", "HOME": str(home),
            "USERPROFILE": str(home), "CLAUDE_CONFIG_DIR": str(home / ".claude"),
        }
        if os.name == "nt":
            env["SystemRoot"] = os.environ["SystemRoot"]
        if host == "dsh":
            env.update(DSH_SESSION_ID="setup-fixture", DSH_BESTPRACTICE_BIN=str(BIN))
        result = self.run_hook("setup", {"hook_event_name": "Setup"}, env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Checks now run locally before every push", result.stdout, result.stderr)
        return result.stdout

    def test_dsh_does_not_require_a_global_cli(self):
        text = self.setup_text("dsh")
        self.assertIn("DeepSeek Bestpractice is set up", text)
        self.assertIn("/bp-status", text)
        self.assertNotIn("claude-bp-ci", text)

    def test_claude_keeps_the_existing_cli_hints(self):
        text = self.setup_text("")
        self.assertIn("claude-bestpractice is set up", text)
        self.assertIn("claude-bp-ci status", text)
        self.assertIn("claude-bp-ci github", text)
