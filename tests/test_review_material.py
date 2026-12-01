"""Review material is generated from trusted, pinned commits in temporary repositories."""

from __future__ import annotations

import hashlib
import json
import os
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from claude_bestpractice import gitctx, mergecheck, pullrequest, review_material, store


class TestReviewMaterial(unittest.TestCase):
    def setUp(self):
        fixture = tempfile.TemporaryDirectory()
        self.addCleanup(fixture.cleanup)
        self.repo = Path(fixture.name).resolve() / "repo"
        self.repo.mkdir()
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        self.env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull,
                        GIT_AUTHOR_NAME="Fixture", GIT_AUTHOR_EMAIL="fixture@example.test",
                        GIT_COMMITTER_NAME="Fixture", GIT_COMMITTER_EMAIL="fixture@example.test")
        patched = patch.dict(os.environ, self.env, clear=True)
        patched.start()
        self.addCleanup(patched.stop)
        self.git("init", "--quiet", "--initial-branch=main", "--template=")
        (self.repo / "app.txt").write_bytes(b"first\nold\nlast\n")
        self.start = self.commit("root")
        self.git("switch", "-c", "topic")
        (self.repo / "app.txt").write_bytes(b"first\nreview me\nlast\n")
        (self.repo / "bytes.bin").write_bytes(b"\0\1\2\xff")
        self.head = self.commit("review this")
        self.ctx = gitctx.resolve(self.repo)
        self.artifacts = self.ctx.common_dir / review_material._ARTIFACT_DIR

    def git(self, *args, given=None):
        return subprocess.run(["git", *args], cwd=self.repo, env=self.env, input=given,
                              capture_output=True, check=True).stdout

    def oid(self, ref):
        return self.git("rev-parse", ref).strip().decode("ascii")

    def commit(self, message):
        self.git("add", "-A")
        self.git("commit", "-qm", message)
        return self.oid("HEAD")

    def record_pr(self, **fields):
        row = {"state": pullrequest.OPEN, "opened_at": time.time(), "number": 7,
               "branch": "topic-on-github", pullrequest.LOCAL: "topic", "base": "main", **fields}
        path = store.tier_b(self.ctx, pullrequest.PR_FILE)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(row) + "\n", encoding="utf-8")
        return row

    def test_full_binary_patch_matches_pinned_pair_and_ignores_worktree(self):
        self.git("switch", "-c", "stack", self.start)
        (self.repo / "stack.txt").write_text("parent branch only\n")
        base = self.commit("parent branch advances")
        self.git("update-ref", "refs/remotes/origin/stack", base)
        self.git("switch", "topic")
        self.git("branch", "-f", "stack", self.head)  # local stack would be empty; origin wins
        self.git("update-ref", "refs/remotes/origin/topic-on-github", self.start)
        row = self.record_pr(into="stack")
        (self.repo / "app.txt").write_bytes(b"staged change\n")
        self.git("add", "app.txt")
        (self.repo / "app.txt").write_bytes(b"dirty worktree\n")
        (self.repo / "untracked.txt").write_bytes(b"untracked text\n")
        (self.repo / ".gitattributes").write_text("*.txt -diff\n")
        before = self.git("status", "--porcelain")

        result = review_material.prepare(self.repo)
        artifact = Path(result.path)
        content = artifact.read_bytes()
        self.assertEqual((result.branch, result.base, result.merge_base, result.head),
                         ("topic", base, self.start, self.head))
        self.assertEqual(result.patch_id, mergecheck.patch_of(self.ctx, row, self.head))
        self.assertIn(b" first\n-old\n+review me\n last\n", content)
        self.assertIn(b"GIT binary patch\n", content)
        for word in (b"parent branch only", b"staged change", b"dirty worktree", b"untracked text"):
            self.assertNotIn(word, content)
        self.assertEqual(result.sha256, hashlib.sha256(content).hexdigest())
        self.assertEqual(result.bytes, len(content))
        self.assertEqual(artifact, self.artifacts / f"{result.sha256}.patch")
        self.assertEqual(stat.S_IMODE(artifact.stat().st_mode), 0o400)
        self.assertEqual(review_material.prepare(self.repo), result)
        self.assertEqual(self.git("status", "--porcelain"), before)

        # A real apply against the merge base reconstructs the entire head tree.
        self.env["GIT_INDEX_FILE"] = str(self.repo.parent / "isolated-index")
        self.git("read-tree", result.merge_base)
        self.git("apply", "--cached", "--binary", str(artifact))
        self.assertEqual(self.git("write-tree").strip().decode("ascii"), self.oid(f"{result.head}^{{tree}}"))

    def test_pinned_pair_still_used_if_refs_move_mid_preparation(self):
        self.git("update-ref", "refs/remotes/origin/main", self.start)
        first = review_material.prepare(self.repo)
        compute = review_material._patch_id

        def move_refs_then_compute(git, base, head):
            self.git("update-ref", "refs/remotes/origin/main", self.head)
            self.git("update-ref", "refs/heads/topic", self.start)
            return compute(git, base, head)

        with patch.object(review_material, "_patch_id", side_effect=move_refs_then_compute):
            self.assertEqual(review_material.prepare(self.repo), first)

    def test_refuses_symlinks_and_existing_incorrect_artifacts_without_writing(self):
        result = review_material.prepare(self.repo)
        artifact = Path(result.path)
        content = artifact.read_bytes()
        artifact.unlink()
        target = self.repo / "app.txt"
        artifact.symlink_to(target)
        with self.assertRaises(review_material.ReviewMaterialError):
            review_material.prepare(self.repo)
        self.assertEqual(target.read_bytes(), b"first\nreview me\nlast\n")
        artifact.unlink()
        artifact.write_bytes(b"!" + content[1:])
        artifact.chmod(0o400)
        with self.assertRaisesRegex(review_material.ReviewMaterialError, "integrity"):
            review_material.prepare(self.repo)
        self.assertEqual(artifact.read_bytes(), b"!" + content[1:])

    def test_refuses_symlinked_storage(self):
        self.artifacts.symlink_to(self.repo, target_is_directory=True)
        with self.assertRaises(review_material.ReviewMaterialError):
            review_material.prepare(self.repo)
        self.assertEqual(list(self.repo.glob("*.patch")), [])

    def test_refuses_a_tag_masquerading_as_the_pr_target(self):
        self.record_pr(into="stack")
        self.git("tag", "origin/stack", self.start)
        with self.assertRaisesRegex(review_material.ReviewMaterialError, "resolve to its branch"):
            review_material.prepare(self.repo)
        self.assertFalse(self.artifacts.exists())

    def test_refuses_textconv_without_executing_it(self):
        marker = self.repo / "ran-textconv"
        (self.repo / ".gitattributes").write_text("*.txt diff=custom\n")
        self.git("config", "diff.custom.textconv", f"touch '{marker}'")
        with self.assertRaisesRegex(review_material.ReviewMaterialError, "textconv"):
            review_material.prepare(self.repo)
        self.assertFalse(marker.exists())
        self.assertFalse(self.artifacts.exists())

    def test_refuses_empty_diff_and_detached_head(self):
        self.git("switch", "main")
        with self.assertRaisesRegex(review_material.ReviewMaterialError, "patch ID"):
            review_material.prepare(self.repo)
        self.git("switch", "--detach", self.head)
        with self.assertRaisesRegex(review_material.ReviewMaterialError, "checked-out branch"):
            review_material.prepare(self.repo)
        self.assertFalse(self.artifacts.exists())

    def test_refuses_over_budget_without_publishing_partial_patch(self):
        with patch.object(review_material, "_MAX_BYTES", 100):
            with self.assertRaisesRegex(review_material.ReviewMaterialError, "byte limit"):
                review_material.prepare(self.repo)
        self.assertFalse(self.artifacts.exists())

    def test_host_byte_limit_is_exact_and_does_not_publish_on_refusal(self):
        expected = self.git("diff", "--binary", "--full-index", "--no-renames", self.start, self.head)
        with self.assertRaisesRegex(review_material.ReviewMaterialError, "byte limit"):
            review_material.prepare(self.repo, max_bytes=len(expected) - 1)
        self.assertFalse(self.artifacts.exists())

        result = review_material.prepare(self.repo, max_bytes=len(expected))
        self.assertEqual(result.bytes, len(expected))
        self.assertEqual(Path(result.path).read_bytes(), expected)

    def test_host_cannot_disable_or_raise_the_module_byte_limit(self):
        for invalid in (0, -1, review_material._MAX_BYTES + 1, True, 1.5):
            with self.subTest(invalid=invalid):
                with self.assertRaisesRegex(review_material.ReviewMaterialError, "max_bytes"):
                    review_material.prepare(self.repo, max_bytes=invalid)
        self.assertFalse(self.artifacts.exists())

    def test_linked_worktree_cli_uses_common_dir_and_serializes_metadata(self):
        linked = self.repo.parent / "linked checkout"
        self.git("worktree", "add", "-b", "linked", str(linked), self.head)
        env = {**self.env, "PYTHONPATH": str(Path(review_material.__file__).resolve().parents[1])}
        cli = [sys.executable, "-m", "claude_bestpractice.review_material", str(linked)]
        oversized = subprocess.run([*cli, "--max-bytes", "1"], env=env, capture_output=True)
        self.assertEqual(oversized.returncode, 1)
        self.assertEqual(oversized.stdout, b"")
        self.assertIn(b"byte limit", oversized.stderr)
        self.assertFalse(self.artifacts.exists())
        result = subprocess.run([*cli, "--max-bytes", "1048576"], env=env, capture_output=True, check=True)
        self.assertEqual(json.loads(result.stdout), review_material.prepare(linked).as_dict())
        self.assertEqual(Path(json.loads(result.stdout)["path"]).parent, self.artifacts)
        self.git("-C", str(linked), "switch", "--detach", self.head)
        refused = subprocess.run(cli, env=env, capture_output=True)
        self.assertEqual(refused.returncode, 1)
        self.assertEqual(refused.stdout, b"")
