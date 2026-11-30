"""Hosted POSIX regression: cancelling a Stop hook need not run Python finally blocks."""

import os
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from helpers import LIB
from claude_bestpractice import witness

WORKER = '''
import errno, fcntl, os, signal, subprocess, sys, time
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from claude_bestpractice import witness

role = sys.argv[2]
def child(next_role):
    return [sys.executable, __file__, sys.argv[1], next_role]

# Bound even a failing fixture; shared locks are dropped by kernel exit, not by
# a cleanup handler. No PID probes, zombie assumptions, or process-name scans.
signal.alarm(40)
if role != 'hook':
    os.environ.pop('BESTPRACTICE_HOST', None)  # Test sandboxes clear host identity.
    held = open('alive', 'rb')
    fcntl.flock(held, fcntl.LOCK_SH)
if role in ('hook', 'outer'):
    witness.run_bounded(child('outer' if role == 'hook' else 'suite'),
                        Path.cwd(), dict(os.environ), 30)
elif role == 'suite':
    # Match GNU timeout's setpgid(0, 0). The runner, not just its supervisor,
    # must lead a session so this call cannot move it out of the managed group.
    assert os.getsid(0) == os.getpid()
    try:
        os.setpgid(0, 0)
    except PermissionError as exc:
        assert exc.errno == errno.EPERM
    else:
        raise AssertionError('runner could switch process group')
    subprocess.run(child('leaf'), check=True)
else:
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    Path('ready').touch()
    while Path('alive').exists():  # TemporaryDirectory teardown releases a failed fixture.
        time.sleep(0.1)
'''


@unittest.skipUnless(os.name == 'posix', 'DSH POSIX process groups')
class TestBridgeStopsNestedWitness(unittest.TestCase):
    def test_supervisor_preserves_status_and_both_streams(self) -> None:
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, BESTPRACTICE_HOST='dsh'):
            for code in (0, 7):
                argv = [sys.executable, '-c', f"import sys; print('out'); print('err', file=sys.stderr); sys.exit({code})"]
                result = witness.run_bounded(argv, Path(tmp), dict(os.environ), 5)
                self.assertEqual((argv, code, 'out\n', 'err\n'),
                                 (result.args, result.returncode, result.stdout, result.stderr))

    def test_missing_executable_is_not_a_failed_suite(self) -> None:
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, BESTPRACTICE_HOST='dsh'):
            missing = str(Path(tmp) / 'not-an-executable')
            with self.assertRaises(FileNotFoundError) as failure:
                witness.run_bounded([missing], Path(tmp), dict(os.environ), 5)
            self.assertEqual(missing, failure.exception.filename)

    def test_slow_drain_does_not_replace_the_interruption(self) -> None:
        for reason in (witness.RanOutOfTime(1), witness.FounderSpoke()):
            with self.subTest(reason=type(reason).__name__), patch.object(subprocess, 'Popen') as spawn, \
                    patch.object(witness, '_wait', side_effect=reason):
                owner = spawn.return_value
                owner.wait.side_effect = subprocess.TimeoutExpired('supervisor', 2)
                with self.assertRaises(type(reason)) as caught:
                    witness._leased_run(['unused'], {}, 0, -1, 1, 0)
                self.assertIs(reason, caught.exception)
                owner.stdin.close.assert_called_once_with()
                owner.wait.assert_called_once_with(timeout=2)

    def test_timeout_remains_a_timeout(self) -> None:
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, BESTPRACTICE_HOST='dsh'):
            with self.assertRaises(witness.RanOutOfTime):
                witness.run_bounded([sys.executable, '-c', 'import time; time.sleep(30)'],
                                    Path(tmp), dict(os.environ), 0.5)

    def test_abort_of_hook_group_releases_both_detached_runs_and_leaf(self) -> None:
        import fcntl

        for sig in (signal.SIGTERM, signal.SIGKILL):
            with self.subTest(sig=sig), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                script = root / 'worker.py'
                script.write_text(WORKER, encoding='utf-8')
                with (root / 'alive').open('wb') as lock:
                    hook = subprocess.Popen([sys.executable, str(script), str(LIB), 'hook'],
                                            cwd=root, env={**os.environ, 'BESTPRACTICE_HOST': 'dsh'},
                                            start_new_session=True)
                    try:
                        deadline = time.monotonic() + 10
                        while not (root / 'ready').exists():
                            self.assertIsNone(hook.poll(), 'hook exited before its nested leaf ran')
                            self.assertLess(time.monotonic(), deadline, 'nested leaf never started')
                            time.sleep(0.02)
                        with self.assertRaises(BlockingIOError):
                            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        os.killpg(hook.pid, sig)
                        self.assertEqual(-sig, hook.wait(timeout=5))
                        deadline = time.monotonic() + 5
                        while True:
                            try:
                                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                                break
                            except BlockingIOError:
                                self.assertLess(time.monotonic(), deadline, 'a nested process survived Stop')
                                time.sleep(0.02)
                    finally:
                        if hook.poll() is None:
                            hook.kill()
                            hook.wait()
