"""A delivery ticket belongs to the exact host cwd, not just its Git clone."""
import os
from unittest import mock

from helpers import RepoCase, git
from claude_bestpractice import gitctx, mergecheck, review_delivery


class TestSubdirectoryReceipt(RepoCase):
    def setUp(self):
        super().setUp()
        self.tree = self.add_worktree("topic")
        (self.tree / "delta").write_text("review me\n")
        git(["add", "delta"], self.tree)
        git(["commit", "-qm", "topic change"], self.tree)
        self.src = self.tree / "src"
        self.src.mkdir()
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(self.src)
        self.ctx_topic = gitctx.resolve(self.src)
        env = mock.patch.dict(os.environ, {"BESTPRACTICE_HOST": "dsh", "DSH_SESSION_ID": "child"})
        env.start()
        self.addCleanup(env.stop)
        self.req = {"cwd": str(self.src), "session_id": "child", "parent_session_id": "parent"}

    def test_only_the_issuing_subdirectory_can_acknowledge(self):
        manifest = review_delivery.answer(self.ctx_topic, "review-prepare", self.req)
        self.assertIn("delivery_token", manifest)
        receipt = {**self.req, **manifest, "message_id": "native-read-result"}
        os.chdir(self.tree)
        self.assertEqual({}, review_delivery.answer(self.ctx_topic, "review-prepare", self.req))
        # A stale parent cwd and a matching but different parent/child cwd both fail.
        for cwd in (self.src, self.tree):
            with self.subTest(cwd=cwd):
                self.assertEqual({}, review_delivery.answer(self.ctx_topic, "review-delivered",
                                                           {**receipt, "cwd": str(cwd)}))
        self.assertFalse(mergecheck._reviewed(self.ctx_topic, "topic"))
        os.chdir(self.src)
        self.assertEqual({"recorded": True}, review_delivery.answer(self.ctx_topic, "review-delivered", receipt))
        self.assertIn(manifest["patch_id"], mergecheck._reviewed(self.ctx_topic, "topic"))

    def test_nested_linked_worktree_is_not_the_enclosing_checkout(self):
        nested = self.src / "nested"
        git(["worktree", "add", "-q", "-b", "nested", str(nested)], self.tree)
        os.chdir(nested)
        self.assertEqual(self.ctx_topic.common_dir, gitctx.resolve(nested).common_dir)
        self.assertEqual({}, review_delivery.answer(self.ctx_topic, "review-prepare",
                                                   {**self.req, "cwd": str(nested)}))
