import { GUEST_FILESYSTEM_PYTHON } from "@openclaw/fs-safe/guest";

function replaceOnce(source: string, from: string, to: string): string {
  if (!source.includes(from)) {
    throw new Error(
      "The pinned @openclaw/fs-safe guest program changed; update the sandbox new-file mode compatibility fix.",
    );
  }
  return source.replace(from, to);
}

export function applySandboxGuestNewFileModeFix(source: string): string {
  let patched = source;
  patched = replaceOnce(
    patched,
    "def create_temp_file(parent_fd):",
    "def create_temp_file(parent_fd, mode=0o600):",
  );
  patched = replaceOnce(
    patched,
    "            fd = os.open(candidate, WRITE_FLAGS, 0o600, dir_fd=parent_fd)",
    "            fd = os.open(candidate, WRITE_FLAGS, mode, dir_fd=parent_fd)",
  );
  patched = replaceOnce(
    patched,
    [
      "def write_atomic(parent_fd, basename, stdin_buffer):",
      "    target_mode = existing_regular_file_mode(parent_fd, basename)",
      "    temp_fd = None",
    ].join("\n"),
    [
      "def write_atomic(parent_fd, basename, stdin_buffer):",
      "    target_mode = existing_regular_file_mode(parent_fd, basename)",
      "    create_mode = target_mode if target_mode is not None else 0o666",
      "    temp_fd = None",
    ].join("\n"),
  );
  return replaceOnce(
    patched,
    "        temp_name, temp_fd = create_temp_file(parent_fd)",
    "        temp_name, temp_fd = create_temp_file(parent_fd, create_mode)",
  );
}

const alreadyFixed = GUEST_FILESYSTEM_PYTHON.includes("create_temp_file(parent_fd, mode=0o600)");

export const SANDBOX_GUEST_FILESYSTEM_PYTHON = alreadyFixed
  ? GUEST_FILESYSTEM_PYTHON
  : applySandboxGuestNewFileModeFix(GUEST_FILESYSTEM_PYTHON);
