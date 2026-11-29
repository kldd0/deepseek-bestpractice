"""DSH reuses the gates, not the Claude installation or process identity."""

import json
import os
import subprocess
import sys
from unittest import mock

from helpers import BIN, RepoCase, gate_module, sid
from claude_bestpractice import ci, config, hookio, host, sessions, store, upgrade, worktree


class TestDSHHost(RepoCase):
    def setUp(self):
        super().setUp()
        self.home = self.tmp / "home"
        self.home.mkdir()
        env = mock.patch.dict(os.environ, {"BESTPRACTICE_HOST": "dsh", "DSH_SESSION_ID": "left",
            "DSH_BESTPRACTICE_BIN": str(BIN), "HOME": str(self.home), "USERPROFILE": str(self.home),
            "XDG_STATE_HOME": str(self.home / "state"), "XDG_CACHE_HOME": str(self.home / "cache"),
            "CLAUDE_CODE_SESSION_ID": "not-this-chat"})
        env.start()
        self.addCleanup(env.stop)

    def test_the_cli_uses_its_dsh_chat_not_the_host_pid_or_an_inherited_claude_id(self):
        with mock.patch.dict(os.environ, {"BESTPRACTICE_HOST": ""}):
            self.assertEqual(hookio.current_session_id(str(self.repo)), sid(self.repo, "left"))
            with mock.patch.dict(os.environ, {"DSH_BESTPRACTICE_BIN": ""}):
                self.assertFalse(host.dsh())
                self.assertEqual(host.chat_id(), "not-this-chat")
        ctx = self.ctx()
        a, b = (sessions.own_record(ctx, sid(self.repo, chat)) for chat in ("left", "right"))
        self.assertEqual(a.pid, b.pid)
        self.assertTrue(sessions.is_live(ctx, a))
        self.assertEqual({a.session_id}, sessions.identities(ctx, a.session_id, its_past=True))
        self.assertEqual(2, len(sessions.one_per_session([a, b])))
        self.assertIsNone(sessions.acquire_lease(ctx, a.session_id, "shared"))
        self.assertEqual(a.session_id, sessions.acquire_lease(ctx, b.session_id, "shared"))

    def test_claude_switches_do_not_disable_dsh_and_repo_config_still_does(self):
        self.write(".claude/settings.local.json", json.dumps({"enabledPlugins": {config.PLUGIN_KEY: False}}))
        settings = gate_module("claude-bp-mod")._settings
        self.assertTrue(settings(self.ctx())["enforcing"])
        self.assertFalse(settings(None)["enforcing"])
        self.configure(enabled=False)
        self.assertFalse(settings(self.ctx())["enforcing"])

    def test_start_and_setup_do_not_repair_claude_settings_or_follow_another_install(self):
        profile = self.home / ".claude"
        profile.mkdir()
        (profile / "settings.json").write_text('{"marker":"keep"}')
        (self.home / ".claude.json").write_text('{"projects":{}}')
        self.write(".claude/rules/product.md", "Product fact for DSH.")
        event = {"session_id": "left"}
        started = self.run_hook("session-start", {**event, "hook_event_name": "SessionStart"})
        self.assertIn("Product fact for DSH.", started.stdout, started.stderr)
        setup = self.run_hook("setup", {**event, "hook_event_name": "Setup"})
        self.assertIn("DeepSeek Bestpractice is set up", setup.stdout, setup.stderr)
        self.assertIn("/bp-status", setup.stdout)
        self.assertNotIn("claude-bp status", setup.stdout)
        self.assertFalse(worktree.trust(str(self.repo)))
        with mock.patch.object(upgrade, "install_root", side_effect=AssertionError):
            upgrade.handover(BIN / "session-start")
            self.assertEqual("", upgrade.stale_line())
        for command in (("settings", "apply"), ("policy", "--prune"), ("statusline", "--install"), ("adopt",)):
            done = subprocess.run([sys.executable, str(BIN / "claude-bp"), *command],
                                  cwd=self.repo, capture_output=True, text=True, timeout=15)
            self.assertNotEqual(done.returncode, 0)
            self.assertIn("not used in DSH", done.stderr)
        self.assertEqual('{"projects":{}}', (self.home / ".claude.json").read_text())
        self.assertEqual('{"marker":"keep"}', (profile / "settings.json").read_text())
        self.assertEqual([profile / "settings.json"], list(profile.rglob("*")))

    def test_observing_a_worktree_follows_only_the_callers_real_checkout(self):
        ctx = self.ctx()
        root = sessions.own_record(ctx, sid(self.repo, "left"))
        sessions.instruct(ctx, root.session_id, ["code.py"], "the caller's task")
        tree = self.add_worktree("feature")
        payload = {"session": "left", "path": str(tree), "cwd": str(tree)}
        def observe(cwd, data):
            subprocess.run([sys.executable, str(BIN / "claude-bp-mod"), "worktree-observed"],
                           input=json.dumps(data), text=True, capture_output=True, cwd=cwd, check=True)
        identity = sid(tree, "left")
        observe(self.repo, payload)
        observe(tree, {**payload, "session": "right"})
        self.assertIsNone(sessions.get(ctx, identity))
        self.assertIsNone(sessions.get(ctx, sid(tree, "right")))
        observe(tree, payload)
        self.assertEqual("the caller's task", sessions.get(ctx, identity).task_statement)
        self.assertEqual({root.session_id, identity}, sessions.identities(ctx, identity, proven=True))
        self.assertFalse(store.tier_b(ctx, "worktrees").exists())
        self.assertFalse((self.home / ".claude.json").exists())

    def test_the_generated_hook_binds_every_cli_and_leaves_the_other_hosts_hook_alone(self):
        ctx = self.ctx()
        body = ci.hook_body(ctx)
        self.assertIn(ci.DSH_MARKER, body)
        self.assertNotIn("$(claude-bp-ci --print-test-command", body)
        for line in body.splitlines():
            if "claude-bp-ci" in line and " --" in line and not line.startswith("#"):
                self.assertIn(str(BIN / "claude-bp-ci"), line)
        path = ci.hook_path(ctx)
        legacy = ci.MARKER + "\n" + ci.STAMP + " 1\n"
        path.write_text(legacy)
        self.assertFalse(ci.ensure(ctx)[0])
        self.assertFalse(ci.install(ctx)[0])
        self.assertFalse(ci.remove(ctx)[0])
        self.assertEqual(legacy, path.read_text())
