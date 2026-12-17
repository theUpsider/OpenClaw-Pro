import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { createDeferredCore } from "../../shared/deferred.js";

type InboxRequest = { headers: IncomingHttpHeaders; body: Record<string, unknown> };

/**
 * A stand-in Ohr inbox that stores each idempotency key once. "drop-ack" stores the entry
 * but destroys the socket, so the Gateway never sees the acknowledgment. Once the scripted
 * replies run out, every request gets the default status.
 */
export async function startOhrInboxForTest(replies: Array<"drop-ack" | number>) {
  const requests: InboxRequest[] = [];
  const stored = new Map<string, Record<string, unknown>>();
  const acknowledged = createDeferredCore();
  let defaultReply = 200;
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk: Buffer) => {
      raw += chunk.toString("utf8");
    });
    request.on("end", () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      requests.push({ headers: request.headers, body });
      const key = String(request.headers["idempotency-key"]);
      const reply = replies.shift() ?? defaultReply;
      if (reply === "drop-ack" || reply < 300) {
        if (!stored.has(key)) {
          stored.set(key, body);
        }
      }
      if (reply === "drop-ack") {
        request.socket.destroy();
        return;
      }
      response.writeHead(reply, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: reply < 300 }), () => {
        if (reply < 300) {
          acknowledged.resolve();
        }
      });
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/ohr/inbox/talk`,
    requests,
    stored,
    acknowledged: acknowledged.promise,
    setDefaultReply: (status: number) => {
      defaultReply = status;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
