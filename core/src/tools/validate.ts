/**
 * Validates and coerces tool arguments against the JsonSchema subset used by ToolSpec.
 * Local models are sloppy: they send numbers as strings, booleans as "true", a single item instead of
 * an array, or JSON-encoded objects as strings. We coerce where unambiguous and return precise errors
 * otherwise (the error text is fed back to the model so it can retry).
 */
import type { JsonSchema } from "@jarvis/protocol";

export type ValidationResult = { ok: true; value: Record<string, unknown> } | { ok: false; error: string };

export function validateArgs(schema: JsonSchema, raw: unknown): ValidationResult {
  let input = raw;
  if (input === undefined || input === null || input === "") input = {};
  if (typeof input === "string") {
    try {
      input = JSON.parse(input);
    } catch {
      return { ok: false, error: "arguments must be a JSON object" };
    }
  }
  const errors: string[] = [];
  const value = coerce(schema, input, "", errors);
  if (errors.length) return { ok: false, error: errors.slice(0, 5).join("; ") };
  return { ok: true, value: value as Record<string, unknown> };
}

function typeName(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

function coerce(schema: JsonSchema, v: unknown, at: string, errors: string[]): unknown {
  const where = at || "arguments";
  switch (schema.type) {
    case "object": {
      if (typeof v === "string") {
        try {
          v = JSON.parse(v);
        } catch {}
      }
      if (typeof v !== "object" || v === null || Array.isArray(v)) {
        errors.push(`${where} must be an object (got ${typeName(v)})`);
        return v;
      }
      const src = v as Record<string, unknown>;
      // A free-form object (no properties declared, e.g. a macro step's arguments): kept as given.
      if (schema.properties === undefined && !schema.required?.length) return src;
      const out: Record<string, unknown> = {};
      const props = schema.properties ?? {};
      for (const req of schema.required ?? []) {
        if (src[req] === undefined || src[req] === null || src[req] === "") errors.push(`missing required "${at ? at + "." : ""}${req}"`);
      }
      for (const [k, val] of Object.entries(src)) {
        const ps = props[k];
        if (!ps) continue; // drop unknown keys silently (models often add extras)
        if (val === null || val === undefined) continue;
        if (val === "" && !(schema.required ?? []).includes(k) && ps.type !== "string") continue;
        out[k] = coerce(ps, val, at ? `${at}.${k}` : k, errors);
      }
      return out;
    }
    case "string": {
      let s: unknown = v;
      if (typeof s === "number" || typeof s === "boolean") s = String(s);
      if (typeof s !== "string") {
        errors.push(`${where} must be a string (got ${typeName(v)})`);
        return v;
      }
      if (schema.enum && !schema.enum.includes(s)) {
        // case-insensitive / separator-insensitive enum match
        const norm = (x: string) => x.toLowerCase().replace(/[\s_-]/g, "");
        const hit = schema.enum.find((e) => typeof e === "string" && norm(e) === norm(s as string));
        if (hit !== undefined) return hit;
        errors.push(`${where} must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(", ")}`);
      }
      return s;
    }
    case "number":
    case "integer": {
      let n: unknown = v;
      if (typeof n === "string" && n.trim() !== "" && !Number.isNaN(Number(n.trim().replace(/%$/, "")))) n = Number(n.trim().replace(/%$/, ""));
      if (typeof n !== "number" || !Number.isFinite(n)) {
        errors.push(`${where} must be a ${schema.type} (got ${typeName(v)})`);
        return v;
      }
      if (schema.type === "integer") {
        if (!Number.isInteger(n)) n = Math.round(n);
      }
      if (schema.enum && !schema.enum.includes(n as number)) errors.push(`${where} must be one of ${schema.enum.join(", ")}`);
      return n;
    }
    case "boolean": {
      if (typeof v === "boolean") return v;
      if (v === "true" || v === 1 || v === "1" || v === "yes") return true;
      if (v === "false" || v === 0 || v === "0" || v === "no") return false;
      errors.push(`${where} must be a boolean (got ${typeName(v)})`);
      return v;
    }
    case "array": {
      let arr: unknown = v;
      if (typeof arr === "string") {
        const t = arr.trim();
        if (t.startsWith("[")) {
          try {
            arr = JSON.parse(t);
          } catch {}
        }
      }
      if (!Array.isArray(arr)) arr = [arr];
      const items = schema.items;
      return (arr as unknown[]).map((x, i) => (items ? coerce(items, x, `${where}[${i}]`, errors) : x));
    }
    default:
      return v;
  }
}
