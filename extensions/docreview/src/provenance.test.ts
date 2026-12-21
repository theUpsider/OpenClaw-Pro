import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import plugin from "../index.js";
import { registerDocReviewMethods } from "./rpc.js";
import { DocReviewService } from "./service.js";
import { reviewOrigin } from "./store.js";
import { createDocReviewTools } from "./tools.js";

const caller = { agentId: "editor", sessionKey: "agent:editor:main" };
const spoof = { agentId: "other", sessionKey: "agent:other:main", cardId: "fake" };
let root: string;
let service: DocReviewService;
let file: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "docreview-origin-"));
  file = path.join(root, "notes.md");
  await fs.writeFile(file, "Synthetic draft");
  service = new DocReviewService({ dataDir: path.join(root, "store"), fileRoots: [root] });
  await service.init();
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function storedDocument() {
  const documents = await service.listDocuments();
  expect(documents).toHaveLength(1);
  return (await service.readDocument(documents[0]!.id)).document;
}

it("registers the revision and ingestion tools in a context-bound factory", () => {
  const registerTool = vi.fn();
  plugin.register(createTestPluginApi({ id: "docreview", registerTool }));
  const [factory, options] = registerTool.mock.calls[0]!;
  expect(options.names).toEqual(expect.arrayContaining(["docreview_revise", "docreview_ingest"]));
  expect(factory(caller).map((tool: { name: string }) => tool.name)).toEqual(options.names);
});

async function gatewayResponse(method: string, params: Record<string, unknown>, internal = {}) {
  const registerGatewayMethod = vi.fn();
  registerDocReviewMethods(
    createTestPluginApi({ id: "docreview", registerGatewayMethod }),
    () => service,
  );
  const handler = registerGatewayMethod.mock.calls.find(([name]) => name === method)?.[1];
  const respond = vi.fn();
  await handler({ params, client: { internal }, respond });
  expect(respond).toHaveBeenCalledTimes(1);
  return respond.mock.calls[0]!;
}

async function request(method: string, params: Record<string, unknown>, internal = {}) {
  const [ok, result] = await gatewayResponse(method, params, internal);
  expect(ok).toBe(true);
  return result;
}

it("takes the ingest tool origin from its session, not model input", async () => {
  const tool = createDocReviewTools(() => service, caller).find(
    (t) => t.name === "docreview_ingest",
  );
  await tool!.execute("test", { path: file, ...spoof, origin: spoof });
  const document = await storedDocument();
  expect(document.sources[0]).toMatchObject(caller);
  expect(reviewOrigin(document)).toEqual({ ...caller, fallback: false });
});

it("keeps the annotation anchor and proposal from a gateway request", async () => {
  await request("docreview.document.ingest", { path: file });
  const document = await storedDocument();
  const range = { start: 0, end: 9 };
  const proposal = { replacement: "Example", note: "Clarify" };
  const annotation = await request("docreview.annotations.create", {
    documentId: document.id,
    tool: "comment",
    body: "Edit",
    quote: "Synthetic",
    range,
    proposal,
    origin: "human",
    via: "ui",
  });
  expect(annotation).toMatchObject({
    anchor: { kind: "text-quote", quote: "Synthetic", range },
    proposal,
    origin: "human",
    via: "ui",
  });
});

it.each(["create", "dictate"])(
  "rejects malformed text offsets before %s persists an annotation",
  async (action) => {
    await request("docreview.document.ingest", { path: file });
    const document = await storedDocument();
    const method = `docreview.annotations.${action}`;
    const input = {
      documentId: document.id,
      quote: "Synthetic",
      ...(action === "create"
        ? { tool: "comment", body: "Edit" }
        : { via: "dictation", segmentId: "segment", text: "Edit" }),
    };
    for (const range of [
      { start: Number.NaN, end: 9 },
      { start: 0, end: Number.POSITIVE_INFINITY },
      { start: 0.5, end: 9 },
      { start: 0, end: 8.5 },
      { start: -1, end: 9 },
      { start: 9, end: 0 },
      { start: 0 },
    ]) {
      const [ok, , error] = await gatewayResponse(method, { ...input, range });
      expect(ok, String(range.start) + ":" + String(range.end)).toBe(false);
      expect(error).toMatchObject({
        code: "INVALID_REQUEST",
        message: expect.stringMatching(/range/),
      });
    }
    expect(await service.listAnnotations(document.id)).toEqual([]);
    const range = { start: 0, end: 9 };
    expect(await request(method, { ...input, range })).toMatchObject({ anchor: { range } });
  },
);

it("uses the gateway caller without persisting its other runtime fields", async () => {
  await request(
    "docreview.ingest.link",
    { path: file, ...spoof, origin: spoof },
    {
      agentToolCaller: { ...caller, runtimePolicySessionKey: "private" },
    },
  );
  const document = await storedDocument();
  expect(document.sources[0]).toMatchObject(caller);
  expect(document.sources[0]).not.toHaveProperty("runtimePolicySessionKey");
  expect(reviewOrigin(document)).toEqual({ ...caller, fallback: false });
});

it("identifies legacy and unattributed documents explicitly even with spoofed parameters", async () => {
  await request("docreview.document.ingest", {
    path: file,
    origin: spoof,
    ...spoof,
    reference: "workboard-artifact:fake:file",
  });
  const document = await storedDocument();
  expect((await service.readDocument(document.id)).origin).toEqual({
    agentId: "main",
    fallback: true,
  });
});

it("carries trusted Workboard context through attachment ingest and preserves it on retry", async () => {
  const origin = { ...caller, cardId: "card-1" };
  const params = { name: "notes.md", contentBase64: "YWJj", reference: "r", origin };
  const internal = { pluginRuntimeOwnerId: "workboard" };
  await request("docreview.document.ingestBytes", params, internal);
  await request("docreview.document.ingestBytes", { ...params, origin: spoof }, internal);
  const document = await storedDocument();
  expect(reviewOrigin(document)).toEqual({ ...origin, fallback: false });
  expect(document.sources).toHaveLength(1);
});

it("associates a later card request without redirecting the original session", async () => {
  const { document } = await request(
    "docreview.ingest.link",
    { path: file },
    { agentRuntimeIdentity: caller },
  );
  const params = { documentId: document.id, origin: spoof };
  const internal = { pluginRuntimeOwnerId: "workboard" };
  await request("docreview.ingest.card", params, internal);
  await request("docreview.ingest.card", params, internal);
  const stored = await storedDocument();
  expect(stored.sources).toHaveLength(2);
  expect(reviewOrigin(stored)).toEqual({ ...caller, cardId: spoof.cardId, fallback: false });
});
