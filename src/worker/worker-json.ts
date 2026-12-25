const CIRCULAR_VALUE = "[Circular]";

function readToJson(value: object, key: string): unknown {
  // An own toJSON function survives redaction; calling it could emit unredacted data.
  if (Object.hasOwn(value, "toJSON")) {
    return value;
  }
  // SAFETY: reading an optional property from a non-null object; its type is checked below.
  const toJSON = (value as { toJSON?: unknown }).toJSON;
  if (typeof toJSON !== "function") {
    return value;
  }
  // SAFETY: the typeof check above proves this is callable.
  return (toJSON as (key: string) => unknown).call(value, key);
}

function defineDataProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

export function normalizeWorkerJsonValue(value: unknown): unknown {
  const stack = new WeakSet<object>();

  const visit = (entry: unknown, key: string, inArray: boolean): unknown => {
    let current = entry;
    if (current !== null && typeof current === "object") {
      try {
        current = readToJson(current, key);
      } catch {
        return inArray ? null : undefined;
      }
    }
    if (current === null) {
      return null;
    }
    switch (typeof current) {
      case "string":
      case "boolean":
        return current;
      case "number":
        return Number.isFinite(current) ? (Object.is(current, -0) ? 0 : current) : null;
      case "bigint":
        return current.toString();
      case "undefined":
      case "function":
      case "symbol":
        return inArray ? null : undefined;
      case "object":
        break;
      default:
        return inArray ? null : undefined;
    }
    const object = current;
    if (stack.has(object)) {
      return CIRCULAR_VALUE;
    }
    stack.add(object);
    try {
      if (Array.isArray(object)) {
        const result: unknown[] = [];
        for (let index = 0; index < object.length; index += 1) {
          const normalized = visit(object[index], String(index), true);
          result.push(normalized === undefined ? null : normalized);
        }
        return result;
      }
      const result: Record<string, unknown> = {};
      // SAFETY: arrays returned above, so this is a non-null, non-array object.
      const record = object as Record<string, unknown>;
      for (const propertyKey of Object.keys(record)) {
        const normalized = visit(record[propertyKey], propertyKey, false);
        if (normalized !== undefined) {
          defineDataProperty(result, propertyKey, normalized);
        }
      }
      return result;
    } catch {
      return inArray ? null : undefined;
    } finally {
      stack.delete(object);
    }
  };

  return visit(value, "", false);
}
