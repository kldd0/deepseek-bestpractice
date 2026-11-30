#!/usr/bin/env python3
"""Run the test suite across processes, for the edit loop.

NOT the gate. `make check` keeps the serial run on purpose: this suite spawns real
subprocesses against real git repositories, and running every module in one process is
what lets it catch state leaking between tests — which is the class of defect this whole
project is written about. Splitting across processes hides exactly that, so the fast run
is for iterating and the serial run is for deciding.

Measured on this repository: 332s serial against 121s across eight shards, same 1697
tests.

Standard library only, like everything else here — a test runner that needs installing is
one more thing between a change and knowing whether it broke something.
"""

from __future__ import annotations

import argparse
import json
import os
import select
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import ExitStack, closing, suppress
from fnmatch import fnmatch
from pathlib import Path
from unittest.loader import VALID_MODULE_NAME

ROOT = Path(__file__).resolve().parent.parent
TESTS = ROOT / "tests"
EMPTY_SUITE = 5


def weight(path: Path) -> int:
    """How much work a module is, as a count of its test methods.

    A proxy, not a measurement. Real durations would need a previous run to read, and a
    balance that depends on state from last time is one that silently degrades when the
    state is stale. Test count is wrong in the small and right in the large, which is all
    the balancing needs.
    """
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return 1
    return max(1, text.count("    def test_"))


def discovery_groups(directory: Path) -> list[tuple[str, int]]:
    """Plan without importing tests; keep packages intact for load_tests hooks."""
    groups = []
    for path in sorted(directory.iterdir()):
        if path.is_file() and VALID_MODULE_NAME.match(path.name) and fnmatch(path.name, "test*.py"):
            groups.append((path.stem, weight(path)))
        elif path.is_dir() and (path / "__init__.py").is_file():
            size = weight(path / "__init__.py")
            size += sum(size for _, size in discovery_groups(path))
            groups.append((path.name + "/", size))
    return groups


def load_shard(tests: Path, names: list[str]) -> unittest.TestSuite:
    """Let unittest discover the chosen files and whole package subtrees."""
    tests = tests.resolve()
    selected = {name[:-1] if name.endswith("/") else name + ".py" for name in names}

    class Loader(unittest.TestLoader):
        def _find_test_path(self, full_path, pattern, *args, **kwargs):
            # Filter only the root entries. The real loader handles imports, skips,
            # package __init__ tests and load_tests (which may replace recursion).
            path = Path(full_path)
            if path.parent == tests and path.name not in selected:
                return None, False
            return super()._find_test_path(full_path, pattern, *args, **kwargs)

    sys.path[:0] = [str(tests), os.getcwd()]
    return Loader().discover(str(tests), top_level_dir=str(tests))


def shards(modules: list[tuple[str, int]], count: int) -> list[list[str]]:
    """Heaviest module first, each onto the lightest shard so far.

    Round-robin by filename put the two heaviest modules together and left the wall clock
    at the sum of both. This is the standard longest-processing-time heuristic, and for a
    handful of shards it lands close enough to even that the ordering stops mattering.
    """
    buckets: list[list[str]] = [[] for _ in range(count)]
    loads = [0] * count
    for name, size in sorted(modules, key=lambda pair: -pair[1]):
        lightest = loads.index(min(loads))
        buckets[lightest].append(name)
        loads[lightest] += size
    return [b for b in buckets if b]


def shard_env() -> dict:
    """The environment one shard runs in. Split out so a test can ask what it contains.

    A shard that cannot import is a red run whatever the code under test does, and this
    file is not the gate, so nothing else would notice.
    """
    env = dict(os.environ)
    # Expose `helpers` to subprocesses launched by tests as well as to the worker.
    # `plugin/lib` for the same reason, one layer along: `helpers` is what puts it on
    # `sys.path`, so a module importing `claude_bestpractice` at import time worked only
    # while some EARLIER module in the same process had already imported `helpers`. The
    # serial run always has one; a shard that opens with `test_gitpolicy` does not, and
    # died on `ModuleNotFoundError: claude_bestpractice`. So the fast runner was red
    # whatever the code did, which is why nobody used it and every decision waited on the
    # six-minute serial run.
    env["PYTHONPATH"] = os.pathsep.join(
        [str(TESTS), str(ROOT / "plugin" / "lib"), env.get("PYTHONPATH", "")]
    ).rstrip(os.pathsep)
    return env


def default_shards() -> int:
    """How many shards to run at once.

    Twice the cores, capped at eight. These shards spend most of their wall clock inside
    `git` and hook subprocesses rather than on a CPU, so one shard per core leaves the
    machine waiting on them: measured on a four-core box, 158s at four shards against 121s
    at eight, for the same forty-eight modules. Past that it gets worse again — 130s at
    sixteen — which is where the heaviest single module is the wall clock and the rest is
    contention.
    """
    return min(8, (os.cpu_count() or 4) * 2)


def run(bucket: list[str]) -> subprocess.Popen:
    return subprocess.Popen(
        [sys.executable, "-X", "utf8", str(Path(__file__).resolve()),
         "--worker", str(TESTS), *bucket],
        cwd=str(ROOT), env=shard_env(), stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT, text=True,
    )


def _clock() -> float:
    # An explicitly shared clock, including on macOS with Python 3.9.
    return time.clock_gettime(time.CLOCK_MONOTONIC)


def _bounded_worker(fd: int, tests: Path, name: str) -> int:
    def phase(label: str) -> None:
        os.write(fd, (json.dumps((_clock(), label)) + "\n").encode("ascii"))

    class Result(unittest.TextTestResult):
        def startTest(self, test):
            phase(str(test))
            super().startTest(test)

        def stopTest(self, test):
            super().stopTest(test)
            phase("class/module fixtures")

    class Runner(unittest.TextTestRunner):
        resultclass = Result

        def run(self, suite):
            phase("class/module fixtures")
            return super().run(suite)

    result = Runner(verbosity=2).run(load_shard(tests, [name]))
    phase("worker shutdown")
    return worker_status(result)


def worker_status(result: unittest.TestResult) -> int:
    """Keep empty discovery distinct from both a pass and a test failure."""
    return 1 if not result.wasSuccessful() else 0 if result.testsRun else EMPTY_SUITE


def _watch_exit(pid, stack):
    # Neither backend reaps the child: keep its PID reserved through group cleanup.
    if hasattr(os, "waitid"):
        return lambda: os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)

    # Older macOS Pythons expose EVFILT_PROC but not waitid.
    queue = stack.enter_context(closing(select.kqueue()))
    event = select.kevent(pid, filter=select.KQ_FILTER_PROC, flags=select.KQ_EV_ADD,
                          fflags=select.KQ_NOTE_EXIT)
    try:
        queue.control([event], 0, 0)
    except ProcessLookupError:
        # If the child exited before registration, Darwin doesn't attach the filter.
        return lambda: True

    finished = False

    def exited():
        nonlocal finished
        finished = finished or bool(queue.control(None, 1, 0))
        return finished

    return exited


def _expired_phase(exited, fd, started, seconds, stopping):
    deadline, phase = started + seconds, "loading tests"
    offset = 0
    while not stopping():
        finished = exited()
        now = _clock()
        records = os.pread(fd, os.fstat(fd).st_size - offset, offset)
        for record in records.split(b"\n")[:-1]:
            stamp, label = json.loads(record)
            if stamp >= deadline:
                return phase
            deadline, phase = stamp + seconds, label
            offset += len(record) + 1
        if finished:
            return None
        if now >= deadline:
            return phase
        time.sleep(min(0.02, deadline - now))
    return None


def _kill_group(proc, exited):
    # The group's normal git/hook descendants may still exist after its leader exits.
    with suppress(ProcessLookupError):
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except PermissionError:
            # macOS can report EPERM when there are only zombies left to signal.
            if not exited():
                raise


def bounded_module(name: str, seconds: float, stopping=lambda: False) -> tuple[int, str]:
    """Watch a fresh deadline for each test, and another for each gap outside tests."""
    with tempfile.TemporaryFile() as log, tempfile.TemporaryFile() as progress, ExitStack() as stack:
        if stopping():
            return 0, ""
        started = _clock()
        fd = progress.fileno()
        proc = subprocess.Popen(
            [sys.executable, "-X", "utf8", str(Path(__file__).resolve()),
             "--bounded-worker", str(fd), str(TESTS), name],
            cwd=ROOT, env=shard_env(), start_new_session=True, pass_fds=(fd,),
            stdout=log, stderr=subprocess.STDOUT,
        )
        exited = lambda: False
        try:
            exited = _watch_exit(proc.pid, stack)
            phase = _expired_phase(exited, fd, started, seconds, stopping)
        finally:
            _kill_group(proc, exited)
            status = proc.wait()
        if not status and phase is None:
            return 0, ""
        log.seek(max(0, log.tell() - 8192))
        output = log.read(8192).decode("utf-8", errors="replace")
        if phase is not None:
            return 124, f"Deadline exceeded during {phase} ({seconds:g}s)\n" + output
        return status, output


def _report_results(pending, size, stopping):
    failed = False
    ran = False
    for i, future in enumerate(as_completed(pending), 1):
        if stopping():
            break
        status, output = future.result()
        ran = ran or status != EMPTY_SUITE
        result = "EMPTY" if status == EMPTY_SUITE else "TIMEOUT" if status == 124 else "FAIL" if status else "OK"
        print(f"[{i}/{size}] {pending[future]}: {result}", flush=True)
        if status not in (0, EMPTY_SUITE):
            failed = True
            print(output, file=sys.stderr, flush=True)
    if not ran and not stopping():
        print("partition ran zero test cases", file=sys.stderr)
    return int(failed or not ran)


def _bounded_pool(modules, jobs, minutes, interrupted):
    abort = False

    def stopping():
        return abort or interrupted()

    with ThreadPoolExecutor(max_workers=jobs) as pool:
        pending = {}
        try:
            for name, _ in sorted(modules, key=lambda item: -item[1]):
                if stopping():
                    break
                pending[pool.submit(bounded_module, name, minutes * 60, stopping)] = name
            return _report_results(pending, len(modules), stopping)
        finally:
            abort = True
            for future in pending:
                future.cancel()


def bounded_run(modules: list[tuple[str, int]], jobs: int, minutes: int) -> int:
    """Publish results as groups finish; interrupt workers before joining the pool."""
    interrupted = 0

    def stop(signum, _frame):
        nonlocal interrupted
        if not interrupted:
            interrupted = signum

    signals = (signal.SIGINT, signal.SIGTERM)
    previous = {sig: signal.signal(sig, stop) for sig in signals}
    try:
        status = _bounded_pool(modules, jobs, minutes, lambda: interrupted)
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)
    return 128 + interrupted if interrupted else status


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "-j", type=int, default=default_shards(),
        help="shards to run at once (default: twice the cores, capped at 8)",
    )
    parser.add_argument("--minutes", type=int, choices=(10, 20),
                        help="POSIX: wall-clock limit per test and per loading/fixture gap")
    parser.add_argument("--partition", type=int, nargs=2, metavar=("INDEX", "TOTAL"),
                        help="run just this 1-based partition of the discovery groups")
    args = parser.parse_args()
    if args.minutes and (os.name != "posix" or args.j < 1):
        parser.error("bounded groups need POSIX and at least one worker")

    modules = discovery_groups(TESTS) if TESTS.is_dir() else []
    if not modules:
        print("no test discovery groups found", file=sys.stderr)
        return 1

    if args.partition:
        index, total = args.partition
        if not 1 <= index <= total <= len(modules):
            parser.error("partition must satisfy 1 <= INDEX <= TOTAL <= number of discovery groups")
        selected = set(shards(modules, total)[index - 1])
        modules = [(name, size) for name, size in modules if name in selected]
        print(f"Partition {index}/{total}: {len(modules)} discovery groups", flush=True)

    if args.minutes:
        return bounded_run(modules, args.j, args.minutes)
    return unbounded_run(modules, args.j)


def unbounded_run(modules: list[tuple[str, int]], jobs: int) -> int:
    started = time.time()
    running = [(bucket, run(bucket)) for bucket in shards(modules, max(1, jobs))]
    failed: list[tuple[list[str], str]] = []
    ran = False
    for bucket, proc in running:
        output = proc.communicate()[0] or ""
        ran = ran or proc.returncode != EMPTY_SUITE
        if proc.returncode not in (0, EMPTY_SUITE):
            failed.append((bucket, output))

    elapsed = time.time() - started
    if failed:
        for bucket, output in failed:
            print(f"\n--- failing shard: {' '.join(bucket)}\n{output.rstrip()}")
        print(f"\n{len(failed)} of {len(running)} shard(s) failed in {elapsed:.0f}s", file=sys.stderr)
        # Say it here rather than let a green `make check` be the discovery. A shard that
        # passes alone and fails in the serial run is state leaking between tests, which is
        # the one thing this runner cannot see.
        print("`make test` runs the same tests in one process — the gate is that one.", file=sys.stderr)
        return 1

    if not ran:
        print("partition ran zero test cases", file=sys.stderr)
        return 1
    print(f"{len(modules)} discovery group(s) across {len(running)} shard(s): OK in {elapsed:.0f}s")
    return 0


if __name__ == "__main__":
    if len(sys.argv) == 5 and sys.argv[1] == "--bounded-worker":
        sys.exit(_bounded_worker(int(sys.argv[2]), Path(sys.argv[3]), sys.argv[4]))
    if len(sys.argv) >= 4 and sys.argv[1] == "--worker":
        result = unittest.TextTestRunner(verbosity=0).run(load_shard(Path(sys.argv[2]), sys.argv[3:]))
        sys.exit(worker_status(result))
    sys.exit(main())
