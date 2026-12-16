import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import {
  detachedTalkResultKey,
  enqueueDetachedTalkResult,
  resolveDetachedTalkResultSink,
} from "./detached-result-outbox.js";
import { startOhrInboxForTest } from "./detached-result-outbox.test-support.js";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function startInbox(replies: Array<"drop-ack" | number>) {
  const inbox = await startOhrInboxForTest(replies);
  closers.push(inbox.close);
  return inbox;
}

const target = { deviceId: "device-ohr-1", sessionKey: "agent:main:main" };

it("re-offers the same key after a lost acknowledgment and stays empty afterwards", async () => {
  const inbox = await startInbox(["drop-ack", 200]);
  const warn = vi.fn();
  const runId = `run-${randomUUID()}`;
  const offer = () =>
    enqueueDetachedTalkResult({
      sink: { url: inbox.url, token: "inbox-secret" },
      target,
      runId,
      text: "The report is ready.",
      warn,
    });

  const outcome = offer();
  expect(offer()).toBeUndefined();
  await expect(outcome).resolves.toBe(true);

  const key = detachedTalkResultKey(target, runId);
  expect(inbox.requests).toHaveLength(2);
  for (const request of inbox.requests) {
    expect(request.headers).toMatchObject({
      "idempotency-key": key,
      "x-device-id": target.deviceId,
      authorization: "Bearer inbox-secret",
    });
  }
  expect([...inbox.stored.values()]).toEqual([
    expect.objectContaining({
      deviceId: target.deviceId,
      sessionKey: target.sessionKey,
      runId,
      kind: "result",
      key,
      text: "The report is ready.",
    }),
  ]);
  expect(offer()).toBeUndefined();
  expect(inbox.requests).toHaveLength(2);
  expect(warn).not.toHaveBeenCalled();
});

it("drops a rejected entry once without logging the endpoint, token, or answer", async () => {
  const inbox = await startInbox([401]);
  const warn = vi.fn();
  const runId = `run-${randomUUID()}`;

  await expect(
    enqueueDetachedTalkResult({
      sink: { url: inbox.url, token: "inbox-secret" },
      target,
      runId,
      text: "Private answer text",
      warn,
    }),
  ).resolves.toBe(false);

  expect(inbox.requests).toHaveLength(1);
  expect(warn).toHaveBeenCalledOnce();
  const message = String(warn.mock.calls[0]?.[0]);
  expect(message).toContain(runId);
  expect(message).toContain("HTTP 401");
  for (const secret of [inbox.url, "127.0.0.1", "inbox-secret", "Private answer text"]) {
    expect(message).not.toContain(secret);
  }
});

it("stays disabled until talk.ohrInbox.url is configured", () => {
  const warn = vi.fn();
  expect(resolveDetachedTalkResultSink({}, warn)).toBeUndefined();
  expect(resolveDetachedTalkResultSink({ talk: { ohrInbox: { url: " " } } }, warn)).toBeUndefined();
  expect(
    resolveDetachedTalkResultSink(
      { talk: { ohrInbox: { url: "http://127.0.0.1:9/ohr", token: "inbox-secret" } } },
      warn,
    ),
  ).toEqual({ url: "http://127.0.0.1:9/ohr", token: "inbox-secret" });
  expect(
    resolveDetachedTalkResultSink(
      {
        talk: {
          ohrInbox: {
            url: "http://127.0.0.1:9/ohr",
            token: { source: "env", provider: "default", id: "OHR_INBOX_TOKEN" },
          },
        },
      },
      warn,
    ),
  ).toBeUndefined();
  expect(warn).toHaveBeenCalledOnce();
});
