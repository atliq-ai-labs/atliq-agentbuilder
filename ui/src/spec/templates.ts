// Starting points for "New agent". Each returns YAML text (with a few comments) for the given slug and name.

export interface AgentTemplate {
  id: "blank" | "tool" | "approval";
  title: string;
  description: string;
  render: (slug: string, name: string, description: string) => string;
}

const q = (text: string) => JSON.stringify(text);

function header(slug: string, name: string, description: string): string {
  return [
    "apiVersion: atliq.agentbuilder/v1",
    "kind: Agent",
    "metadata:",
    `  id: ${slug}`,
    `  name: ${q(name)}`,
    ...(description ? [`  description: ${q(description)}`] : []),
  ].join("\n");
}

export const AGENT_TEMPLATES: AgentTemplate[] = [
  {
    id: "blank",
    title: "Blank",
    description: "One model call that answers the question it is given.",
    render: (slug, name, description) =>
      `${header(slug, name, description)}
spec:
  model: default
  instructions: |
    You are a helpful assistant. Answer briefly and use only the information you are given.
  input_schema:
    type: object
    required: [question]
    properties:
      question: {type: string}
  tools: []
  limits: {max_steps: 10, timeout_s: 120}
  workflow:
    start: answer
    steps:
      - id: answer
        type: llm
        prompt: "{{ input.question }}"
        next: done
      - {id: done, type: end, output: {text: "{{ steps.answer.output.text }}"}}
`,
  },
  {
    id: "tool",
    title: "Tool",
    description: "Look something up with a tool, then summarise the result.",
    render: (slug, name, description) =>
      `${header(slug, name, description)}
spec:
  model: default
  instructions: |
    You summarise order information for a support agent. Be concise and factual.
  input_schema:
    type: object
    required: [order_id]
    properties:
      order_id: {type: string}
  tools: [lookup_order]    # register this tool on the Tools page first
  limits: {max_steps: 10, timeout_s: 120}
  workflow:
    start: lookup
    steps:
      - {id: lookup, type: tool, tool: lookup_order, args: {order_id: "{{ input.order_id }}"}, next: summarise}
      - id: summarise
        type: llm
        prompt: "Summarise this order for a support agent: {{ steps.lookup.output }}"
        next: done
      - {id: done, type: end, output: {summary: "{{ steps.summarise.output.text }}"}}
`,
  },
  {
    id: "approval",
    title: "Approval flow",
    description: "Pause for a person to approve an amount before a tool call.",
    render: (slug, name, description) =>
      `${header(slug, name, description)}
spec:
  model: default
  instructions: |
    You handle refund requests carefully and never act without approval above the limit.
  input_schema:
    type: object
    required: [order_id, amount]
    properties:
      order_id: {type: string}
      amount: {type: number}
  tools: [issue_refund]
  limits: {max_steps: 10, timeout_s: 300}
  workflow:
    start: approve
    steps:
      - id: approve
        type: approval
        title: Approve refund
        summary: "Refund {{ input.amount }} on order {{ input.order_id }}"
        payload: {amount: "{{ input.amount }}"}
        editable: [amount]
        policy:
          rules:
            - when: "{{ payload.amount > 5000 }}"
              require: {roles: [finance_lead], count: 1, separation_of_duties: true, expires_in_s: 86400}
          default: allow
        on_reject: rejected
        next: refund
      - id: refund
        type: tool
        tool: issue_refund
        args: {order_id: "{{ input.order_id }}", amount: "{{ steps.approve.output.payload.amount }}"}
        next: done
      - {id: done, type: end, output: {status: refunded, refund: "{{ steps.refund.output }}"}}
      - {id: rejected, type: end, output: {status: rejected}}
`,
  },
];

/** A slug from a display name: lower case, digits and hyphens, 3 to 48 characters. */
export function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return slug;
}

export const SLUG_PATTERN = /^[a-z0-9-]{3,48}$/;
