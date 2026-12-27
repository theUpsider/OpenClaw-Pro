import { describe, expect, it } from "vitest";
import { GatewayConfigSchema } from "./zod-schema.gateway.js";

const ingress = { domain: "previews.example.net", port: 18890 };

describe("portal-only Tailscale Serve", () => {
  const portals = { tailscaleServeHostname: "machine.example.ts.net" };

  it("accepts a pinned MagicDNS hostname on a LAN Gateway", () => {
    expect(GatewayConfigSchema.parse({ bind: "lan", portals })?.portals).toEqual(portals);
  });

  it.each([
    "",
    "machine",
    "machine.example.net",
    "*.example.ts.net",
    "https://machine.example.ts.net",
    "machine.example.ts.net:443",
    "machine.example.ts.net/",
    "127.0.0.1",
    "[::1]",
    "machine..ts.net",
    "machine.example.ts.net.",
  ])("rejects invalid pin %s", (tailscaleServeHostname) => {
    expect(GatewayConfigSchema.safeParse({ portals: { tailscaleServeHostname } }).success).toBe(
      false,
    );
  });

  it.each([
    { portals: { ...portals, ingress } },
    { portals, tailscale: { mode: "serve" } },
    { portals, tailscale: { mode: "funnel" } },
  ])("rejects competing ingress: %j", (gateway) => {
    expect(GatewayConfigSchema.safeParse(gateway).success).toBe(false);
  });
});

describe("private portal ingress config", () => {
  it.each(["https://previews.example.net", "*.example.net", "127.0.0.1"])(
    "rejects unsafe domain %s",
    (domain) => {
      expect(
        GatewayConfigSchema.safeParse({ portals: { ingress: { ...ingress, domain } } }).success,
      ).toBe(false);
    },
  );

  it("rejects a port shared with the Gateway", () => {
    expect(
      GatewayConfigSchema.safeParse({ portals: { ingress: { ...ingress, port: 18789 } } }).success,
    ).toBe(false);
  });

  it.each(["https://previews.example.net", "https://CONTROL.PREVIEWS.EXAMPLE.NET:8443"])(
    "rejects Gateway and Control UI hostname collision %s",
    (origin) => {
      expect(
        GatewayConfigSchema.safeParse({ publicOrigin: origin, portals: { ingress } }).success,
      ).toBe(false);
      expect(
        GatewayConfigSchema.safeParse({
          controlUi: { allowedOrigins: [origin] },
          portals: { ingress },
        }).success,
      ).toBe(false);
    },
  );
});

describe("permanent portal config", () => {
  const parse = (gateway: Record<string, unknown>) => GatewayConfigSchema.safeParse(gateway);

  it("accepts named loopback apps", () => {
    expect(
      parse({
        portals: {
          ingress,
          permanent: { app: { port: 8770, title: "App", description: "Notes", path: "/home" } },
        },
      }).success,
    ).toBe(true);
  });

  it.each([
    ["an uppercase name", { App: { port: 8770 } }],
    ["a relative path", { app: { port: 8770, path: "home" } }],
    ["an unknown field", { app: { port: 8770, host: "0.0.0.0" } }],
    ["the Gateway port", { app: { port: 18789 } }],
    ["the ingress port", { app: { port: ingress.port } }],
    ["a duplicate port", { app: { port: 8770 }, other: { port: 8770 } }],
  ])("rejects %s", (_case, permanent) => {
    expect(parse({ portals: { ingress, permanent } }).success).toBe(false);
  });
});
