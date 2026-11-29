"""Bound the edit-loop test groups without weakening the serial release check."""

import os
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import suppress
from textwrap import dedent
from pathlib import Path
from unittest.mock import patch

from tools import run_tests


@unittest.skipUnless(os.name == "posix", "bounded groups require POSIX process groups")
class TestBoundedShards(unittest.TestCase):
    def test_timeout_and_failures_are_not_successes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name, body in [("test_quick", "pass"), ("test_bad", "self.fail('marker')"),
                               ("test_slow", "import time; time.sleep(30)")]:
                (root / (name + ".py")).write_text(
                    "import unittest\nclass Case(unittest.TestCase):\n    def test_method(self):\n        " + body + "\n"
                )
            with patch.object(run_tests, "TESTS", root), patch.object(run_tests, "ROOT", root):
                self.assertEqual(run_tests.bounded_module("test_quick", 10)[0], 0)
                status, output = run_tests.bounded_module("test_bad", 10)
                self.assertNotEqual(status, 0)
                self.assertIn("marker", output)
                self.assertEqual(run_tests.bounded_module("test_slow", 0.2)[0], 124)

    def test_each_case_has_its_own_budget_without_repeating_fixtures(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "test_multi.py").write_text(dedent('''\
                import time
                import unittest

                def setUpModule():
                    global calls
                    calls = []

                def tearDownModule():
                    assert calls == ['a', 'b', 'c'], calls

                class Case(unittest.TestCase):
                    @classmethod
                    def setUpClass(cls):
                        time.sleep(0.3)

                    def test_a(self):
                        time.sleep(0.3)
                        calls.append('a')

                    def test_b(self):
                        time.sleep(0.3)
                        calls.append('b')

                    def test_c(self):
                        time.sleep(0.3)
                        calls.append('c')
            '''))
            with patch.object(run_tests, "TESTS", root), patch.object(run_tests, "ROOT", root):
                self.assertEqual(run_tests.bounded_module("test_multi", 0.8), (0, ""))

    def test_hung_fixture_and_test_cleanup_have_deadlines(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name, source, phase in [
                ("test_import", "time.sleep(30)", "loading"),
                ("test_setup", "def setUpModule(): time.sleep(30)", "fixtures"),
                ("test_teardown", "def tearDownModule(): time.sleep(30)", "fixtures"),
                ("test_cleanup", "class Cleanup(Case):\n"
                 "    def test_cleanup(self): self.addCleanup(time.sleep, 30)", "test_cleanup"),
            ]:
                with self.subTest(name=name), patch.object(run_tests, "TESTS", root), \
                        patch.object(run_tests, "ROOT", root):
                    (root / (name + ".py")).write_text(
                        "import time\nimport unittest\nclass Case(unittest.TestCase):\n"
                        "    def test_pass(self): pass\n" + source + "\n"
                    )
                    status, output = run_tests.bounded_module(name, 0.3)
                    self.assertEqual(status, 124)
                    self.assertIn(phase, output)

    def assert_groups_stopped(self, ready):
        import fcntl

        for path in [*ready, *(p.with_suffix(".worker") for p in ready)]:
            # Lock release proves exit even if orphaned grandchildren are zombies.
            with path.open() as handle:
                deadline = time.monotonic() + 1
                while True:
                    try:
                        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        break
                    except BlockingIOError:
                        self.assertLess(time.monotonic(), deadline, path.name)
                        time.sleep(0.02)

    def wait_for_workers(self, root):
        ready = [root / (name + ".ready") for name in ("test_a", "test_b")]
        deadline = time.monotonic() + 5
        while not all(p.exists() and p.read_text().endswith("\n") for p in ready):
            self.assertLess(time.monotonic(), deadline, "workers did not start")
            time.sleep(0.02)
        return ready

    def clean_groups(self, root, runner):
        if runner.poll() is None:
            runner.kill()
        for path in root.glob("*.ready"):
            if pgid := path.read_text().strip():
                with suppress(ProcessLookupError, PermissionError):
                    os.killpg(int(pgid), signal.SIGKILL)

    def test_signals_stop_active_groups_and_leave_the_queue_unstarted(self):
        for sig in (signal.SIGINT, signal.SIGTERM):
            with self.subTest(signal=sig), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                for name in ("test_a", "test_b"):
                    (root / (name + ".py")).write_text(dedent('''\
                        import fcntl, os, signal, subprocess, sys, time, unittest

                        class Case(unittest.TestCase):
                            def test_hang(self):
                                signal.signal(signal.SIGTERM, signal.SIG_IGN)
                                with open(__name__ + '.worker', 'w') as worker:
                                    fcntl.flock(worker, fcntl.LOCK_EX)
                                    subprocess.Popen([sys.executable, '-c',
                                        'import fcntl, os, sys, time; '
                                        'f = open(sys.argv[1], "w"); fcntl.flock(f, fcntl.LOCK_EX); '
                                        'print(os.getpgrp(), file=f, flush=True); '
                                        'time.sleep(30)', __name__ + '.ready'])
                                    time.sleep(30)
                    '''))
                queued = root / "queued"
                (root / "test_c.py").write_text("open('queued', 'w').close()\n")
                script = (
                    "import sys; from pathlib import Path; from tools import run_tests as r; "
                    "r.ROOT = r.TESTS = Path(sys.argv.pop(1)); raise SystemExit(r.main())"
                )
                cmd = [sys.executable, "-c", script, tmp, "--minutes", "10", "-j", "2"]
                with subprocess.Popen(cmd, cwd=run_tests.ROOT,
                                      start_new_session=True, stdout=subprocess.PIPE,
                                      stderr=subprocess.STDOUT, text=True) as runner:
                    try:
                        ready = self.wait_for_workers(root)
                        if sig == signal.SIGINT:
                            os.killpg(runner.pid, sig)  # Terminal Ctrl+C targets the foreground group.
                        else:
                            runner.send_signal(sig)
                        out, _ = runner.communicate(timeout=3)
                        self.assertEqual(runner.returncode, 128 + sig, out)
                        self.assert_groups_stopped(ready)
                        self.assertFalse(queued.exists())
                    except BaseException:
                        self.clean_groups(root, runner)
                        raise
