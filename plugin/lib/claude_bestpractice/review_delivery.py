"""DSH host callbacks for a single prepared review, never a model-visible command."""
from __future__ import annotations

import hashlib
import os
from pathlib import Path
import re
import secrets
import time

from . import host, mergecheck, review_material, store

FIELDS = ("branch", "base", "merge_base", "head", "patch_id", "sha256", "bytes")
MAX_BYTES = 1024 * 1024
TTL = 30 * 60


def answer(ctx, action: str, req: dict) -> dict:
    child = req.get("session_id")
    parent = req.get("parent_session_id")
    if not (host.dsh() and isinstance(child, str) and 0 < len(child) <= 256
            and child == os.environ.get("DSH_SESSION_ID") and isinstance(parent, str)
            and 0 < len(parent) <= 256 and parent != child and ctx.branch
            and Path.cwd().resolve() == Path(req["cwd"]).resolve() == ctx.worktree_root.resolve()):
        return {}
    challenges = store.tier_b(ctx, "dsh-review-pending.json")
    try:
        if action == "review-prepare":
            material = review_material.prepare(ctx.worktree_root, max_bytes=MAX_BYTES).as_dict()
            if not 0 < material["bytes"] <= MAX_BYTES:
                return {}
            token = secrets.token_hex(32)
            key = hashlib.sha256(token.encode("ascii")).hexdigest()
            with store.guarded_json(challenges, default={}) as box:
                now = time.time()
                live = {k: v for k, v in box[0].items() if v["expires"] > now}
                if len(live) >= 256:
                    return {}
                live[key] = {"expires": now + TTL, "child": child, "parent": parent,
                             "cwd": str(ctx.worktree_root),
                             "material": {k: material[k] for k in FIELDS}}
                box[0] = live
            return {**material, "delivery_token": token}
        token = req.get("delivery_token")
        message = req.get("message_id")
        if (action != "review-delivered" or not isinstance(token, str)
                or not re.fullmatch(r"[a-f0-9]{64}", token)
                or not isinstance(message, str) or not 0 < len(message) <= 256):
            return {}
        key = hashlib.sha256(token.encode("ascii")).hexdigest()
        with store.guarded_json(challenges, default={}) as box:
            ticket = box[0].get(key)
            if not (ticket and ticket["expires"] > time.time() and ticket["child"] == child
                    and ticket["parent"] == parent and ticket["cwd"] == str(ctx.worktree_root)):
                return {}
            # Consume before granting: a crash can cost a review, never grant one twice.
            del box[0][key]
        expected = ticket["material"]
        if not all(type(req.get(k)) is type(v) and req[k] == v for k, v in expected.items()):
            return {}
        current = review_material.prepare(ctx.worktree_root, max_bytes=MAX_BYTES).as_dict()
        if any(current[k] != expected[k] for k in FIELDS):
            return {}
        ok = mergecheck._keep_review(ctx, expected["patch_id"])
        return {"recorded": True} if ok else {}
    except (OSError, ValueError, KeyError, TypeError, store.LockTimeout, review_material.ReviewMaterialError):
        return {}
