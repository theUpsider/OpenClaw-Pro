import type { Server } from "node:net";

type QaGatewayPortReservation = { port: number; release(): Promise<void> };

type QaGatewayPortReserver = (server: Server) => Promise<QaGatewayPortReservation>;

let testReserver: QaGatewayPortReserver | undefined;

/** Test hook: let a test route the gateway's port reservation to its own claimed listener. */
export function setQaGatewayPortReserverForTest(reserver: QaGatewayPortReserver | undefined): void {
  testReserver = reserver;
}

export async function reserveQaGatewayPort(server: Server): Promise<QaGatewayPortReservation> {
  if (testReserver) {
    return testReserver(server);
  }
  server.on("connection", (socket) => socket.destroy());
  const port = await new Promise<number>((resolve, reject) => {
    const handleError = (error: Error) => {
      server.close(() => {});
      reject(error);
    };
    server.once("error", handleError);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", handleError);
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("failed to reserve gateway port"));
        return;
      }
      resolve(address.port);
    });
  });
  let releasePromise: Promise<void> | undefined;
  return {
    port,
    release() {
      releasePromise ??= new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      return releasePromise;
    },
  };
}
