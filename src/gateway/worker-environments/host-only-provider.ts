// This native CLI has no worker protocol. Its identity must survive a cold or
// filtered registry, even when the profile would otherwise force API inference.
export function antigravityWorkerConflict(...ids: (string | undefined)[]) {
  return ids.some((id) => id?.trim().toLowerCase() === "acp-antigravity")
    ? "acp-antigravity"
    : undefined;
}
