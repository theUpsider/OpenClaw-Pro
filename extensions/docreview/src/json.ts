import {
  asOptionalRecord as asRecord,
  readNonBlankString as asNonEmptyString,
} from "openclaw/plugin-sdk/string-coerce-runtime";

export { asRecord, asNonEmptyString };

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export function isJsonValue(value: unknown): value is JsonValue {
  if (value === null) {
    return true;
  }
  switch (typeof value) {
    case "string":
    case "number":
    case "boolean":
      return true;
    case "object":
      if (Array.isArray(value)) {
        return value.every(isJsonValue);
      }
      return Object.values(value as Record<string, unknown>).every(isJsonValue);
    default:
      return false;
  }
}

export function requireString(input: Record<string, unknown>, field: string): string {
  const value = asNonEmptyString(input[field]);
  if (!value) {
    throw new Error(`${field} is required`);
  }
  return value;
}
