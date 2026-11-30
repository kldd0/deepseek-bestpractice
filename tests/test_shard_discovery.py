"""Exercise the partition runner without running the repository's test suite."""

import os
import subprocess
import sys
import tempfile
import unittest
from collections import Counter
from itertools import combinations
from pathlib import Path
from textwrap import dedent
from unittest.mock import patch

from tools import run_tests


RECORD = dedent('''\
    import os
    import unittest

    class Case(unittest.TestCase):
        def test_record(self):
            with open(os.environ['SHARD_RECORD'], 'a', encoding='utf-8') as record:
                print(self.id(), file=record)
''')


class TestShardDiscovery(unittest.TestCase):
    """A small suite with the same discovery boundary as the serial make target."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.tests = self.root / "tests"
        self.record = self.root / "record"
        for filename, source in {
            **{f"test_{i}.py": RECORD for i in range(6)},
            "testplain.py": RECORD,
            "test-invalid.py": "raise AssertionError('invalid module name')\n",
            "feature/__init__.py": RECORD,
            "feature/nested/__init__.py": "",
            "feature/nested/helper.py": "MARKER = True\n",
            "feature/nested/test_0.py": "from .helper import MARKER\nassert MARKER\n" + RECORD,
            "feature/ignored/test_ignored.py": "raise AssertionError('not a package')\n",
            "loose/test_ignored.py": "raise AssertionError('not a package')\n",
            "custom/__init__.py": RECORD + dedent('''\

                def load_tests(loader, tests, pattern):
                    assert pattern == 'test*.py', pattern
                    return tests
            '''),
            "custom/test_excluded.py": "raise AssertionError('load_tests owns discovery')\n",
        }.items():
            path = self.tests / filename
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(source, encoding="utf-8")

    def executed(self):
        ids = self.record.read_text(encoding="utf-8").splitlines()
        self.record.unlink()
        return ids

    def run_command(self, args, cwd):
        proc = subprocess.run(
            [sys.executable, "-X", "utf8", *args], cwd=cwd, capture_output=True,
            text=True, timeout=15, env={**os.environ, "SHARD_RECORD": str(self.record)},
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        return self.executed()

    def test_empty_partition_is_not_green_but_empty_group_can_accompany_tests(self):
        script = (
            "import sys; from pathlib import Path; from tools import run_tests as r; "
            "r.ROOT = Path(sys.argv.pop(1)); r.TESTS = r.ROOT / 'tests'; "
            "raise SystemExit(r.main())"
        )
        for bounded in (False, True):
            if bounded and os.name != "posix":
                continue
            with self.subTest(bounded=bounded), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                tests = root / "tests"
                tests.mkdir()
                (tests / "test_empty.py").write_text("import unittest\n", encoding="utf-8")
                command = [sys.executable, "-c", script, str(root), "-j", "2"]
                if bounded:
                    command += ["--minutes", "10"]
                empty = subprocess.run(command, cwd=run_tests.ROOT, capture_output=True,
                                       text=True, timeout=15)
                self.assertEqual(empty.returncode, 1, empty.stdout + empty.stderr)
                self.assertIn("zero test cases", empty.stderr)
                (tests / "test_real.py").write_text(
                    "import unittest\nclass Case(unittest.TestCase):\n"
                    "    def test_real(self): pass\n", encoding="utf-8")
                mixed = subprocess.run(command, cwd=run_tests.ROOT, capture_output=True,
                                       text=True, timeout=15)
                self.assertEqual(mixed.returncode, 0, mixed.stdout + mixed.stderr)

    def test_six_partitions_run_exactly_the_serial_discovery(self):
        serial = self.run_command(["-m", "unittest", "discover", "-s", "tests", "-t", "tests"],
                                  self.root)
        self.assertIn("feature.nested.test_0.Case.test_record", serial)
        self.assertIn("feature.Case.test_record", serial)
        self.assertIn("custom.Case.test_record", serial)
        script = (
            "import sys; from pathlib import Path; from tools import run_tests as r; "
            "r.ROOT = Path(sys.argv.pop(1)); r.TESTS = r.ROOT / 'tests'; "
            "raise SystemExit(r.main())"
        )
        parts = [self.run_command(["-c", script, str(self.root), "--partition", str(i), "6",
                                   "-j", "2"], run_tests.ROOT) for i in range(1, 7)]
        for left, right in combinations(parts, 2):
            self.assertFalse(set(left).intersection(right))
        self.assertEqual(Counter(test for part in parts for test in part), Counter(serial))

    @unittest.skipUnless(os.name == "posix", "bounded groups require POSIX process groups")
    def test_bounded_worker_discovers_nested_package(self):
        with patch.object(run_tests, "ROOT", self.root), patch.object(run_tests, "TESTS", self.tests), \
                patch.dict(os.environ, SHARD_RECORD=str(self.record)):
            self.assertEqual(run_tests.bounded_module("feature/", 10), (0, ""))
        self.assertCountEqual(self.executed(), ["feature.Case.test_record",
                                               "feature.nested.test_0.Case.test_record"])
