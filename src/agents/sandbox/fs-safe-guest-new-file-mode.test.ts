// The sandbox write/edit helper ships GUEST_FILESYSTEM_PYTHON from
// @openclaw/fs-safe into the container, so a new file's mode decides whether the
// workspace owner or a backup account can read sandbox-written files. Run the
// delivered program (the patched @openclaw/fs-safe dist) end to end so this
// guards the shipped behavior, not only the dependency's source.
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { GUEST_FILESYSTEM_PYTHON } from "@openclaw/fs-safe/guest";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function runGuest(args: string[], input: string, setup?: string) {
  const source =
    setup === undefined
      ? GUEST_FILESYSTEM_PYTHON
      : [
          "import base64, errno, os, sys",
          setup,
          `exec(compile(base64.b64decode('${Buffer.from(GUEST_FILESYSTEM_PYTHON).toString("base64")}'), '<fs-safe-guest>', 'exec'))`,
        ].join("\n");
  return spawnSync("python3", ["-c", source, ...args], {
    input,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 10_000,
  });
}

function hasSetfacl(): boolean {
  return spawnSync("setfacl", ["--version"], { stdio: "ignore" }).status === 0;
}

describe.skipIf(process.platform !== "linux")("sandbox guest write new-file mode", () => {
  it.each([0o022, 0o002, 0o077])(
    "creates a new file with 0o666 masked by the process umask (%s)",
    async (umask) => {
      const root = tempDirs.make("openclaw-guest-new-mode-");
      const result = runGuest(
        ["write", root, "", "fresh.txt", "0"],
        "payload",
        `os.umask(${umask})`,
      );
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);

      expect((await fs.stat(path.join(root, "fresh.txt"))).mode & 0o777).toBe(0o666 & ~umask);
      expect(await fs.readFile(path.join(root, "fresh.txt"), "utf8")).toBe("payload");
    },
  );

  it("keeps an existing file's mode while replacing its content", async () => {
    const root = tempDirs.make("openclaw-guest-existing-mode-");
    const target = path.join(root, "existing.txt");
    await fs.writeFile(target, "before");
    await fs.chmod(target, 0o640);

    const result = runGuest(["write", root, "", "existing.txt", "0"], "after");
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);

    expect(await fs.readFile(target, "utf8")).toBe("after");
    expect((await fs.stat(target)).mode & 0o777).toBe(0o640);
  });

  it.skipIf(!hasSetfacl())(
    "keeps a new file group-readable when the parent directory has a default ACL",
    async () => {
      const root = tempDirs.make("openclaw-guest-acl-mode-");
      // A named user that never writes exercises the inherited ACL mask: before
      // the fix a new file was created at 0o600, which collapsed the mask to ---.
      expect(spawnSync("setfacl", ["-m", "u:65534:rwx", root]).status).toBe(0);
      expect(
        spawnSync("setfacl", [
          "-d",
          "-m",
          "u:65534:rwx",
          "-m",
          "u::rwx",
          "-m",
          "g::---",
          "-m",
          "o::---",
          root,
        ]).status,
      ).toBe(0);

      const result = runGuest(["write", root, "", "fresh.txt", "0"], "payload", "os.umask(0o077)");
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);

      const created = path.join(root, "fresh.txt");
      const createdMode = (await fs.stat(created)).mode & 0o777;

      // Reference: the mode an ordinary create receives in the same directory.
      const reference = path.join(root, "reference.txt");
      const ref = spawnSync(
        "python3",
        [
          "-c",
          "import os, sys; os.umask(0o77); fd = os.open(sys.argv[1], os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o666); os.close(fd)",
          reference,
        ],
        { encoding: "utf8" },
      );
      expect(ref.status, ref.stderr).toBe(0);
      const referenceMode = (await fs.stat(reference)).mode & 0o777;

      expect(createdMode).toBe(referenceMode);
      // The bug left new files at 0o600 with the ACL mask at ---; the group read
      // bit proves the inherited default ACL is honored rather than overridden.
      expect(createdMode & 0o040).not.toBe(0);
    },
  );
});
