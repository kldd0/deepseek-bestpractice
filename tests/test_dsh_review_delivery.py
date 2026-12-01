"""Host acknowledgement only credits its own still-current snapshot, in a test repo."""
import os
from unittest import mock

from helpers import RepoCase, git
from claude_bestpractice import mergecheck, review_delivery


class TestReviewDelivery(RepoCase):
    def setUp(self):
        super().setUp()
        git(["checkout", "-qb", "topic"], self.repo)
        self.write("delta.txt", "first revision\n")
        self.commit()
        self.req = {"cwd": str(self.repo.resolve()), "session_id": "child", "parent_session_id": "parent"}
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(self.repo)
        env = mock.patch.dict(os.environ, {"BESTPRACTICE_HOST": "dsh", "DSH_SESSION_ID": "child"})
        env.start()
        self.addCleanup(env.stop)

    def prepare(self):
        manifest = review_delivery.answer(self.ctx(), "review-prepare", self.req)
        self.assertTrue(manifest.get("delivery_token"))
        self.assertFalse(mergecheck._reviewed(self.ctx(), "topic"))
        return {**self.req, **manifest, "message_id": "native-read-result"}

    def ack(self, payload):
        return review_delivery.answer(self.ctx(), "review-delivered", payload)

    def test_matching_ack_is_single_use(self):
        payload = self.prepare()
        self.assertEqual({"recorded": True}, self.ack(payload))
        self.assertEqual({}, self.ack(payload))
        self.assertIn(payload["patch_id"], mergecheck._reviewed(self.ctx(), "topic"))

    def test_changed_head_never_receives_original_credit(self):
        payload = self.prepare()
        self.write("delta.txt", "second revision\n")
        self.commit()
        self.assertEqual({}, self.ack(payload))
        self.assertFalse(mergecheck._reviewed(self.ctx(), "topic"))

    def test_wrong_parent_or_child_is_not_a_witness(self):
        payload = self.prepare()
        for field in ("session_id", "parent_session_id"):
            self.assertEqual({}, self.ack({**payload, field: "another-session"}))
        self.assertFalse(mergecheck._reviewed(self.ctx(), "topic"))

    def test_bad_working_directory_neither_prepares_nor_consumes_a_ticket(self):
        payload = self.prepare()
        for bad in ({}, {"cwd": None}, {"cwd": []}, {"cwd": ""}, {"cwd": "bad\x00path"},
                    {"cwd": str(self.repo.parent)}):
            with self.subTest(cwd=bad):
                prepare = {k: v for k, v in self.req.items() if k != "cwd"}
                delivery = {k: v for k, v in payload.items() if k != "cwd"}
                self.assertEqual({}, review_delivery.answer(self.ctx(), "review-prepare", {**prepare, **bad}))
                self.assertEqual({}, self.ack({**delivery, **bad}))
        self.assertFalse(mergecheck._reviewed(self.ctx(), "topic"))
        self.assertEqual({"recorded": True}, self.ack(payload))

    def test_substituted_digest_cannot_be_retried_as_a_valid_receipt(self):
        payload = self.prepare()
        self.assertEqual({}, self.ack({**payload, "sha256": "0" * 64}))
        self.assertEqual({}, self.ack(payload))
        self.assertFalse(mergecheck._reviewed(self.ctx(), "topic"))
