"""The host of this invocation, not a repository preference or gate switch."""

import os


def dsh() -> bool:
    # Hook subprocesses are marked by the adapter. A CLI in the session's shell
    # gets its packaged bin directory and the Harness-provided conversation id.
    return os.environ.get("BESTPRACTICE_HOST") == "dsh" or bool(
        os.environ.get("DSH_BESTPRACTICE_BIN") and os.environ.get("DSH_SESSION_ID"))


def chat_id() -> str:
    return os.environ.get("DSH_SESSION_ID" if dsh() else "CLAUDE_CODE_SESSION_ID", "")
