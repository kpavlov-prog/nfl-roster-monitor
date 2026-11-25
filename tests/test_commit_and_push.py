"""Tests for scripts/commit_and_push.py (workflow commit + push with retries). Nothing touches the real remote."""
import importlib.util
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("commit_and_push_under_test", ROOT / "scripts" / "commit_and_push.py")
C = importlib.util.module_from_spec(spec); spec.loader.exec_module(C)

ARGS = ["--message", "Update NBA roster data", "--paths", "data/nba", "logs/nba"]
E500 = "remote: Internal Server Error\nTo https://github.com/o/r.git\n ! [remote rejected] HEAD -> main (Internal Server Error)\nerror: failed to push some refs"
E502 = "error: RPC failed; HTTP 502 curl 22 The requested URL returned error: 502\nfatal: the remote end hung up unexpectedly"
E503 = "fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 503"
RESET = "error: RPC failed; curl 56 OpenSSL SSL_read: Connection reset by peer, errno 104\nfatal: early EOF"
MOVED = " ! [rejected]        HEAD -> main (fetch first)\nerror: failed to push some refs\nhint: Updates were rejected because the remote contains work that you do not have locally."
CONFLICT = "CONFLICT (content): Merge conflict in data/nba/status.json\nerror: could not apply 1a2b3c... Update NBA roster data"


class FakeGit:
    """Answers per git sub-command, consuming scripted results in order (default: success)."""
    def __init__(self, staged=True, **script):
        self.calls, self.script, self.staged = [], {k: list(v) for k, v in script.items()}, staged

    def __call__(self, args):
        self.calls.append(args)
        cmd = args[0]
        if cmd == "diff":
            return (1 if self.staged else 0), ""
        queue = self.script.get(cmd)
        return queue.pop(0) if queue else (0, "")


def run(git):
    sleeps, logs = [], []
    code = C.main(ARGS, git=git, sleep=sleeps.append, log=logs.append)
    return code, sleeps, "\n".join(logs)


def pushes(g):
    return [c for c in g.calls if c[0] == "push"]


class Strategy(unittest.TestCase):
    def test_nothing_staged_makes_no_commit(self):
        g = FakeGit(staged=False); code, _, _ = run(g)
        self.assertEqual(code, 0); self.assertFalse(any(c[0] in ("commit", "push") for c in g.calls))

    def test_first_push_succeeds(self):
        g = FakeGit(); code, sleeps, _ = run(g)
        self.assertEqual((code, sleeps, len(pushes(g))), (0, [], 1))
        self.assertEqual([c[0] for c in g.calls], ["add", "diff", "commit", "pull", "push"])

    def test_transient_push_errors_are_retried_with_growing_waits(self):
        for err in (E500, E502, E503, RESET):
            g = FakeGit(push=[(1, err), (1, err), (0, "")], **{"merge-base": [(1, ""), (1, "")]})
            code, sleeps, log = run(g)
            self.assertEqual((code, sleeps, len(pushes(g))), (0, [15, 30], 3), err[:30])
            self.assertEqual(len([c for c in g.calls if c[0] == "commit"]), 1)          # committed once

    def test_transient_pull_error_is_retried(self):
        g = FakeGit(pull=[(1, E503), (0, "")]); code, sleeps, _ = run(g)
        self.assertEqual((code, sleeps), (0, [15]))

    def test_main_moved_is_retried_after_rebasing(self):
        g = FakeGit(push=[(1, MOVED), (0, "")]); code, sleeps, _ = run(g)
        self.assertEqual((code, len([c for c in g.calls if c[0] == "pull"])), (0, 2))

    def test_push_that_landed_despite_an_error_is_not_pushed_again(self):
        g = FakeGit(push=[(1, E500)], **{"merge-base": [(0, "")]}); code, _, log = run(g)
        self.assertEqual((code, len(pushes(g))), (0, 1))
        self.assertIn("commit is on origin/main", log)

    def test_real_conflict_aborts_the_rebase_and_stops_without_pushing(self):
        g = FakeGit(pull=[(1, CONFLICT)]); code, sleeps, log = run(g)
        self.assertEqual((code, sleeps, pushes(g)), (1, [], []))
        self.assertIn(["rebase", "--abort"], g.calls); self.assertIn("Real merge conflict", log)

    def test_classification(self):
        self.assertEqual([C.classify_push(e) for e in (E500, E502, E503, RESET, MOVED)], ["transient"] * 4 + ["moved"])
        self.assertEqual(C.classify_push("fatal: unable to access 'x': The requested URL returned error: 403"), "other")
        self.assertEqual(C.classify_push("fatal: Authentication failed for 'https://github.com/o/r.git/'"), "other")
        self.assertEqual((C.classify_pull(CONFLICT), C.classify_pull(E502), C.classify_pull("fatal: couldn't find remote ref main")), ("conflict", "transient", "other"))

    def test_unknown_errors_stop_instead_of_looping(self):
        g = FakeGit(push=[(1, "remote: Permission to o/r.git denied to bot.\nfatal: unable to access: The requested URL returned error: 403")])
        code, sleeps, _ = run(g)
        self.assertEqual((code, sleeps), (1, []))

    def test_retry_exhaustion(self):
        n = len(C.DELAYS)
        g = FakeGit(push=[(1, E500)] * n, **{"merge-base": [(1, "")] * n}); code, sleeps, log = run(g)
        self.assertEqual((code, len(pushes(g)), sleeps), (1, n, C.DELAYS[1:]))
        self.assertIn("Gave up after", log)
        self.assertGreaterEqual(sum(C.DELAYS), 7 * 60)                                  # a several-minute window, not seconds

    def test_never_forces(self):
        g = FakeGit(push=[(1, MOVED), (1, E502), (0, "")], **{"merge-base": [(1, "")]}); run(g)
        self.assertFalse(any(a.startswith("--force") or a == "-f" or a.startswith("+") for c in g.calls for a in c))


@unittest.skipUnless(shutil.which("git"), "git not installed")
class RealGit(unittest.TestCase):
    """Against real repositories: a bare 'origin' and two clones (another workflow and this one)."""
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        t = Path(self.tmp.name); self.origin, self.other, self.me = t / "origin.git", t / "other", t / "me"
        sh = lambda *a, cwd=None: subprocess.run(list(a), cwd=cwd, check=True, capture_output=True, text=True)
        self.sh = sh
        sh("git", "init", "--bare", "-b", "main", str(self.origin))
        for d in (self.other, self.me):
            sh("git", "clone", str(self.origin), str(d))
            sh("git", "config", "user.email", "t@example.com", cwd=d); sh("git", "config", "user.name", "t", cwd=d); sh("git", "config", "core.autocrlf", "false", cwd=d)
        (self.other / "shared.txt").write_text("a\n"); sh("git", "add", ".", cwd=self.other); sh("git", "commit", "-m", "base", cwd=self.other); sh("git", "push", "origin", "HEAD:main", cwd=self.other)
        sh("git", "pull", "origin", "main", cwd=self.me)

    def push_from_me(self):
        import os
        cwd = os.getcwd(); os.chdir(self.me)
        try:
            return C.main(["--message", "Update NBA roster data", "--paths", "."], sleep=lambda s: None, log=lambda m: None)
        finally:
            os.chdir(cwd)

    def test_main_moved_in_between_is_rebased_and_pushed(self):
        (self.other / "other.txt").write_text("x\n"); self.sh("git", "add", ".", cwd=self.other); self.sh("git", "commit", "-m", "other league", cwd=self.other); self.sh("git", "push", "origin", "HEAD:main", cwd=self.other)
        (self.me / "mine.txt").write_text("y\n")
        self.assertEqual(self.push_from_me(), 0)
        log = self.sh("git", "log", "--format=%s", "main", cwd=self.origin).stdout.split("\n")
        self.assertEqual(log[:3], ["Update NBA roster data", "other league", "base"])     # one commit, on top, no merge commit

    def test_real_conflict_stops_and_leaves_origin_untouched(self):
        (self.other / "shared.txt").write_text("theirs\n"); self.sh("git", "commit", "-am", "other edit", cwd=self.other); self.sh("git", "push", "origin", "HEAD:main", cwd=self.other)
        (self.me / "shared.txt").write_text("mine\n")
        before = self.sh("git", "rev-parse", "main", cwd=self.origin).stdout
        self.assertEqual(self.push_from_me(), 1)
        self.assertEqual(self.sh("git", "rev-parse", "main", cwd=self.origin).stdout, before)
        self.assertFalse((self.me / ".git" / "rebase-merge").exists() or (self.me / ".git" / "rebase-apply").exists())   # rebase aborted


if __name__ == "__main__":
    unittest.main()
