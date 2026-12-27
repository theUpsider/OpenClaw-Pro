import { expect, expectTypeOf, it } from "vitest";
import type {
  ControlUiComponents,
  ControlUiComposerSendActionProps,
  ControlUiComposerSessionControlsProps,
  ControlUiDictationControlProps,
  ControlUiMarkdownProps,
} from "./control-ui.js";
import {
  attachCallerErrorDiagnostic,
  attachErrorDiagnostic,
  formatErrorMessageForCaller,
  formatErrorMessageForDisplay,
} from "./error-runtime.js";

it("exports the props accepted by the Control UI mounts", () => {
  expectTypeOf<ControlUiComponents["mountComposerSendAction"]>()
    .parameter(1)
    .toEqualTypeOf<ControlUiComposerSendActionProps>();
  expectTypeOf<ControlUiComponents["mountComposerSessionControls"]>()
    .parameter(1)
    .toEqualTypeOf<ControlUiComposerSessionControlsProps>();
  expectTypeOf<ControlUiComponents["mountDictationControl"]>()
    .parameter(1)
    .toEqualTypeOf<ControlUiDictationControlProps>();
  expectTypeOf<ControlUiComponents["mountMarkdown"]>()
    .parameter(1)
    .toEqualTypeOf<ControlUiMarkdownProps>();
});

it("only exposes explicitly caller-visible diagnostics through a wrapped error", () => {
  const cause = attachErrorDiagnostic(new Error("internal"), "display only");
  const error = new Error("failed", { cause });
  expect(formatErrorMessageForCaller(error, "tool execution failed")).toBe("tool execution failed");
  expect(attachCallerErrorDiagnostic(cause, "retry later")).toBe(cause);
  expect(formatErrorMessageForCaller(cause)).toBe("internal\nretry later");
  expect(formatErrorMessageForCaller(error, "tool execution failed")).toBe(
    "tool execution failed\nretry later",
  );
  expect(formatErrorMessageForDisplay(cause)).toBe("internal\ndisplay only");
});
