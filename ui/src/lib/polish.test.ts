import { describe, expect, it } from "vitest";
import type { CommandItem } from "@atliq/ui";
import { rankCommands } from "@/app/rank";
import { buildModel, resolvePositions, spotAfter } from "@/editor/model";
import { lineColAt, parseText } from "@/editor/yamlOps";
import { sampleFromSchema } from "@/lib/sample";
import { limitationBlocks, parseMarkdown } from "@/pages/AboutPage";

const cmd = (title: string, extra: Partial<CommandItem> = {}): CommandItem => ({ id: title, title, onSelect: () => undefined, ...extra }) as CommandItem;

describe("command ranking", () => {
  it("puts a prefix match on a title before a loose match on a hint", () => {
    const items = [cmd("Runs", { group: "Go to", hint: "Every run, newest first" }), cmd("Refund with approval", { group: "Agents" })];
    expect(rankCommands(items, "ref").map((i) => i.title)).toEqual(["Refund with approval"]);
  });
  it("drops scattered-letter matches", () => {
    expect(rankCommands([cmd("Go to a run by id", { group: "Go to" })], "rid")).toEqual([]);
  });
});

describe("sample input", () => {
  it("uses an order id the example tools service knows", () => {
    expect(sampleFromSchema({ type: "object", required: ["order_id"], properties: { order_id: { type: "string" } } })).toEqual({ order_id: "O-1042" });
  });
});

describe("click-to-add placement", () => {
  const spec = {
    spec: {
      workflow: {
        start: "a",
        steps: [
          { id: "a", type: "end", output: {} },
          { id: "b", type: "end", output: {} },
        ],
      },
    },
  };
  it("never lands on an existing node", () => {
    const model = buildModel(spec);
    const positions = resolvePositions(model);
    const at = spotAfter(positions, "a", model.nodes);
    for (const p of Object.values(positions)) expect(Math.abs(p.x - at.x) < 248 && Math.abs(p.y - at.y) < 92).toBe(false);
  });
  it("gives unplaced nodes distinct positions", () => {
    const positions = Object.values(resolvePositions(buildModel(spec))).map((p) => `${p.x},${p.y}`);
    expect(new Set(positions).size).toBe(positions.length);
  });
});

describe("YAML errors", () => {
  it("report the line where the syntax error is", () => {
    const text = "a: 1\nb: 2\nc: 3\n  bogus: [1, 2\n";
    const parsed = parseText(text);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.problems[0]?.line).toBeGreaterThan(1);
    expect(lineColAt("a\nbb\nccc", 5).line).toBe(3);
  });
});

describe("known limitations", () => {
  it("shows the list without repeating the intro paragraph", () => {
    const blocks = limitationBlocks("# Title\n\nIntro text.\n\n1. **One.** first\n2. **Two.** second\n");
    expect(blocks[0]?.kind).toBe("ol");
    expect(parseMarkdown("# T\n\ntext").length).toBe(2);
  });
});
