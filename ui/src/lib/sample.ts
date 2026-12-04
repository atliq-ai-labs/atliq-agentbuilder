import { asRecord } from "../spec/types";

/** A sample value for a JSON Schema: examples and defaults first, then plausible values by name and type. */
export function sampleFromSchema(schema: unknown, name = "", depth = 0): unknown {
  const s = asRecord(schema);
  if (!s || depth > 5) return null;
  if (s.default !== undefined) return s.default;
  if (Array.isArray(s.examples) && s.examples.length) return s.examples[0];
  if (s.example !== undefined) return s.example;
  if (s.const !== undefined) return s.const;
  if (Array.isArray(s.enum) && s.enum.length) return s.enum[0];
  const type = Array.isArray(s.type) ? s.type.find((t) => t !== "null") : s.type;
  switch (type) {
    case "string": {
      const n = name.toLowerCase();
      if (s.format === "date-time") return "2026-03-14T09:30:00Z";
      if (s.format === "date") return "2026-03-14";
      if (s.format === "email") return "maya.okafor@example.com";
      if (s.format === "uri" || s.format === "url") return "https://example.com";
      // an order the shipped example tools service knows (delivered, 8400)
      if (n.includes("order")) return "O-1042";
      if (n.includes("email")) return "maya.okafor@example.com";
      if (n.includes("message") || n.includes("question") || n.includes("text")) return "Hello, I need some help with my order.";
      if (n.includes("name")) return "Maya Okafor";
      if (typeof s.minLength === "number" && s.minLength > 6) return "x".repeat(s.minLength);
      return name ? `sample ${name.replace(/_/g, " ")}` : "sample";
    }
    case "integer":
      return typeof s.minimum === "number" ? s.minimum : 1;
    case "number": {
      const n = name.toLowerCase();
      if (n.includes("amount") || n.includes("total") || n.includes("price")) return 8400;
      return typeof s.minimum === "number" ? s.minimum : 1;
    }
    case "boolean":
      return true;
    case "array":
      return [sampleFromSchema(s.items, name, depth + 1)];
    case "object":
    default: {
      const props = asRecord(s.properties);
      if (!props && type !== "object") return null;
      const out: Record<string, unknown> = {};
      const required = Array.isArray(s.required) ? (s.required as string[]) : Object.keys(props ?? {});
      for (const key of required) out[key] = sampleFromSchema(props?.[key], key, depth + 1);
      return out;
    }
  }
}
