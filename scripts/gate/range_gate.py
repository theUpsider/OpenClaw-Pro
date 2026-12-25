#!/usr/bin/env python3
"""Run the sanitize gate over the objects ADDED by a commit range.

gate_pro.py --range also scans each commit's raw envelope, whose author/committer
identity is denylisted for *content* on this fork, so every commit -- clean or
not -- fails. This keeps the gate rules untouched and re-materialises only the
added content into one synthetic tree: each added blob under
"blob/<oid>/<original path>" and each added commit message (envelope stripped)
under "commit-msg/<oid>", then runs the gate's normal tree check over that tree.
A marker that was committed and later removed from the head tree stays visible
here, because its blob is still part of the range.

An upstream sync brings thousands of public upstream commits into the range. When the
pinned upstream stable release (UPSTREAM_TAG / UPSTREAM_COMMIT) exists locally, is an
ancestor of the range head and not yet of the range base, objects reachable from that release are excluded from the
range scan, after `git ls-remote` against the official repository confirms the tag still
peels to the pinned commit; a mismatch or lookup failure exits 2. Fork-own commits,
messages and blobs stay scanned, and when the range does not bring the pin in, nothing changes and no
network call is made. The head-tree check is a separate gate step and is unaffected.

GitHub's generated PR merge commit line ("Merge pull request #N from <owner>/<branch>") is
forge metadata naming the public fork owner; it is stripped before scanning so a push
merge does not fail on that attribution while the authored PR title/body stays scanned.

usage: range_gate.py <gateDir> <repo> <range>
"""
import os
import re
import subprocess
import sys
import tempfile

UPSTREAM_REPO_URL = "https://github.com/openclaw/openclaw"
UPSTREAM_TAG = "v2026.12.20"
UPSTREAM_COMMIT = "23b5b23cd946fc0ee2bdef0a5aed6b47a86b4ddd"

GITHUB_PR_MERGE_LINE = re.compile(r"^Merge pull request #\d+ from \S+(?: into \S+)?$")


def commit_message_for_scan(raw):
    header, separator, message = raw.partition("\n\n")
    if not separator:
        return ""
    parents = sum(1 for line in header.splitlines() if line.startswith("parent "))
    if parents > 1:
        first, _, rest = message.partition("\n")
        if GITHUB_PR_MERGE_LINE.match(first):
            message = rest.lstrip("\r\n")
    return message


def git(repo, args, data=None, env=None):
    result = subprocess.run(
        ["git", "-C", repo, *args],
        input=data,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=env,
    )
    if result.returncode != 0:
        sys.stderr.write("range-gate: git %s failed\n" % " ".join(args))
        sys.stderr.write(result.stderr.decode("utf-8", "replace"))
        raise SystemExit(2)
    return result.stdout


def pin_in_range(repo, rng):
    if subprocess.run(["git", "-C", repo, "cat-file", "-e", UPSTREAM_COMMIT + "^{commit}"],
                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode != 0:
        return False
    revs = git(repo, ["rev-parse", rng]).decode().split()

    def contains_pin(rev):
        return subprocess.run(["git", "-C", repo, "merge-base", "--is-ancestor", UPSTREAM_COMMIT, rev],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0

    # Only the range that brings the release in qualifies; later ranges stay fully scanned.
    if any(contains_pin(rev[1:]) for rev in revs if rev.startswith("^")):
        return False
    return any(contains_pin(rev) for rev in revs if not rev.startswith("^"))


def verify_upstream_pin():
    ref = "refs/tags/" + UPSTREAM_TAG
    try:
        result = subprocess.run(
            ["git", "ls-remote", UPSTREAM_REPO_URL, ref, ref + "^{}"],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60,
            env=dict(os.environ, GIT_TERMINAL_PROMPT="0"))
    except (OSError, subprocess.TimeoutExpired) as exc:
        sys.stderr.write("range-gate: upstream tag lookup failed: %s\n" % exc)
        raise SystemExit(2)
    if result.returncode != 0:
        sys.stderr.write("range-gate: git ls-remote %s failed\n" % UPSTREAM_REPO_URL)
        sys.stderr.write(result.stderr.decode("utf-8", "replace"))
        raise SystemExit(2)
    tags = {}
    for line in result.stdout.decode("utf-8", "replace").splitlines():
        oid, _, name = line.partition("\t")
        tags[name] = oid
    resolved = tags.get(ref + "^{}") or tags.get(ref)
    if resolved != UPSTREAM_COMMIT:
        sys.stderr.write("range-gate: %s in %s resolves to %s, expected pinned %s\n"
                         % (ref, UPSTREAM_REPO_URL, resolved or "nothing", UPSTREAM_COMMIT))
        raise SystemExit(2)


def main():
    if len(sys.argv) != 4:
        sys.stderr.write("usage: range_gate.py <gateDir> <repo> <range>\n")
        return 2
    gate_dir, repo, rng = sys.argv[1:4]

    exclude = []
    if pin_in_range(repo, rng):
        verify_upstream_pin()
        exclude = ["^" + UPSTREAM_COMMIT]
        sys.stdout.write("range-gate: upstream exclusion applied (%s %s)\n"
                         % (UPSTREAM_TAG, UPSTREAM_COMMIT))
    else:
        sys.stdout.write("range-gate: upstream exclusion not applied (pinned %s not in range)\n"
                         % UPSTREAM_TAG)

    listed = git(repo, ["rev-list", "--objects", rng, *exclude]).decode("utf-8", "surrogateescape")
    rows = []
    for line in listed.split("\n"):
        if not line:
            continue
        parts = line.split(" ", 1)
        rows.append((parts[0], parts[1] if len(parts) > 1 else None))

    checked = git(repo, ["cat-file", "--batch-check"],
                  data="".join(oid + "\n" for oid, _ in rows).encode()).decode("utf-8", "replace")
    types = checked.split("\n")

    info = []
    blobs = messages = n = 0
    for i, (oid, path) in enumerate(rows):
        typ = (types[i].split(" ") + [""])[1] if i < len(types) else ""
        if typ == "blob" and path:
            info.append("100644 %s\tblob/%s_%d/%s\n" % (oid, oid[:12], n, path))
            blobs += 1
            n += 1
        elif typ == "commit":
            raw = git(repo, ["cat-file", "commit", oid]).decode("utf-8", "surrogateescape")
            message = commit_message_for_scan(raw)
            if message.strip():
                new = git(repo, ["hash-object", "-w", "--stdin"],
                          data=message.encode("utf-8", "surrogateescape")).decode().strip()
                info.append("100644 %s\tcommit-msg/%s\n" % (new, oid[:12]))
                messages += 1

    tmp = tempfile.mkdtemp(prefix="range-gate-")
    env = dict(os.environ, GIT_INDEX_FILE=os.path.join(tmp, "index"))
    git(repo, ["read-tree", "--empty"], env=env)
    if info:
        git(repo, ["update-index", "--index-info"],
            data="".join(info).encode("utf-8", "surrogateescape"), env=env)
    tree = git(repo, ["write-tree"], env=env).decode().strip()

    sys.stdout.write("range-gate: range %s -> tree %s (%d blobs, %d commit messages)\n"
                     % (rng, tree, blobs, messages))
    return subprocess.call(["python3", os.path.join(gate_dir, "gate_pro.py"),
                            "--repo", repo, "--ref", tree])


if __name__ == "__main__":
    sys.exit(main())
