"""A DSH merge approval belongs to the repository selected by the owner at insertion."""

import json
import os
from unittest.mock import patch

from helpers import RepoCase, make_repo
from claude_bestpractice import founder, store


class DshMergeCapture(RepoCase):
    def capture(self, cwd, prompt, ident, host="dsh"):
        env = dict(os.environ, BESTPRACTICE_HOST=host, CLAUDE_PROJECT_DIR=str(self.repo))
        proc = self.run_hook("prompt-capture", {"prompt": prompt, "prompt_id": ident,
                            "session_id": "owner"}, env=env, cwd=cwd)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout)

    def test_only_a_fresh_word_in_the_selected_repository_is_recorded(self):
        sibling = make_repo(self.tmp, "other")
        response = self.capture(self.tmp, "+merge", "unbound")
        self.assertEqual(response, {"approvalCapture": "repo_unresolved", "kind": "merge"})
        for tree in (self.repo, sibling):
            self.assertFalse((tree / ".git" / "claude-bestpractice" / founder.WORDS).exists())
        self.assertNotIn("approvalCapture", self.capture(self.tmp, "ordinary text", "ordinary"))
        self.capture(self.repo, "+merge", "fresh")
        rows = store.read_jsonl(store.tier_b(self.ctx(), founder.WORDS))
        self.assertEqual([row.get("id") for row in rows if row.get("id")], ["fresh"])

    def test_recovery_does_not_assign_a_merge_to_a_later_dsh_workdir(self):
        ctx = self.ctx()
        founder.begin(ctx)
        row = {"type": "user", "uuid": "receipt", "timestamp": "2099-01-01T00:00:00Z",
               "cwd": str(self.tmp), "origin": {"kind": "human"},
               "message": {"role": "user", "content": "+merge"}}
        view = self.tmp / "view.jsonl"
        view.write_text(json.dumps(row) + "\n", encoding="utf-8")
        self.assertEqual([w.ident for w in founder.said(str(view))], ["receipt"])
        with patch.dict(os.environ, BESTPRACTICE_HOST="dsh"):
            founder.catch_up(ctx, "owner", str(view))
            founder.catch_up(ctx, "owner", str(view))
        rows = store.read_jsonl(store.tier_b(ctx, founder.WORDS))
        self.assertFalse(any(row.get("id") for row in rows))
