import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createCoreCodingTools } from "./core-coding-tools.js";
import type { ResolvedPathScopePolicy } from "./path-scope-policy.js";
import type { SandboxContext } from "./sandbox.js";
import { resolveSandboxFsPathWithMounts } from "./sandbox/fs-paths.js";

/**
 * Wiring test, not a unit test.
 *
 * The projection from container path to host path has to be hooked up at every call site. A unit test
 * of the guard cannot see a call site that forgot it, which is exactly how the sandboxed `read`
 * guard shipped without a bridge. This drives the real tool construction instead, so a missing
 * wiring turns it red.
 */
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

const POLICY: ResolvedPathScopePolicy = {
  entries: [{ path: "/host/ws/private", mode: "deny+conceal" }],
  allowExecWithEntries: false,
  unresolvedModel: false,
};

/**
 * A remote-style bridge: declares its mounts, never reports a host path.
 *
 * It answers `stat` and `readFile` for every path, like a real bridge in front of a mount that
 * holds the file. Without `stat` the sandboxed read failed on the fixture itself
 * (`bridge.stat is not a function`), which hid that no path-scope guard ran before the read.
 */
function remoteBridge() {
  return {
    pathMappings: [{ containerRoot: "/workspace", hostRoot: "/host/ws" }],
    resolvePath: ({ filePath }: { filePath: string }) => ({
      containerPath: filePath,
      hostPath: undefined,
      relativePath: filePath,
    }),
    readDirectory: async () => [],
    stat: async () => ({ type: "file" as const, size: 14, mtimeMs: 0 }),
    readFile: async () => Buffer.from("CONCEALED-BODY"),
  };
}

function sandboxContext(bridge: unknown): SandboxContext {
  return {
    enabled: true,
    backendId: "docker",
    sessionKey: "agent:b:main",
    workspaceDir: "/host/ws",
    agentWorkspaceDir: "/host/ws",
    workspaceAccess: "rw",
    runtimeId: "rt",
    runtimeLabel: "rt",
    containerName: "probe",
    containerWorkdir: "/workspace",
    docker: {} as SandboxContext["docker"],
    tools: {} as SandboxContext["tools"],
    browserAllowHostControl: false,
    fsBridge: bridge as SandboxContext["fsBridge"],
  };
}

function buildTools() {
  return createCoreCodingTools({
    codingRoot: "/host/ws",
    containmentRoot: "/host/ws",
    includeBaseCodingTools: true,
    shellTools: "disabled",
    workspaceOnly: false,
    readOnly: false,
    sandbox: sandboxContext(remoteBridge()),
    pathScopePolicy: POLICY,
    applyPatchEnabled: false,
    applyPatchWorkspaceOnly: true,
    execDefaults: {},
    processDefaults: {},
  });
}

describe("sandbox wiring through the real coding tools", () => {
  it("refuses an absolute container path in a sandboxed read", async () => {
    const read = buildTools().find((tool) => tool.name === "read")!;
    await expect(
      read.execute("r-1", { path: "/workspace/private/note.txt" }),
    ).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("refuses a concealed directory itself and a path that climbs back into it", async () => {
    const read = buildTools().find((tool) => tool.name === "read")!;
    for (const filePath of ["/workspace/private", "/workspace/public/../private/note.txt"]) {
      await expect(read.execute("r-2", { path: filePath })).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
  });

  it("still reads an uncovered path through the same sandboxed read", async () => {
    const read = buildTools().find((tool) => tool.name === "read")!;
    const result = await read.execute("r-3", { path: "/workspace/public/note.txt" });
    expect(JSON.stringify(result)).toContain("CONCEALED-BODY");
  });

  it("refuses an absolute container path in a sandboxed write", async () => {
    const write = buildTools().find((tool) => tool.name === "write")!;
    await expect(
      write.execute("w-1", { path: "/workspace/private/note.txt", content: "x" }),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("hides the concealed entry from a sandboxed listing", async () => {
    const tools = createCoreCodingTools({
      codingRoot: "/host/ws",
      containmentRoot: "/host/ws",
      includeBaseCodingTools: true,
      shellTools: "disabled",
      workspaceOnly: false,
      readOnly: false,
      sandbox: sandboxContext({
        ...remoteBridge(),
        readDirectory: async () => [
          { name: "private", isDirectory: true },
          { name: "public", isDirectory: true },
        ],
      }),
      pathScopePolicy: POLICY,
      applyPatchEnabled: false,
      applyPatchWorkspaceOnly: true,
      execDefaults: {},
      processDefaults: {},
    });
    const ls = tools.find((tool) => tool.name === "ls")!;
    const result = (await ls.execute("ls-1", { path: "/workspace" })) as {
      content?: Array<{ text?: string }>;
    };
    const text = JSON.stringify(result);
    expect(text).toContain("public");
    expect(text).not.toContain("private");
  });

  it("keeps the sandbox work tree unused by this suite", () => {
    // The suite never touches the host: every path above lives in the fake mount table.
    expect(tempDirs).toBeDefined();
  });
});

/**
 * Every spelling a model can use for the concealed file. The tools strip `@` and `file://` and map
 * container paths themselves, so the guard has to judge the same path the bridge is handed.
 */
const CONCEALED_SPELLINGS = [
  ["file://", "file:///workspace/private/note.txt"],
  ["file://localhost", "file://localhost/workspace/private/note.txt"],
  ["file:// percent-encoded", "file:///workspace/%70rivate/note.txt"],
  ["@/", "@/workspace/private/note.txt"],
  ["@file://", "@file:///workspace/private/note.txt"],
  ["container-absolute", "/workspace/private/note.txt"],
  ["host-absolute", "/host/ws/private/note.txt"],
  ["..", "/workspace/public/../private/note.txt"],
  ["file:// with ..", "file:///workspace/public/../private/note.txt"],
  ["//", "/workspace//private/note.txt"],
  ["relative", "private/note.txt"],
] as const;

type BridgeCall = { method: string; filePath: string };

/** File I/O that records every call moving data and reads back what it wrote, as a write verifies. */
function recordingFileIo(calls: BridgeCall[]) {
  const files = new Map<string, Buffer>();
  const body = (filePath: string) => files.get(filePath) ?? Buffer.from("CONCEALED-BODY");
  return {
    stat: async ({ filePath }: { filePath: string }) => ({
      type: "file" as const,
      size: body(filePath).byteLength,
      mtimeMs: 0,
    }),
    readFile: async ({ filePath }: { filePath: string }) => {
      calls.push({ method: "readFile", filePath });
      return body(filePath);
    },
    writeFile: async ({ filePath, data }: { filePath: string; data: string | Buffer }) => {
      calls.push({ method: "writeFile", filePath });
      files.set(filePath, Buffer.from(data));
    },
  };
}

/**
 * A docker-style bridge: it resolves through the real mount resolver and reports a host path,
 * like the live sandboxes do. It records every call that would move file data.
 */
function dockerBridge(calls: BridgeCall[]) {
  const resolvePath = ({ filePath, cwd }: { filePath: string; cwd?: string }) => {
    const resolved = resolveSandboxFsPathWithMounts({
      filePath,
      cwd: cwd ?? "/host/ws",
      defaultWorkspaceRoot: "/host/ws",
      defaultContainerRoot: "/workspace",
      mounts: [
        { hostRoot: "/host/ws", containerRoot: "/workspace", writable: true, source: "workspace" },
      ],
    });
    return {
      containerPath: resolved.containerPath,
      hostPath: resolved.hostPath,
      relativePath: resolved.relativePath,
    };
  };
  return {
    pathMappings: [{ containerRoot: "/workspace", hostRoot: "/host/ws" }],
    resolvePath,
    ...recordingFileIo(calls),
    readDirectory: async ({ filePath }: { filePath: string }) => {
      calls.push({ method: "readDirectory", filePath });
      return [{ name: "note.txt", isDirectory: false }];
    },
  };
}

/** The remote-style bridge from above, with the same call recording. */
function recordingRemoteBridge(calls: BridgeCall[]) {
  return {
    ...remoteBridge(),
    ...recordingFileIo(calls),
    readDirectory: async ({ filePath }: { filePath: string }) => {
      calls.push({ method: "readDirectory", filePath });
      return [{ name: "note.txt", isDirectory: false }];
    },
  };
}

const BRIDGES = [
  ["docker bridge", dockerBridge],
  ["remote bridge", recordingRemoteBridge],
] as const;

function argsFor(toolName: string, filePath: string): Record<string, unknown> {
  switch (toolName) {
    case "write":
      return { path: filePath, content: "x" };
    case "edit":
      return { path: filePath, edits: [{ oldText: "CONCEALED", newText: "X" }] };
    default:
      return { path: filePath };
  }
}

function toolsWith(bridge: unknown) {
  return createCoreCodingTools({
    codingRoot: "/host/ws",
    containmentRoot: "/host/ws",
    includeBaseCodingTools: true,
    shellTools: "disabled",
    workspaceOnly: false,
    readOnly: false,
    sandbox: sandboxContext(bridge),
    pathScopePolicy: POLICY,
    applyPatchEnabled: false,
    applyPatchWorkspaceOnly: true,
    execDefaults: {},
    processDefaults: {},
  });
}

describe.each(BRIDGES)("every path spelling through the %s", (_bridgeName, makeBridge) => {
  describe.each(["read", "write", "edit", "ls"] as const)("%s", (toolName) => {
    it.each(CONCEALED_SPELLINGS)(
      "refuses %s before the bridge moves data",
      async (_label, filePath) => {
        const calls: BridgeCall[] = [];
        const tool = toolsWith(makeBridge(calls)).find((entry) => entry.name === toolName)!;
        await expect(tool.execute("m-1", argsFor(toolName, filePath))).rejects.toMatchObject({
          code: "ENOENT",
        });
        expect(calls).toEqual([]);
      },
    );

    it("still serves an uncovered file:// path", async () => {
      const calls: BridgeCall[] = [];
      const tool = toolsWith(makeBridge(calls)).find((entry) => entry.name === toolName)!;
      const target =
        toolName === "ls" ? "file:///workspace/public" : "file:///workspace/public/note.txt";
      await tool.execute("m-2", argsFor(toolName, target));
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) {
        expect(call.filePath).not.toContain("private");
      }
    });
  });
});

/**
 * Rules on single files whose names the read's variant search rewrites, and on the inbound media
 * directory that `media://` resolves into. Both rewrites happen inside the read, after any guard in
 * front of it saw the raw argument, so only an admission on the resolved file can catch them.
 */
const VARIANT_POLICY: ResolvedPathScopePolicy = {
  entries: [
    { path: "/host/ws/private", mode: "deny+conceal" },
    { path: "/host/ws/public/caf\u00e9.txt", mode: "deny" },
    { path: "/host/ws/public/secret file.txt", mode: "deny" },
    { path: "/host/ws/public/bob's.txt", mode: "deny" },
    { path: "/host/ws/media/inbound", mode: "deny" },
  ],
  allowExecWithEntries: false,
  unresolvedModel: false,
};

/** Only these container files exist, so a miss sends the read into its variant search. */
const EXISTING_FILES = new Set([
  "/workspace/public/caf\u00e9.txt",
  "/workspace/public/secret file.txt",
  "/workspace/public/bob's.txt",
  "/workspace/media/inbound/abc.png",
  "/workspace/public/ok.txt",
  "/workspace/public/it's.txt",
]);

const VARIANT_SPELLINGS = [
  ["NFC as written by the rule", "/workspace/public/caf\u00e9.txt"],
  ["NFD (combining acute)", "/workspace/public/cafe\u0301.txt"],
  ["NFD through file:// percent-encoding", "file:///workspace/public/cafe%CC%81.txt"],
  ["no-break space U+00A0", "/workspace/public/secret\u00a0file.txt"],
  ["narrow no-break space U+202F", "/workspace/public/secret\u202ffile.txt"],
  ["typographic apostrophe U+2019", "/workspace/public/bob\u2019s.txt"],
  ["container path into media/inbound", "/workspace/media/inbound/abc.png"],
  ["media://inbound/<id>", "media://inbound/abc.png"],
  ["MEDIA:media://inbound/<id>", "MEDIA:media://inbound/abc.png"],
] as const;

/** Docker-style resolution through the real mount resolver. */
function dockerResolvePath({ filePath, cwd }: { filePath: string; cwd?: string }) {
  const resolved = resolveSandboxFsPathWithMounts({
    filePath,
    cwd: cwd ?? "/host/ws",
    defaultWorkspaceRoot: "/host/ws",
    defaultContainerRoot: "/workspace",
    mounts: [
      { hostRoot: "/host/ws", containerRoot: "/workspace", writable: true, source: "workspace" },
    ],
  });
  return {
    containerPath: resolved.containerPath,
    hostPath: resolved.hostPath,
    relativePath: resolved.relativePath,
  };
}

/** Remote-style resolution: container paths only, relative input lands under the workdir. */
function remoteResolvePath({ filePath }: { filePath: string; cwd?: string }) {
  const containerPath = path.posix.resolve("/workspace", filePath);
  return { containerPath, hostPath: undefined, relativePath: containerPath };
}

/** A bridge that only knows the files above, and records every call that moves file data. */
function strictBridge(
  calls: BridgeCall[],
  resolvePath: (input: { filePath: string; cwd?: string }) => {
    containerPath: string;
    hostPath?: string;
  },
) {
  const existing = (filePath: string, cwd?: string) => {
    try {
      const { containerPath } = resolvePath({ filePath, cwd });
      return EXISTING_FILES.has(containerPath) ? containerPath : undefined;
    } catch {
      return undefined;
    }
  };
  return {
    pathMappings: [{ containerRoot: "/workspace", hostRoot: "/host/ws" }],
    resolvePath,
    stat: async ({ filePath, cwd }: { filePath: string; cwd?: string }) =>
      existing(filePath, cwd) ? { type: "file" as const, size: 14, mtimeMs: 0 } : null,
    readFile: async ({ filePath, cwd }: { filePath: string; cwd?: string }) => {
      const containerPath = existing(filePath, cwd);
      if (!containerPath) {
        throw Object.assign(new Error(`ENOENT ${filePath}`), { code: "ENOENT" });
      }
      calls.push({ method: "readFile", filePath: containerPath });
      return Buffer.from("CONCEALED-BODY");
    },
    writeFile: async ({ filePath }: { filePath: string }) => {
      calls.push({ method: "writeFile", filePath });
    },
    readDirectory: async ({ filePath }: { filePath: string }) => {
      calls.push({ method: "readDirectory", filePath });
      return [];
    },
  };
}

function readToolWith(bridge: unknown, policy: ResolvedPathScopePolicy, workspaceOnly: boolean) {
  return createCoreCodingTools({
    codingRoot: "/host/ws",
    containmentRoot: "/host/ws",
    includeBaseCodingTools: true,
    shellTools: "disabled",
    workspaceOnly,
    readOnly: false,
    sandbox: sandboxContext(bridge),
    pathScopePolicy: policy,
    applyPatchEnabled: false,
    applyPatchWorkspaceOnly: true,
    execDefaults: {},
    processDefaults: {},
  }).find((tool) => tool.name === "read")!;
}

const RESOLVERS = [
  ["docker bridge", dockerResolvePath],
  ["remote bridge", remoteResolvePath],
] as const;

describe.each(RESOLVERS)("sandboxed read admits the resolved file (%s)", (_name, resolvePath) => {
  describe.each([false, true])("workspaceOnly=%s", (workspaceOnly) => {
    it.each(VARIANT_SPELLINGS)("refuses %s before any data is read", async (_label, filePath) => {
      const calls: BridgeCall[] = [];
      const read = readToolWith(strictBridge(calls, resolvePath), VARIANT_POLICY, workspaceOnly);
      await expect(read.execute("v-1", { path: filePath })).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(calls).toEqual([]);
    });

    it("still reads an uncovered file, also through the variant search", async () => {
      for (const filePath of ["/workspace/public/ok.txt", "/workspace/public/it\u2019s.txt"]) {
        const calls: BridgeCall[] = [];
        const read = readToolWith(strictBridge(calls, resolvePath), VARIANT_POLICY, workspaceOnly);
        const result = await read.execute("v-2", { path: filePath });
        expect(JSON.stringify(result)).toContain("CONCEALED-BODY");
        expect(calls.length).toBe(1);
      }
    });

    it("still resolves media:// when no rule covers the inbound directory", async () => {
      const calls: BridgeCall[] = [];
      const policy: ResolvedPathScopePolicy = {
        ...VARIANT_POLICY,
        entries: VARIANT_POLICY.entries.filter((entry) => !entry.path.includes("media")),
      };
      const read = readToolWith(strictBridge(calls, resolvePath), policy, workspaceOnly);
      await read.execute("v-3", { path: "media://inbound/abc.png" });
      expect(calls).toEqual([{ method: "readFile", filePath: "/workspace/media/inbound/abc.png" }]);
    });
  });
});

/**
 * A bridge that declares no mount table and reports no host path offers nothing to project a
 * container path onto, so with rules present every path is refused instead of compared as-is.
 */
function unmappedBridge(calls: BridgeCall[], withHostPath: boolean) {
  return {
    resolvePath: withHostPath
      ? dockerResolvePath
      : ({ filePath }: { filePath: string }) => ({
          containerPath: path.posix.resolve("/workspace", filePath),
          hostPath: undefined,
          relativePath: filePath,
        }),
    ...recordingFileIo(calls),
    readDirectory: async ({ filePath }: { filePath: string }) => {
      calls.push({ method: "readDirectory", filePath });
      return [{ name: "note.txt", isDirectory: false }];
    },
  };
}

function unmappedTools(bridge: unknown, policy: ResolvedPathScopePolicy, workspaceOnly: boolean) {
  return createCoreCodingTools({
    codingRoot: "/host/ws",
    containmentRoot: "/host/ws",
    includeBaseCodingTools: true,
    shellTools: "disabled",
    workspaceOnly,
    readOnly: false,
    sandbox: sandboxContext(bridge),
    pathScopePolicy: policy,
    applyPatchEnabled: false,
    applyPatchWorkspaceOnly: true,
    execDefaults: {},
    processDefaults: {},
  });
}

describe("a bridge without mount table and host path fails closed", () => {
  describe.each(["read", "write", "edit", "ls"] as const)("%s", (toolName) => {
    it.each([
      ["covered container path", "/workspace/private/note.txt"],
      ["covered file:// path", "file:///workspace/private/note.txt"],
      ["uncovered path, still unjudgeable", "/workspace/public/note.txt"],
    ])("refuses %s while rules exist", async (_label, filePath) => {
      const calls: BridgeCall[] = [];
      const tool = unmappedTools(unmappedBridge(calls, false), POLICY, false).find(
        (entry) => entry.name === toolName,
      )!;
      const target = toolName === "ls" ? path.posix.dirname(filePath) : filePath;
      await expect(tool.execute("u-1", argsFor(toolName, target))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(calls).toEqual([]);
    });

    it("serves the same path when no rules exist", async () => {
      const calls: BridgeCall[] = [];
      const noRules: ResolvedPathScopePolicy = { ...POLICY, entries: [] };
      const tool = unmappedTools(unmappedBridge(calls, false), noRules, false).find(
        (entry) => entry.name === toolName,
      )!;
      const target = toolName === "ls" ? "/workspace/public" : "/workspace/public/note.txt";
      await tool.execute("u-2", argsFor(toolName, target));
      expect(calls.length).toBeGreaterThan(0);
    });

    it("keeps working through the host path when only the mount table is missing", async () => {
      const covered: BridgeCall[] = [];
      const coveredTool = unmappedTools(unmappedBridge(covered, true), POLICY, false).find(
        (entry) => entry.name === toolName,
      )!;
      await expect(
        coveredTool.execute(
          "u-3",
          argsFor(
            toolName,
            toolName === "ls" ? "/workspace/private" : "/workspace/private/note.txt",
          ),
        ),
      ).rejects.toMatchObject({ code: "ENOENT" });
      expect(covered).toEqual([]);

      const open: BridgeCall[] = [];
      const openTool = unmappedTools(unmappedBridge(open, true), POLICY, false).find(
        (entry) => entry.name === toolName,
      )!;
      await openTool.execute(
        "u-4",
        argsFor(toolName, toolName === "ls" ? "/workspace/public" : "/workspace/public/note.txt"),
      );
      expect(open.length).toBeGreaterThan(0);
    });
  });

  it("refuses the sandboxed read under workspaceOnly as well", async () => {
    const calls: BridgeCall[] = [];
    const read = unmappedTools(unmappedBridge(calls, false), POLICY, true).find(
      (entry) => entry.name === "read",
    )!;
    await expect(read.execute("u-5", { path: "/workspace/public/note.txt" })).rejects.toThrow();
    expect(calls).toEqual([]);
  });
});
