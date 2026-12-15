import { Type, type TUnsafe } from "typebox";

/**
 * Emits compact JSON Schema `{ type: "string", enum: [...] }` instead of verbose
 * `anyOf: [{ type: "string", const: ... }]`, cutting tool-schema prompt tax (~65% per enum)
 * while remaining fully compatible with AJV / Pi tool validation (Round 007 finding).
 */
export function stringEnum<const T extends readonly [string, ...string[]]>(
  values: T,
  options?: { description?: string },
): TUnsafe<T[number]> {
  return Type.Unsafe<T[number]>({
    type: "string",
    enum: [...values],
    ...(options?.description === undefined ? {} : { description: options.description }),
  });
}
