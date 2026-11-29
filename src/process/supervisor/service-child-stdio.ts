import type { SpawnStdioEntry } from "../spawn-secret-input.js";
import type { ServiceChildStart } from "./service-child-protocol.js";

export function setStdioEntry(stdio: SpawnStdioEntry[], fd: number, value: SpawnStdioEntry): void {
  while (stdio.length <= fd) {
    stdio.push("ignore");
  }
  stdio[fd] = value;
}

export function reserveStdioEntry(stdio: SpawnStdioEntry[], value: SpawnStdioEntry): number {
  let fd = 3;
  while (stdio[fd] !== undefined && stdio[fd] !== "ignore") {
    fd += 1;
  }
  setStdioEntry(stdio, fd, value);
  return fd;
}

/** Reserve the anchor's command stdio, including the suite's lineage and secret descriptors. */
export function commandStdio(start: ServiceChildStart) {
  const stdio: SpawnStdioEntry[] = [
    start.stdinMode === "inherit" ? "inherit" : "pipe",
    "pipe",
    "pipe",
  ];
  if (start.secretFd !== undefined) {
    setStdioEntry(stdio, start.secretFd, start.secretFd);
  }
  const lineageFd = reserveStdioEntry(stdio, start.lineageFd ?? "pipe");
  const inheritedLineageFds = [
    lineageFd,
    ...(start.parentLineageFds ?? []).map((fd) => reserveStdioEntry(stdio, fd)),
  ];
  if (start.ownedWorker) {
    stdio.push("ipc");
  }
  return { stdio, lineageFd, inheritedLineageFds };
}
