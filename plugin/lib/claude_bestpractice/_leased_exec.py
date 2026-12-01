"""Own one DSH suite's private runner group even if the hook is killed mid-spawn."""

import json
import os
import select
import signal
import subprocess
import sys
import time
from collections.abc import Callable
from contextlib import ExitStack, closing


def _watch_exit(pid: int, stack: ExitStack) -> Callable[[], bool]:
    # Do NOT poll/wait the Popen: an unreaped session leader reserves the PGID
    # through the last signal, even when only its grandchildren remain alive.
    if hasattr(os, 'waitid'):
        return lambda: bool(os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT))
    queue = stack.enter_context(closing(select.kqueue()))  # older macOS Pythons
    event = select.kevent(pid, filter=select.KQ_FILTER_PROC, flags=select.KQ_EV_ADD,
                          fflags=select.KQ_NOTE_EXIT)
    try:
        queue.control([event], 0, 0)
    except ProcessLookupError:
        return lambda: True  # Exited before registration; still unreaped.
    finished = False

    def exited() -> bool:
        nonlocal finished
        finished = finished or bool(queue.control(None, 1, 0))
        return finished

    return exited


def _signal_group(pid: int, sig: int, exited: Callable[[], bool]) -> None:
    try:
        os.killpg(pid, sig)
    except ProcessLookupError:
        return
    except PermissionError:
        # Darwin may return EPERM for a group of zombies. Never swallow a
        # permissions failure for a live leader.
        if not exited():
            raise


def run(argv: list[str]) -> int:
    # stdin is a pipe with a single writer in the bridge's hook, not suite input.
    if select.select([0], [], [], 0)[0]:
        return -signal.SIGTERM
    with ExitStack() as stack:
        proc = subprocess.Popen(argv, stdin=subprocess.DEVNULL, start_new_session=True)
        exited = lambda: False
        try:
            exited = _watch_exit(proc.pid, stack)
            while not exited():
                if select.select([0], [], [], 0.1)[0]:
                    # Cooperative runners get a chance to drain their own groups.
                    _signal_group(proc.pid, signal.SIGTERM, exited)
                    time.sleep(0.5)
                    break
        finally:
            _signal_group(proc.pid, signal.SIGKILL, exited)
            proc.wait()
        return proc.returncode


if __name__ == '__main__':
    with os.fdopen(int(sys.argv[1]), 'w', encoding='ascii') as result:
        try:
            code = run(sys.argv[2:])
        except OSError as exc:
            json.dump([None, exc.errno], result)
        else:
            json.dump([code, None], result)
