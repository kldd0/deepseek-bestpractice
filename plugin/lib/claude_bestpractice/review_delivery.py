"""DSH host callbacks for a single prepared review, never a model-visible command."""
from __future__ import annotations

import hashlib
import os
from pathlib import Path
import re
import secrets
import subprocess
import time

from . import gitctx, host, mergecheck, review_material, store

FIELDS = ("branch", "base", "merge_base", "head", "patch_id", "sha256", "bytes")
MAX_BYTES = 1024 * 1024
TTL = 30 * 60


def answer(ctx, action: str, req: dict) -> dict:
    try:
        identity = _bound_identity(ctx, req)
        if identity is None:
            return {}
        challenges = store.tier_b(ctx, "dsh-review-pending.json")
        if action == "review-prepare":
            return _issue(ctx, challenges, identity)
        if action == "review-delivered":
            return _record(ctx, challenges, identity, req)
    except (OSError, ValueError, KeyError, TypeError, store.LockTimeout, review_material.ReviewMaterialError):
        return {}
    return {}


def _short_string(value) -> bool:
    return isinstance(value, str) and 0 < len(value) <= 256


def _checkout_cwd(ctx, cwd) -> Path | None:
    if not isinstance(cwd, str) or not Path(cwd).is_absolute():
        return None
    try:
        actual = Path.cwd().resolve(strict=True)
        if actual != Path(cwd).resolve(strict=True):
            return None
        # A directory below the root can itself be another checkout. Ask Git,
        # rather than inferring identity from containment or the shared store.
        checkout = gitctx.resolve(actual)
        if checkout.worktree_root == ctx.worktree_root and checkout.common_dir == ctx.common_dir:
            return actual
    except (RuntimeError, subprocess.TimeoutExpired):  # GitError or symlink loop, or Git timed out.
        return None
    return None


def _bound_identity(ctx, req: dict) -> dict | None:
    child, parent = req.get("session_id"), req.get("parent_session_id")
    if not host.dsh() or not _short_string(child) or child != os.environ.get("DSH_SESSION_ID"):
        return None
    if not _short_string(parent) or parent == child or not ctx.branch:
        return None
    cwd = _checkout_cwd(ctx, req.get("cwd"))
    if cwd is None:
        return None
    return {"child": child, "parent": parent, "cwd": str(cwd), "worktree": str(ctx.worktree_root)}


def _token_key(token: str) -> str:
    return hashlib.sha256(token.encode("ascii")).hexdigest()


def _issue(ctx, challenges: Path, identity: dict) -> dict:
    material = review_material.prepare(ctx.worktree_root, max_bytes=MAX_BYTES).as_dict()
    if not 0 < material["bytes"] <= MAX_BYTES:
        return {}
    token = secrets.token_hex(32)
    with store.guarded_json(challenges, default={}) as box:
        now = time.time()
        live = {key: entry for key, entry in box[0].items() if entry["expires"] > now}
        if len(live) >= 256:
            return {}
        live[_token_key(token)] = {**identity, "expires": now + TTL,
                                   "material": {k: material[k] for k in FIELDS}}
        box[0] = live
    return {**material, "delivery_token": token}


def _consume(challenges: Path, identity: dict, token: str) -> dict | None:
    key = _token_key(token)
    with store.guarded_json(challenges, default={}) as box:
        ticket = box[0].get(key)
        if not (ticket and ticket["expires"] > time.time()):
            return None
        if any(ticket[k] != expected for k, expected in identity.items()):
            return None
        # Consume before checking the snapshot: a crash can cost a review,
        # and presenting mismatched material must not permit a retry.
        del box[0][key]
    return ticket["material"]


def _same_material(req: dict, expected: dict) -> bool:
    return all(type(req.get(k)) is type(v) and req[k] == v for k, v in expected.items())


def _record(ctx, challenges: Path, identity: dict, req: dict) -> dict:
    token = req.get("delivery_token")
    if not isinstance(token, str) or not re.fullmatch(r"[a-f0-9]{64}", token):
        return {}
    if not _short_string(req.get("message_id")):
        return {}
    expected = _consume(challenges, identity, token)
    if expected is None:
        return {}
    if not _same_material(req, expected):
        return {}
    current = review_material.prepare(ctx.worktree_root, max_bytes=MAX_BYTES).as_dict()
    if any(current[k] != expected[k] for k in FIELDS):
        return {}
    return {"recorded": True} if mergecheck._keep_review(ctx, expected["patch_id"]) else {}
