"""Prepare a commit-only review artifact without recording that a review happened."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import selectors
import stat
import subprocess
import sys
import tempfile
import time
import uuid
from dataclasses import asdict, dataclass
from pathlib import Path

from . import gitctx, mergecheck

_ARTIFACT_DIR = "claude-bestpractice-review-material"
_MAX_BYTES = 16 * 1024 * 1024
_TIMEOUT = 15.0
_OID = re.compile(rb"(?:[0-9a-f]{40}|[0-9a-f]{64})")
# These can redirect repository discovery, replace immutable objects, or alter the gate diff.
_GIT_REDIRECTS = frozenset({
    "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_INDEX_FILE", "GIT_NAMESPACE",
    "GIT_GRAFT_FILE", "GIT_SHALLOW_FILE", "GIT_REPLACE_REF_BASE", "GIT_ATTR_SOURCE",
    "GIT_DIFF_OPTS", "GIT_CONFIG",
})


class ReviewMaterialError(RuntimeError):
    """The host must not launch an artifact-backed review after this error."""


@dataclass(frozen=True)
class ReviewMaterial:
    path: str
    branch: str
    base: str
    merge_base: str
    head: str
    patch_id: str
    sha256: str
    bytes: int

    def as_dict(self) -> dict[str, str | int]:
        return asdict(self)


def prepare(cwd: Path | str, *, max_bytes: int | None = None) -> ReviewMaterial:
    """Use only host-resolved checkout identity; never take a model's refs, hash or path.

    The host must supply its trusted cwd and enforce read-only tools and read access to the
    returned absolute path. Mode 0400 is not OS isolation from arbitrary same-UID commands.
    Hosts with stricter transport limits can lower max_bytes; an oversized diff is not published.
    """
    if max_bytes is None:
        max_bytes = _MAX_BYTES
    if type(max_bytes) is not int or not 1 <= max_bytes <= _MAX_BYTES:
        raise ReviewMaterialError(f"max_bytes must be an integer from 1 to {_MAX_BYTES}")
    try:
        if _GIT_REDIRECTS.intersection(os.environ):
            raise ReviewMaterialError("Git environment overrides prevent a trusted snapshot")
        return _prepare(gitctx.resolve(cwd), max_bytes)
    except (OSError, gitctx.GitError, subprocess.SubprocessError, TypeError, ValueError) as exc:
        raise ReviewMaterialError("cannot safely prepare review material") from exc


def _prepare(ctx: gitctx.GitContext, max_bytes: int) -> ReviewMaterial:
    deadline = time.monotonic() + _TIMEOUT

    def git(*args: str, **kwargs) -> bytes | None:
        return _git(ctx.worktree_root, args, deadline, **kwargs)

    head = _head(git, ctx)
    base = _base(git, mergecheck._record_here(ctx))
    merge_base = _merge_base(git, ctx, base, head)
    patch_id = _patch_id(git, base, head)
    patch = _canonical_diff(ctx, merge_base, head, deadline, max_bytes)
    if not patch:
        raise ReviewMaterialError("review diff is empty")
    digest = hashlib.sha256(patch).hexdigest()
    path = _publish(_artifact_root(git, ctx), digest, patch)
    return ReviewMaterial(str(path), ctx.branch, base, merge_base, head, patch_id, digest, len(patch))


def _head(git, ctx: gitctx.GitContext) -> str:
    # Check that the branch resolved for this checkout still matches its observed HEAD.
    branch = git("symbolic-ref", "--quiet", "HEAD")
    ref = f"refs/heads/{ctx.branch}"
    if branch != os.fsencode(ref) + b"\n":
        raise ReviewMaterialError("review requires a checked-out branch")
    observed = (git("rev-parse", "--verify", f"{ref}^{{commit}}") or b"").strip()
    if not _OID.fullmatch(observed) or observed.decode("ascii") != ctx.head:
        raise ReviewMaterialError("cannot pin the checkout HEAD")
    return observed.decode("ascii")


def _base(git, record) -> str:
    # Match mergecheck.patch_of / _trunk's PR record and priority, but return the object
    # observed during resolution instead of making another call that can follow a moved ref.
    for name in (record.get("into"), record.get("base") or "main"):
        if not name:
            continue
        if not isinstance(name, str) or git("check-ref-format", f"refs/heads/{name}") is None:
            raise ReviewMaterialError("invalid target in the PR record")
        base = (_target_oid(git, f"origin/{name}", f"refs/remotes/origin/{name}")
                or _target_oid(git, name, f"refs/heads/{name}"))
        if base:
            return base
    raise ReviewMaterialError("cannot pin the PR base")


def _target_oid(git, shorthand: str, full: str) -> str:
    found = git("rev-parse", "--verify", "--quiet", "--end-of-options", f"{shorthand}^{{commit}}")
    oid = (found or b"").strip()
    if not _OID.fullmatch(oid):
        return ""
    trusted = git("rev-parse", "--verify", "--quiet", f"{full}^{{commit}}")
    if (trusted or b"").strip() != oid:
        raise ReviewMaterialError("the PR target does not resolve to its branch")
    return oid.decode("ascii")


def _merge_base(git, ctx: gitctx.GitContext, base: str, head: str) -> str:
    if len(base) != len(head):
        raise ReviewMaterialError("base and head have different object formats")
    if (git("for-each-ref", "--format=%(refname)", "refs/replace") != b""
            or os.path.lexists(ctx.common_dir / "info" / "grafts")):
        raise ReviewMaterialError("Git history overrides prevent a trusted snapshot")
    parents = (git("merge-base", "--all", base, head) or b"").split()
    if len(parents) != 1 or not _OID.fullmatch(parents[0]):
        raise ReviewMaterialError("cannot pin a unique merge base")
    return parents[0].decode("ascii")


def _artifact_root(git, ctx: gitctx.GitContext) -> Path:
    common = ctx.common_dir.resolve(strict=True)
    worktrees = git("worktree", "list", "--porcelain", "-z") or b""
    roots = [Path(os.fsdecode(item[9:])).resolve() for item in worktrees.split(b"\0")
             if item.startswith(b"worktree ")]
    if ctx.worktree_root not in roots or any(
        common.is_relative_to(root) and common.relative_to(root).parts[:1] != (".git",)
        for root in roots
    ):
        raise ReviewMaterialError("Git storage is not outside tracked worktree paths")
    return common

def _patch_id(git, base: str, head: str) -> str:
    # Same pipeline as mergecheck.patch_of, including its text-mode newline handling. Do
    # not call patch_of with a fake record: _trunk could resolve origin/<base-sha> instead.
    # Gate Git can run a configured textconv; refuse that configuration rather than executing
    # it or issuing an ID which might diverge. Also disable it when building the diff.
    drivers = git("config", "--get-regexp", r"^diff\..*\.textconv$", codes=(0, 1))
    if drivers != b"":
        raise ReviewMaterialError("cannot safely reproduce the gate patch ID with textconv")
    text = git("diff", "-U0", "--no-color", "--no-ext-diff", "--no-textconv", f"{base}...{head}", "--")
    if not text:
        raise ReviewMaterialError("cannot compute the gate patch ID for this diff")
    result = git("patch-id", "--stable", given=text.replace(b"\r\n", b"\n").replace(b"\r", b"\n"))
    fields = (result or b"").split()
    if len(fields) != 2 or not _OID.fullmatch(fields[0]):
        raise ReviewMaterialError("cannot compute one gate patch ID")
    return fields[0].decode("ascii")


def _canonical_diff(ctx: gitctx.GitContext, merge_base: str, head: str, deadline: float,
                    max_bytes: int) -> bytes:
    # Use only the object store, not the mutable worktree/index, its attributes, or config
    # that can elide changes (e.g. diff.ignoreSubmodules). With a unique merge base, this
    # two-commit diff is exactly the tree comparison of base...head.
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull, GIT_ATTR_NOSYSTEM="1")
    with tempfile.TemporaryDirectory(prefix="bp-review-objects-") as scratch:
        root = Path(scratch)
        fmt = "sha1" if len(head) == 40 else "sha256"
        if _git(root, ("init", "--quiet", "--bare", "--template=", f"--object-format={fmt}"),
                deadline, env=env) is None:
            raise ReviewMaterialError("cannot initialize an isolated diff context")
        env["GIT_OBJECT_DIRECTORY"] = str(ctx.common_dir / "objects")
        patch = _git(root, ("diff", "--patch", "--binary", "--full-index", "--no-color",
                           "--no-ext-diff", "--no-textconv", "--no-renames", "--no-relative",
                           "--ignore-submodules=none", "--submodule=short", "-U3",
                           merge_base, head, "--"), deadline, env=env, max_bytes=max_bytes)
        if patch is None:
            raise ReviewMaterialError("cannot render the complete review diff")
        return patch


def _git(cwd: Path, args: tuple[str, ...], deadline: float, *, env: dict[str, str] | None = None,
         codes: tuple[int, ...] = (0,), given: bytes | None = None,
         max_bytes: int | None = None) -> bytes | None:
    limit = _MAX_BYTES if max_bytes is None else max_bytes
    argv = ["git", "--no-pager", "-c", "protocol.allow=never", *args]
    resolved_env = {**(os.environ if env is None else env), "LC_ALL": "C", "GIT_TERMINAL_PROMPT": "0",
                    "GIT_OPTIONAL_LOCKS": "0", "GIT_NO_REPLACE_OBJECTS": "1", "GIT_NO_LAZY_FETCH": "1",
                    "GIT_ALLOW_PROTOCOL": ""}
    if given is not None:  # patch-id only; its output is small, even for malformed input.
        proc = subprocess.run(argv, cwd=cwd, env=resolved_env, input=given, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, timeout=max(0, deadline - time.monotonic()))
        return proc.stdout if proc.returncode in codes else None
    with subprocess.Popen(argv, cwd=cwd, env=resolved_env, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as proc:
        try:
            assert proc.stdout is not None
            data = _read_stdout(proc.stdout.fileno(), deadline, limit)
            return data if proc.wait(timeout=max(0, deadline - time.monotonic())) in codes else None
        finally:
            if proc.poll() is None:
                proc.kill()


def _read_stdout(fd: int, deadline: float, limit: int) -> bytes:
    data = bytearray()
    with selectors.DefaultSelector() as selector:
        selector.register(fd, selectors.EVENT_READ)
        while selector.select(max(0, deadline - time.monotonic())):
            block = os.read(fd, min(65536, limit - len(data) + 1))
            if not block:
                return bytes(data)
            data.extend(block)
            if len(data) > limit:
                raise ReviewMaterialError("Git output exceeds the review material byte limit")
            if time.monotonic() >= deadline:
                break
    raise ReviewMaterialError("timed out preparing review material")

def _publish(common: Path, digest: str, patch: bytes) -> Path:
    if not (hasattr(os, "O_NOFOLLOW") and hasattr(os, "O_DIRECTORY")):
        raise ReviewMaterialError("safe artifact file operations are unavailable")
    directory_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    common_fd = os.open(common, directory_flags)
    try:
        _private_directory(common_fd)
        fd = _open_artifact_directory(common_fd, directory_flags)
        try:
            _private_directory(fd)
            name = f"{digest}.patch"
            try:
                _verify_artifact(fd, name, patch)
            except FileNotFoundError:
                _create_artifact(fd, name, patch)
                _verify_artifact(fd, name, patch)
            path = common / _ARTIFACT_DIR / name
            if not os.path.samestat(path.parent.lstat(), os.fstat(fd)):
                raise ReviewMaterialError("artifact directory changed during publication")
            return path
        finally:
            os.close(fd)
    finally:
        os.close(common_fd)


def _open_artifact_directory(common_fd: int, flags: int) -> int:
    try:
        os.mkdir(_ARTIFACT_DIR, 0o700, dir_fd=common_fd)
    except FileExistsError as exc:
        existing = os.stat(_ARTIFACT_DIR, dir_fd=common_fd, follow_symlinks=False)
        if not stat.S_ISDIR(existing.st_mode):
            raise ReviewMaterialError("review material storage is not a directory") from exc
    return os.open(_ARTIFACT_DIR, flags, dir_fd=common_fd)


def _create_artifact(fd: int, name: str, patch: bytes) -> None:
    staged = f".tmp-{uuid.uuid4().hex}"
    part = os.open(staged, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
    try:
        with os.fdopen(part, "wb") as handle:
            handle.write(patch)
            handle.flush()
            os.fchmod(handle.fileno(), 0o400)
            os.fsync(handle.fileno())
            try:
                os.link(staged, name, src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
            except FileExistsError as exc:
                # Another publisher may have won the race. Never replace its file; after
                # cleanup the caller validates its inode, permissions and exact contents.
                existing = os.stat(name, dir_fd=fd, follow_symlinks=False)
                if not stat.S_ISREG(existing.st_mode):
                    raise ReviewMaterialError("colliding artifact is not a regular file") from exc
    finally:
        os.unlink(staged, dir_fd=fd)

def _private_directory(fd: int) -> None:
    info = os.fstat(fd)
    if info.st_uid != os.geteuid() or info.st_mode & 0o022:
        raise ReviewMaterialError("unsafe ownership or permissions on review material storage")


def _verify_artifact(directory: int, name: str, patch: bytes) -> None:
    with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory),
                   "rb") as handle:
        info = os.fstat(handle.fileno())
        if not (stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and info.st_nlink == 1
                and stat.S_IMODE(info.st_mode) == 0o400 and info.st_size == len(patch)
                and handle.read(len(patch) + 1) == patch
                and os.path.samestat(os.stat(name, dir_fd=directory, follow_symlinks=False), info)):
            raise ReviewMaterialError("existing review artifact failed integrity checks")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cwd", type=Path, help="checkout directory supplied by the host")
    parser.add_argument("--max-bytes", type=int, help="lower the maximum published diff size")
    args = parser.parse_args()
    try:
        print(json.dumps(prepare(args.cwd, max_bytes=args.max_bytes).as_dict()))
    except ReviewMaterialError as exc:
        print(f"review material refused: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
