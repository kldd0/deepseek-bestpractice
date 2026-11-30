"""Check setup from the worktree itself, including the first pre-push installation."""

import os
import shutil
from pathlib import Path

from helpers import BIN, RepoCase, make_repo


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

    def test_queued_dsh_setup_refuses_a_different_execution_directory(self):
        other = make_repo(self.tmp, name="other")

        def snapshot(repo: Path) -> dict:
            return {p.relative_to(repo): p.read_bytes() if p.is_file() else None
                    for p in repo.rglob("*")}

        before = [snapshot(repo) for repo in (self.repo, other)]
        result = self.run_hook("setup", {"hook_event_name": "Setup", "dsh_setup": True,
                                        "cwd": str(self.repo)}, cwd=other,
                               env={**os.environ, "CLAUDE_BESTPRACTICE_NO_HANDOVER": "1"})
        self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
        self.assertIn("working directory changed", result.stderr)
        self.assertEqual(before, [snapshot(repo) for repo in (self.repo, other)])

    def test_claude_keeps_the_existing_cli_hints(self):
        text = self.setup_text("")
        self.assertIn("claude-bestpractice is set up", text)
        self.assertIn("claude-bp-ci status", text)
        self.assertIn("claude-bp-ci github", text)
