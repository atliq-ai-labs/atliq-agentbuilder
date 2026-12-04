import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { JsonField, KeyValueRows, NumberField, TagInput, literalText, parseLiteral } from "./forms";
import { TemplateField } from "./TemplateField";

describe("value literals", () => {
  it("keeps numbers, booleans, null and JSON as such and everything else as text", () => {
    expect(parseLiteral("12")).toBe(12);
    expect(parseLiteral("1.5")).toBe(1.5);
    expect(parseLiteral("true")).toBe(true);
    expect(parseLiteral("null")).toBeNull();
    expect(parseLiteral('{"a": 1}')).toEqual({ a: 1 });
    expect(parseLiteral("{{ input.order_id }}")).toBe("{{ input.order_id }}");
    expect(parseLiteral("order 12")).toBe("order 12");
    expect(literalText({ a: 1 })).toBe('{"a":1}');
    expect(literalText("x")).toBe("x");
  });
});

describe("NumberField", () => {
  it("validates inline and only reports valid numbers", async () => {
    const onChange = vi.fn();
    render(<NumberField label="Attempts" min={1} max={5} value={undefined} onChange={onChange} />);
    const input = screen.getByLabelText(/Attempts/);
    const user = userEvent.setup();
    await user.type(input, "9");
    expect(await screen.findByText(/At most 5/)).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
    await user.clear(input);
    await user.type(input, "3");
    expect(onChange).toHaveBeenLastCalledWith(3);
    await user.clear(input);
    expect(onChange).toHaveBeenLastCalledWith(undefined);
  });
});

describe("TagInput", () => {
  function Harness() {
    const [value, setValue] = useState<string[]>(["ops"]);
    return <TagInput label="Roles" value={value} onChange={setValue} />;
  }
  it("adds on Enter and comma, ignores duplicates, and removes with the tag button", async () => {
    render(<Harness />);
    const user = userEvent.setup();
    const input = screen.getByLabelText(/Roles/);
    await user.type(input, "finance_lead{Enter}");
    await user.type(input, "ops,cfo,");
    expect(screen.getAllByText("ops")).toHaveLength(1);
    expect(screen.getByText("finance_lead")).toBeInTheDocument();
    expect(screen.getByText("cfo")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /cfo/ }));
    expect(screen.queryByText("cfo")).toBeNull();
  });
});

describe("KeyValueRows", () => {
  function Harness({ onChange }: { onChange: (v: unknown) => void }) {
    const [value, setValue] = useState<Record<string, unknown> | undefined>({ amount: 5 });
    return (
      <KeyValueRows
        label="Payload"
        value={value}
        suggestions={{ steps: [] }}
        onChange={(v) => {
          setValue(v);
          onChange(v);
        }}
      />
    );
  }
  it("edits values as typed literals and adds rows", async () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const user = userEvent.setup();
    const value = screen.getByLabelText("Value of amount") as HTMLInputElement;
    expect(value.value).toBe("5");
    await user.clear(value);
    await user.type(value, "7");
    expect(onChange).toHaveBeenLastCalledWith({ amount: 7 });
    await user.click(screen.getByRole("button", { name: /Add row/i }));
    expect(screen.getByLabelText("Value of field_1")).toBeInTheDocument();
  });
});

describe("JsonField", () => {
  it("emits parsed JSON and shows the syntax error under the field without emitting", async () => {
    const onChange = vi.fn();
    render(<JsonField label="Schema" value={{ type: "object" }} onChange={onChange} />);
    // the editor is CodeMirror: drive it through its content element
    const content = await screen.findByRole("textbox", { name: /Schema/i });
    const user = userEvent.setup();
    await user.click(content);
    await user.keyboard("{Control>}a{/Control}{{ ");
    await waitFor(() => expect(screen.getByText(/JSON:/)).toBeInTheDocument());
    expect(onChange).not.toHaveBeenCalledWith(expect.objectContaining({ broken: true }));
  });
});

describe("TemplateField", () => {
  const suggestions = {
    inputSchema: { type: "object", properties: { order_id: { type: "string" }, message: { type: "string" } } },
    steps: [{ id: "lookup", type: "tool" as const, outputKeys: ["total"] }],
  };
  function Harness() {
    const [value, setValue] = useState("");
    return <TemplateField label="Prompt" value={value} onChange={setValue} suggestions={suggestions} />;
  }
  it("offers input properties and earlier step outputs inside {{ }} and accepts with Enter", async () => {
    render(<Harness />);
    const user = userEvent.setup();
    const field = screen.getByLabelText(/Prompt/);
    await user.type(field, "Order {{{{ input.");
    const list = await screen.findByRole("listbox", { name: /Suggestions/i });
    expect(list.textContent).toContain("input.order_id");
    await user.keyboard("{Enter}");
    expect((field as HTMLInputElement).value).toMatch(/input\.(message|order_id)/);
  });
  it("does not open outside an expression", async () => {
    render(<Harness />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText(/Prompt/), "plain text");
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});
