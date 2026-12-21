import { expect, it } from "vitest";
import { GatewayConfigSchema } from "./zod-schema.gateway.js";

it.each(["publicationReadEnabled", "steeringEnabled", "publicationWriteEnabled"])(
  "accepts only explicit boolean %s settings",
  (key) => {
    for (const value of [undefined, false, true]) {
      expect(GatewayConfigSchema.safeParse({ sessionControl: { [key]: value } }).success).toBe(
        true,
      );
    }
    for (const value of ["true", 1, null, {}, []]) {
      expect(GatewayConfigSchema.safeParse({ sessionControl: { [key]: value } }).success).toBe(
        false,
      );
    }
  },
);

it("requires a matching subscription profile on every observer route", () => {
  const primary = "openai/model@openai:user@example.org";
  const parse = (route: string, fallbacks?: string[]) =>
    GatewayConfigSchema.safeParse({
      controlUi: { sessionObserverModel: { primary: route, fallbacks } },
    }).success;
  expect(parse(primary, ["anthropic/other@anthropic:team"])).toBe(true);
  for (const invalid of [
    "",
    "openai/model",
    "openai/model@anthropic:team",
    "openai/model@openai:",
  ]) {
    expect(parse(invalid)).toBe(false);
    expect(parse(primary, [invalid])).toBe(false);
  }
});
