// The shape of plain data, written as data itself, so that what's read back from a file can be held
// to it before it's used, and so that the shape can be compared, as text, with the one a saved
// file was written in. Objects are held to their fields exactly: one too many is as wrong as one
// missing, so a shape that changes without its description changing is caught.

export type Shape =
  | "number"
  | "integer"
  | "boolean"
  | "string"
  | "bigint"
  | "bytes"
  | { optional: Shape }
  | { list: Shape }
  | { fields: Record<string, Shape> }
  /** Objects told apart by the string in field `by`, each with the fields of its own. */
  | { by: string; variants: Record<string, Record<string, Shape>> };

/** Throws, saying where, unless `value` has `shape`. */
export function checkShape(shape: Shape, value: unknown, at = "it"): void {
  const fail = (what: string): never => {
    throw new Error(`${at} isn't ${what}`);
  };
  if (typeof shape === "string") {
    const ok =
      shape === "number"
        ? typeof value === "number"
        : shape === "integer"
          ? Number.isSafeInteger(value)
          : shape === "boolean"
            ? typeof value === "boolean"
            : shape === "string"
              ? typeof value === "string"
              : shape === "bigint"
                ? typeof value === "bigint"
                : value instanceof Uint8Array;
    if (!ok) fail(`${shape === "integer" ? "an" : "a"} ${shape}`);
    return;
  }
  if ("optional" in shape) {
    if (value !== undefined) checkShape(shape.optional, value, at);
    return;
  }
  if ("list" in shape) {
    if (!Array.isArray(value)) fail("a list");
    (value as unknown[]).forEach((v, i) => checkShape(shape.list, v, `${at}[${i}]`));
    return;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail("an object");
  const record = value as Record<string, unknown>;
  let fields: Record<string, Shape>;
  if ("by" in shape) {
    const kind = record[shape.by];
    if (typeof kind !== "string" || !Object.hasOwn(shape.variants, kind))
      fail(`one of ${Object.keys(shape.variants).join(", ")}`);
    fields = { [shape.by]: "string", ...shape.variants[kind as string]! };
  } else {
    fields = shape.fields;
  }
  for (const key of Object.keys(record))
    if (!Object.hasOwn(fields, key)) fail(`without ${key}, which it has`);
  for (const [key, inner] of Object.entries(fields)) checkShape(inner, record[key], `${at}.${key}`);
}
