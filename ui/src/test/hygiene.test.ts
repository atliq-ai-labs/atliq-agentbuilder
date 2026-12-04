import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// The console is a product codebase: it must not mention material from other domains, or the documents
// it was specified from. The words are assembled from fragments so this file does not contain them.
const w = (...parts: string[]) => parts.join("");
const FORBIDDEN = [
  w("coh", "ort"),
  w("lear", "ner"),
  w("instruc", "tor"),
  w("boot", "camp"),
  w("cour", "se"),
  w("simul", "at"),
  w("sp", "ec file"),
  w("P", "RD"),
  w("Atliq_", "SDK_", "P", "RD"),
  w("Atliq_", "UI_", "Kit"),
  w("trai", "nee"),
  w("work", "shop"),
  w("assign", "ment"),
  w("homew", "ork"),
];

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const SKIP = new Set(["node_modules", "dist", "coverage", "test-results", "playwright-report", ".vite", "package-lock.json"]);

function* walk(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) yield* walk(full);
    else if (/\.(ts|tsx|js|mjs|css|json|html|svg|md)$/.test(name)) yield full;
  }
}

describe("product hygiene", () => {
  it("keeps off-topic and specification vocabulary out of the console's code, docs and fixtures", () => {
    const hits: string[] = [];
    for (const file of walk(ROOT)) {
      if (file.endsWith("hygiene.test.ts")) continue;
      const text = readFileSync(file, "utf8");
      for (const word of FORBIDDEN) {
        const re = new RegExp(word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), word === word.toUpperCase() ? "" : "i");
        if (re.test(text)) hits.push(`${path.relative(ROOT, file)}: ${word.length} letters starting ${word.slice(0, 2)}`);
      }
    }
    expect(hits).toEqual([]);
  });
});
