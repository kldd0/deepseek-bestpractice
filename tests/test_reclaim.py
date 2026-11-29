"""A claim survives the process dying under it.

Issue #131. The session id is stable across a restart and the pid is not, so a sibling's
reaper releases the claim of a session that is, from its own point of view, still working.
It came back owning nothing, the first Stop refused the turn for having no task on the
board, and the demand it printed named files belonging to somebody else and suggested
filing a NEW task — which is how a board grows duplicates of work already on it.
"""

from __future__ import annotations

import subprocess
import sys
import unittest

from helpers import RepoCase, session_record_for, sid

from claude_bestpractice import plan, sessions, store


class RestartCase(RepoCase):
    def start(self, session_id: str = "worker"):
        return self.run_hook(
            "session-start", {"session_id": session_id, "hook_event_name": "SessionStart"}
        )

    def end_owner(self, ctx, session_id):
        """Prefer recycled-PID evidence; on hosts without fingerprints observe a real exit."""
        if sessions.pid_fingerprint(1):
            sessions.touch(ctx, session_id, pid=1, pid_fingerprint="not-the-process-that-was",
                           pid_trust=sessions.PID_TRUST_OWNER)
        else:
            with subprocess.Popen([sys.executable, "-c", "import sys; sys.stdin.buffer.read()"],
                                  stdin=subprocess.PIPE) as owner:
                try:
                    sessions.touch(ctx, session_id, pid=owner.pid, pid_fingerprint="",
                                   pid_trust=sessions.PID_TRUST_OWNER)
                    self.assertTrue(sessions.is_live(ctx, sessions.get(ctx, session_id)))
                finally:
                    owner.stdin.close()
                    try:
                        owner.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        owner.kill()
                        owner.wait()
                        raise
                self.assertEqual(owner.returncode, 0)
        self.assertFalse(sessions.is_live(ctx, sessions.get(ctx, session_id)),
                         "fixture failed to establish owner death before reclaim")

    def held_then_lost(self, title: str = "wire up the exporter"):
        """A session that claimed work, died, and was reaped by a sibling.

        Every condition the reaper reads is stated here rather than inherited from the
        machine. `pid_trust` in particular: `session-start` derives it by walking the
        process tree for the CLI, so it is `owner` under a real session and `parent` on a
        CI runner — and `parent` makes `_pid_says_dead` answer "alive" unconditionally.
        This fixture passed locally and failed on the runner for exactly that reason.

        Both recycled PIDs and confirmed exits prove the previous owner is gone.
        """
        ctx = self.ctx()
        me = sid(self.repo, "worker")
        self.start("worker")
        task = plan.add(ctx, title, done_when="the exporter writes a csv", paths=["src/app.py"])
        plan.claim(ctx, task.id, me, ctx.branch)

        self.end_owner(ctx, me)

        sibling = sid(self.repo, "sibling")
        sessions.register(ctx, session_record_for(ctx, sibling))
        sessions.reap(ctx, exclude=sibling)
        return ctx, me, task


class TestAClaimSurvivesARestart(RestartCase):
    def test_the_task_comes_back_to_the_session_that_held_it(self):
        ctx, me, task = self.held_then_lost()
        self.assertEqual(plan.NEXT, plan.find(ctx, task.id).state, "the reaper should free it")

        self.start("worker")
        back = plan.find(ctx, task.id)
        self.assertEqual(plan.DOING, back.state)
        self.assertEqual(me, back.owner)

    def test_the_board_says_so_rather_than_leaving_it_to_be_noticed(self):
        ctx, _me, task = self.held_then_lost()
        said = self.start("worker").stdout
        self.assertIn("reclaimed", said)
        self.assertIn(task.id, said)

    def test_work_somebody_else_picked_up_is_theirs(self):
        """The line this must not cross. Taking back what is still free is the fix; taking
        back what a live sibling has since claimed would make a returning session a thief.

        The refusal comes from `claim` itself, which is why `reclaim` goes through it
        rather than moving the file — a stricter check written beside it was tried, and it
        got the dead-holder case wrong.
        """
        ctx, _me, task = self.held_then_lost()
        other = sid(self.repo, "sibling")
        plan.claim(ctx, task.id, other, ctx.branch)

        self.start("worker")
        self.assertEqual(other, plan.find(ctx, task.id).owner)

    def test_a_session_that_never_lost_anything_takes_nothing(self):
        ctx, _me, task = self.held_then_lost()
        stranger = sid(self.repo, "stranger")

        self.start("stranger")
        self.assertNotEqual(stranger, plan.find(ctx, task.id).owner)

    def test_the_release_is_spent_rather_than_kept(self):
        """Asserted on the stored table, not on a second call's answer.

        A second `reclaim` returns nothing either way — the task is in `doing` by then — so
        that would be the weaker assertion. What needs proving is that the memory is gone,
        or a task legitimately re-planned weeks later gets pulled back into a session that
        has long since moved on.
        """
        ctx, me, task = self.held_then_lost()

        self.assertEqual([task.id], plan.reclaim(ctx, me))
        self.assertEqual({}, store.read_json(store.tier_b(ctx, plan.RELEASED_FILE), default={}))


class TestAClaimSurvivesAResumeFromAnotherTree(RestartCase):
    """The claim was made in the session's own tree; the restart registers in the main checkout.

    Measured in a live run: a session entered its tree, claimed its card there, and its process
    ended. `claude -p --resume` started the next one, and SessionStart fired with the main
    checkout as its working directory before Claude Code put the session back in the tree. The
    reaper released the claim under the TREE identity, `reclaim` asked for the main checkout's,
    and nothing came back. `done` then closed a card with no owner, the Stop gate found no card
    this session had held or closed, and a merged, green change was filed UNVERIFIED with its
    tree left standing.
    """

    def lost_in_a_tree(self):
        """A card claimed under the tree identity, its process dead, released by a sibling."""
        ctx = self.ctx()
        tree = self.add_worktree("worker-tree")
        in_tree = sid(tree, "worker")
        self.run_hook("session-start", {"session_id": "worker", "hook_event_name": "SessionStart"},
                      cwd=tree)
        task = plan.add(ctx, "wire up the exporter", done_when="the exporter writes a csv",
                        paths=["src/app.py"])
        plan.claim(ctx, task.id, in_tree, "worker-tree")
        self.end_owner(ctx, in_tree)
        sibling = sid(self.repo, "sibling")
        sessions.register(ctx, session_record_for(ctx, sibling))
        sessions.reap(ctx, exclude=sibling)
        self.assertEqual(plan.NEXT, plan.find(ctx, task.id).state, "the reaper should free it")
        return ctx, task

    def test_the_card_comes_back_to_the_same_chat_in_another_tree(self):
        ctx, task = self.lost_in_a_tree()

        said = self.start("worker").stdout

        back = plan.find(ctx, task.id)
        self.assertEqual(plan.DOING, back.state, said)
        self.assertEqual(sid(self.repo, "worker"), back.owner)
        self.assertIn("reclaimed", said)

    def test_another_chat_takes_nothing(self):
        """The harness id is what makes it the same chat; a different one reclaims nothing."""
        ctx, task = self.lost_in_a_tree()

        self.start("stranger")

        self.assertEqual(plan.NEXT, plan.find(ctx, task.id).state)


if __name__ == "__main__":
    unittest.main()
