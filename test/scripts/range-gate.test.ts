import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const gateDir = path.join(process.cwd(), "scripts", "gate");
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

const stubGate = String.raw`import json, os, subprocess, sys
args = sys.argv[1:]
repo, tree = args[args.index("--repo") + 1], args[args.index("--ref") + 1]
scanned = {}
for line in subprocess.check_output(["git", "-C", repo, "ls-tree", "-r", tree]).decode().splitlines():
    meta, path = line.split("\t", 1)
    oid = meta.split()[2]
    scanned[path] = subprocess.check_output(["git", "-C", repo, "cat-file", "blob", oid]).decode()
json.dump(scanned, open(os.environ["STUB_GATE_OUT"], "w"))
`;

const shim = String.raw`import os, sys
sys.path.insert(0, os.environ["RANGE_GATE_DIR"])
import range_gate
range_gate.UPSTREAM_REPO_URL, range_gate.UPSTREAM_TAG, range_gate.UPSTREAM_COMMIT = sys.argv[4:7]
sys.argv = sys.argv[:4]
sys.exit(range_gate.main())
`;

function git(repo: string, args: string[]): string {
  const result = spawnSync("git", ["-C", repo, "-c", "core.hooksPath=/dev/null", ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Range Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Range Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    },
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

function commit(repo: string, files: Record<string, string | null>, message: string): string {
  for (const [file, content] of Object.entries(files)) {
    if (content === null) {
      git(repo, ["rm", "-q", file]);
    } else {
      writeFileSync(path.join(repo, file), content);
      git(repo, ["add", file]);
    }
  }
  git(repo, ["commit", "-q", "-m", message]);
  return git(repo, ["rev-parse", "HEAD"]);
}

type Fixture = { repo: string; base: string; upstream: string; head: string };

function createFixture(): Fixture {
  const root = tempDirs.make("openclaw-range-gate-");
  const repo = path.join(root, "repo");
  mkdirSync(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  const base = commit(repo, { "base.txt": "base\n" }, "fork base");
  const upstream = commit(repo, { "upstream.txt": "upstream-only-blob\n" }, "upstream-message");
  git(repo, ["tag", "-a", "-m", "upstream release", "v-test", upstream]);
  commit(repo, { "fork.txt": "fork-blob\n", "tmp.txt": "removed-fork-blob\n" }, "fork-message");
  const head = commit(repo, { "tmp.txt": null }, "drop tmp");
  writeFileSync(path.join(root, "gate_pro.py"), stubGate);
  writeFileSync(path.join(root, "shim.py"), shim);
  return { repo, base, upstream, head };
}

function runRangeGate(fixture: Fixture, pin: string, url = fixture.repo) {
  const root = path.dirname(fixture.repo);
  const out = path.join(root, "scanned.json");
  const result = spawnSync(
    "python3",
    [
      path.join(root, "shim.py"),
      root,
      fixture.repo,
      `${fixture.base}..${fixture.head}`,
      url,
      "v-test",
      pin,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, RANGE_GATE_DIR: gateDir, STUB_GATE_OUT: out },
    },
  );
  let scanned: Record<string, string> | undefined;
  try {
    scanned = JSON.parse(readFileSync(out, "utf8")) as Record<string, string>;
  } catch {
    scanned = undefined;
  }
  return { result, scanned };
}

function scannedContents(scanned: Record<string, string> | undefined): string[] {
  return Object.values(scanned ?? {});
}

describe("range gate upstream exclusion", () => {
  it("skips pinned upstream objects while scanning fork blobs and commit messages", () => {
    const fixture = createFixture();
    const { result, scanned } = runRangeGate(fixture, fixture.upstream);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("upstream exclusion applied");
    const contents = scannedContents(scanned);
    expect(contents).toContain("fork-blob\n");
    expect(contents).toContain("fork-message\n");
    expect(contents).not.toContain("upstream-only-blob\n");
    expect(contents).not.toContain("upstream-message\n");
  });

  it("still scans a fork blob that was added and later removed", () => {
    const fixture = createFixture();
    const { result, scanned } = runRangeGate(fixture, fixture.upstream);

    expect(result.status, result.stderr).toBe(0);
    expect(scannedContents(scanned)).toContain("removed-fork-blob\n");
  });

  it("scans everything without a network lookup when the pin is not in history", () => {
    const fixture = createFixture();
    const missingPin = "0123456789abcdef0123456789abcdef01234567";
    const unreachableUrl = path.join(path.dirname(fixture.repo), "no-such-remote");
    const { result, scanned } = runRangeGate(fixture, missingPin, unreachableUrl);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("upstream exclusion not applied");
    const contents = scannedContents(scanned);
    expect(contents).toContain("upstream-only-blob\n");
    expect(contents).toContain("upstream-message\n");
    expect(contents).toContain("fork-blob\n");
  });

  it("scans upstream-identical content once the base already contains the pin", () => {
    const fixture = createFixture();
    const base = fixture.head;
    const head = commit(fixture.repo, { "copy.txt": "later-blob\n" }, "later-message");
    const unreachableUrl = path.join(path.dirname(fixture.repo), "no-such-remote");
    const { result, scanned } = runRangeGate(
      { ...fixture, base, head },
      fixture.upstream,
      unreachableUrl,
    );

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("upstream exclusion not applied");
    expect(scannedContents(scanned)).toContain("later-blob\n");
  });

  it("fails closed when the upstream tag does not resolve to the pinned commit", () => {
    const fixture = createFixture();
    git(fixture.repo, ["tag", "-f", "-a", "-m", "moved", "v-test", fixture.head]);
    const { result, scanned } = runRangeGate(fixture, fixture.upstream);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("expected pinned");
    expect(scanned).toBeUndefined();
  });

  it("fails closed when the upstream tag lookup fails", () => {
    const fixture = createFixture();
    const unreachableUrl = path.join(path.dirname(fixture.repo), "no-such-remote");
    const { result, scanned } = runRangeGate(fixture, fixture.upstream, unreachableUrl);

    expect(result.status).toBe(2);
    expect(scanned).toBeUndefined();
  });
});
