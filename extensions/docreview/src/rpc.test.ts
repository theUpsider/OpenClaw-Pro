import type { GatewayRequestHandlerOptions } from "openclaw/plugin-sdk/gateway-runtime";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { expect, it, vi } from "vitest";
import { registerDocReviewMethods } from "./rpc.js";
import type { DocReviewService } from "./service.js";

it("carries the rendered preview on the document read and omits it without text", async () => {
  const methods = new Map<string, Parameters<OpenClawPluginApi["registerGatewayMethod"]>[1]>();
  const api = {
    registerGatewayMethod: (
      method: string,
      handler: Parameters<OpenClawPluginApi["registerGatewayMethod"]>[1],
    ) => methods.set(method, handler),
  } as unknown as OpenClawPluginApi;
  const readDocument = vi.fn(async (documentId: string) => ({
    document: { id: documentId },
    sha256: "a".repeat(64),
    bytes: 18,
    ...(documentId === "with-text" ? { text: "# Titel\n\nEin Absatz" } : {}),
  }));
  registerDocReviewMethods(api, () => ({ readDocument }) as unknown as DocReviewService);
  const call = async (documentId: string) => {
    const respond = vi.fn();
    await methods.get("docreview.document.read")!({
      params: { documentId },
      respond,
    } as unknown as GatewayRequestHandlerOptions);
    expect(respond.mock.calls[0]?.[0]).toBe(true);
    return respond.mock.calls[0]?.[1] as Record<string, unknown>;
  };

  const withText = await call("with-text");
  expect(withText.text).toBe("# Titel\n\nEin Absatz");
  expect(withText.previewHtml).toContain("<h1>Titel</h1>");
  expect(withText.previewHtml).toContain("<p>Ein Absatz</p>");

  // PDFs and other formats without an extracted text carry no preview.
  const withoutText = await call("scan");
  expect(withoutText).not.toHaveProperty("text");
  expect(withoutText).not.toHaveProperty("previewHtml");
});
