"""
Commit a workflow's data and push it to main, surviving GitHub's transient failures.

    python scripts/commit_and_push.py --message "Update NBA roster data" --paths data/nba logs/nba

Why: a successful checker run can still lose its result when GitHub answers the push with HTTP 500
(seen on 24 Nov 2026: the WNBA run's push got "Internal Server Error" and nothing was committed), and
another workflow may push to main in between.

Strategy
    1. Stage the paths. Nothing staged -> exit 0 (no empty commits). Otherwise commit once.
    2. Up to len(DELAYS) attempts, waiting DELAYS[i] seconds before attempt i (about 8 minutes in all):
         - git pull --rebase origin main
             conflict (a real merge conflict)      -> git rebase --abort, stop (exit 1); never forced
             transient (5xx, network, timeout)     -> wait, retry
             anything else                         -> stop (exit 1)
         - git push origin HEAD:main
             accepted                              -> exit 0
             rejected: main moved (non-fast-forward)-> retry (the next pull rebases onto it)
             transient                             -> before retrying, check whether the push actually
                                                      landed (fetch; HEAD already on origin/main -> exit 0),
                                                      so a lost response never causes a duplicate commit
             anything else (e.g. permission)       -> stop (exit 1)
    3. All attempts used -> exit 1 with the last error.
Never force-pushes. The commit is made once; rebasing replays that one commit.
"""

import argparse
import subprocess
import sys
import time

DELAYS = [0, 15, 30, 60, 120, 240]        # seconds before each attempt: about 8 minutes in all

TRANSIENT = (
    "internal server error", "the requested url returned error: 5", "http 500", "http 502", "http 503", "http 504",
    "error: 500", "error: 502", "error: 503", "error: 504", " 500 ", " 502 ", " 503 ", " 504 ", "bad gateway", "service unavailable",
    "gateway timeout", "rpc failed", "early eof", "the remote end hung up", "connection reset", "connection timed out",
    "operation timed out", "timed out", "could not resolve host", "failed to connect",
    "remote: internal", "temporarily unavailable", "try again", "tls connection", "gnutls", "ssl_read", "unexpected disconnect",
)
# checked first: these never get better by waiting (bad credentials, no permission, missing repo/branch)
PERMANENT = ("returned error: 4", "permission to", "permission denied", "denied to", "authentication failed", "could not read username",
             "repository not found", "protected branch", "couldn't find remote ref")
CONFLICT = ("conflict", "could not apply", "merge conflict", "resolve all conflicts", "needs merge")
MOVED = ("non-fast-forward", "fetch first", "[rejected]", "failed to push some refs", "updates were rejected", "stale info")


def run_git(args):
    p = subprocess.run(["git"] + args, capture_output=True, text=True)
    return p.returncode, (p.stdout or "") + (p.stderr or "")


def has(text, words):
    t = text.lower()
    return any(w in t for w in words)


def classify_pull(out):
    if has(out, PERMANENT):
        return "other"
    if has(out, CONFLICT):
        return "conflict"
    if has(out, TRANSIENT):
        return "transient"
    return "other"


def classify_push(out):
    if has(out, PERMANENT):
        return "other"
    if has(out, TRANSIENT):          # "remote: Internal Server Error ... [remote rejected]" is a server failure, not a moved main
        return "transient"
    if has(out, MOVED):
        return "moved"
    return "other"


def main(argv=None, git=run_git, sleep=time.sleep, log=print, delays=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--message", required=True)
    ap.add_argument("--paths", nargs="+", required=True)
    ap.add_argument("--branch", default="main")
    a = ap.parse_args(argv)
    delays = DELAYS if delays is None else delays

    code, out = git(["add", "--"] + a.paths)
    if code:
        log("git add failed:\n" + out); return 1
    code, _ = git(["diff", "--cached", "--quiet"])
    if code == 0:
        log("No data changes to commit"); return 0
    code, out = git(["commit", "-m", a.message])
    if code:
        log("git commit failed:\n" + out); return 1

    last = ""
    for i, wait in enumerate(delays, 1):
        if wait:
            log(f"waiting {wait}s before attempt {i}/{len(delays)}"); sleep(wait)
        code, out = git(["pull", "--rebase", "origin", a.branch])
        if code:
            kind = classify_pull(out)
            if kind == "conflict":
                git(["rebase", "--abort"])
                log("Real merge conflict while rebasing onto origin/" + a.branch + "; stopping without pushing:\n" + out)
                return 1
            if kind == "other":
                log("git pull --rebase failed (not a known transient error); stopping:\n" + out)
                return 1
            last = out; log(f"attempt {i}: transient error while pulling; will retry\n{out.strip()[:300]}")
            continue
        code, out = git(["push", "origin", "HEAD:" + a.branch])
        if code == 0:
            log(f"Pushed on attempt {i}"); return 0
        kind = classify_push(out)
        if kind == "other":
            log("git push failed (not a known transient error); stopping:\n" + out)
            return 1
        last = out
        if kind == "transient":
            # the server may have stored the push and only failed to answer: never push a duplicate
            fcode, _ = git(["fetch", "origin", a.branch])
            if fcode == 0 and git(["merge-base", "--is-ancestor", "HEAD", "origin/" + a.branch])[0] == 0:
                log(f"Push on attempt {i} reported an error but the commit is on origin/{a.branch}; done"); return 0
        log(f"attempt {i}: push {'rejected because main moved' if kind == 'moved' else 'hit a transient error'}; will retry\n{out.strip()[:300]}")
    log(f"Gave up after {len(delays)} attempts. Last error:\n{last}")
    return 1


if __name__ == "__main__":
    sys.exit(main())
