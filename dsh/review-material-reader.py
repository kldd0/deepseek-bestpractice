"""Prepare or verify canonical review material under the child session policy."""
import hashlib
import json
import os
import stat
import sys


MAX_BYTES = 1024 * 1024


def ticket(lib, cwd, request, action):
    # Not a public CLI operation. Identity and payload come from the Host bridge.
    sys.path.insert(0, lib)
    from claude_bestpractice import gitctx, review_delivery

    if request.get("cwd") != cwd:
        return {}
    return review_delivery.answer(gitctx.resolve(cwd), action, request)


def checked_lines(data):
    path, size = data["path"], data["bytes"]
    if not hasattr(os, "getuid") or not os.path.isabs(path) or type(size) is not int or not 0 < size <= MAX_BYTES:
        raise ValueError("invalid material bounds")
    return _native_lines(_read_snapshot(path, size, data["sha256"]))


def _validate_stat(info, size, uid):
    if (not stat.S_ISREG(info.st_mode) or info.st_size != size or info.st_nlink != 1
            or stat.S_IMODE(info.st_mode) != 0o400 or info.st_uid != uid):
        raise ValueError("invalid material file")


def _read_snapshot(path, size, digest):
    uid = os.getuid()
    before = os.lstat(path)
    _validate_stat(before, size, uid)
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    with os.fdopen(os.open(path, flags), "rb") as file:
        opened = os.fstat(file.fileno())
        _validate_stat(opened, size, uid)
        if not os.path.samestat(before, opened) or opened.st_mode != before.st_mode:
            raise ValueError("material replaced")
        raw = file.read(size + 1)
        after = os.lstat(path)
        _validate_stat(after, size, uid)
        if len(raw) != size or not os.path.samestat(opened, after) or after.st_mode != opened.st_mode:
            raise ValueError("material changed")
    if hashlib.sha256(raw).hexdigest() != digest:
        raise ValueError("material digest mismatch")
    return raw


def _native_lines(raw):
    if raw.startswith(b"\xef\xbb\xbf"):
        raise ValueError("BOM is not representable by the native reader")
    text = raw.decode("utf-8", errors="strict")
    lines = text.split("\n")
    if not lines[-1]:
        lines.pop()
    # Match DSH's native read projection. Never accept a truncated line; the
    # entire snapshot, including its tail, must be available via pagination.
    lines = [line.removesuffix("\r") for line in lines]
    if any(len(line.encode("utf-16-le")) // 2 > 2000 for line in lines):
        raise ValueError("line exceeds the native review reader limit")
    return lines


def main():
    lib, cwd, op = sys.argv[1:]
    request = json.load(sys.stdin)
    if op == "prepare":
        data = ticket(lib, cwd, request, "review-prepare")
        checked_lines(data)
        print(json.dumps(data, ensure_ascii=True))
    elif op == "record":
        print(json.dumps(ticket(lib, cwd, request, "review-delivered")))
    elif op == "verify":
        lines = checked_lines(request["manifest"])
        read = request["range"]
        offset, seen = read["offset"], read["lines"]
        if read["totalLines"] != len(lines) or not seen or not 0 < offset <= len(lines) - len(seen) + 1:
            return 1
        for pos, line in enumerate(seen, offset):
            if line["number"] != pos or line["text"] != lines[pos - 1]:
                return 1
        print("ok")
    else:
        return 1
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, TypeError):
        sys.exit(1)
