// Seed agent documents for the offline mock API (Northwind Outfitters, a made-up outdoor equipment brand).

export const APPROVAL_DEMO = `apiVersion: atliq.agentbuilder/v1
kind: Agent
metadata:
  id: approval-demo
  name: Refund with approval
  description: Looks up an order and refunds it. Refunds above 5000 need a finance lead; above 50000 they need two approvers.
spec:
  model: default
  instructions: |
    You are a careful support assistant for Northwind Outfitters. Use only the information you are given.
  input_schema:
    type: object
    required: [order_id, message]
    properties:
      order_id: {type: string}
      message: {type: string}
  tools: [lookup_order, issue_refund]
  limits: {max_steps: 25, timeout_s: 300}
  budget:
    max_cost: 0.25
    max_total_tokens: 50000
    on_exceed: raise
    windows:
      - {scope: "claim:tenant", window: day, max_cost: 25.0, max_total_tokens: 2000000}
  guardrails:
    input: [{name: prompt_injection}, {name: pii, config: {action: redact}}]
    output: [{name: pii, config: {action: redact}}]
    tool_input: [{name: tool_allowlist, config: {tools: [lookup_order, issue_refund]}}]
    tool_output: [{name: prompt_injection}]
  approvals:
    policy:
      rules:
        - when: "{{ tool == 'issue_refund' and args.amount > 50000 }}"
          require: {roles: [finance_lead, cfo], count: 2, separation_of_duties: true, expires_in_s: 86400}
      default: allow
  workflow:
    start: lookup
    steps:
      # Fetch the order first: the amount drives the approval policy below.
      - {id: lookup, type: tool, tool: lookup_order, args: {order_id: "{{ input.order_id }}"}, next: classify}
      - id: classify
        type: llm
        prompt: "Does this message ask for a refund? Message: {{ input.message }}"
        output:
          format: json
          schema:
            type: object
            required: [wants_refund]
            properties:
              wants_refund: {type: boolean}
        next: route
      - id: route
        type: branch
        cases:
          - {when: "{{ not steps.classify.output.wants_refund }}", next: done_no}
        default: approve
      - id: approve
        type: approval
        title: Approve refund
        summary: "Refund {{ steps.lookup.output.total }} on order {{ input.order_id }}"
        payload: {amount: "{{ steps.lookup.output.total }}"}
        editable: [amount]
        policy:
          rules:
            - when: "{{ payload.amount > 50000 }}"
              require: {roles: [finance_lead, cfo], count: 2, separation_of_duties: true, expires_in_s: 86400}
            - when: "{{ payload.amount > 5000 }}"
              require: {roles: [finance_lead], count: 1, separation_of_duties: true, expires_in_s: 86400}
          default: allow
        on_reject: done_rejected
        next: refund
      - id: refund
        type: tool
        tool: issue_refund
        args: {order_id: "{{ input.order_id }}", amount: "{{ steps.approve.output.payload.amount }}"}
        next: done_ok
      - {id: done_ok, type: end, output: {status: refunded, refund: "{{ steps.refund.output }}"}}
      - {id: done_rejected, type: end, output: {status: rejected}}
      - {id: done_no, type: end, output: {status: no_refund_requested}}
`;

export const FAQ_BOT = `apiVersion: atliq.agentbuilder/v1
kind: Agent
metadata:
  id: faq-bot
  name: FAQ bot
  description: Answers a question from the help centre and cites the excerpts it used.
spec:
  model: default
  instructions: |
    You answer questions using only the excerpts you are given. Cite them as [n].
    If the excerpts do not answer the question, say that you do not know.
  input_schema:
    type: object
    required: [question]
    properties:
      question: {type: string}
  tools: [search_knowledge]              # a knowledge tool over the help-centre collection
  limits: {max_steps: 10, timeout_s: 120}
  budget:
    max_total_tokens: 20000
    on_exceed: raise
  guardrails:
    input: [{name: prompt_injection}]
    output: [{name: pii, config: {action: redact}}]
    tool_output: [{name: prompt_injection}]      # retrieved text is untrusted
  workflow:
    start: search
    steps:
      - id: search
        type: tool
        tool: search_knowledge
        args: {query: "{{ input.question }}"}
        on_error: continue                       # answer "I do not know" when the knowledge base is unreachable
        next: answer
      - id: answer
        type: llm
        prompt: |
          Question: {{ input.question }}

          Excerpts:
          {{ steps.search.output }}
        next: done
      - {id: done, type: end, output: {text: "{{ steps.answer.output.text }}"}}
`;

export const TRIAGE = `apiVersion: atliq.agentbuilder/v1
kind: Agent
metadata:
  id: triage
  name: Message triage
  description: Classifies an incoming message with a JSON-output model call and routes it to a queue.
spec:
  model: default
  instructions: |
    You triage incoming support messages. Answer with JSON only.
  input_schema:
    type: object
    required: [message]
    properties:
      message: {type: string}
  tools: []
  limits: {max_steps: 10, timeout_s: 60}
  budget:
    max_total_tokens: 10000
    on_exceed: raise
  guardrails:
    input: [{name: prompt_injection}]
  workflow:
    start: classify
    steps:
      - id: classify
        type: llm
        prompt: "Classify this message. Message: {{ input.message }}"
        output:
          format: json
          schema:
            type: object
            required: [category, urgent]
            properties:
              category: {type: string, enum: [billing, technical, other]}
              urgent: {type: boolean}
        next: route
      - id: route
        type: branch
        cases:
          - {when: "{{ steps.classify.output.urgent }}", next: escalate}
          - {when: "{{ steps.classify.output.category == 'billing' }}", next: billing}
        default: general
      - {id: escalate, type: end, output: {queue: urgent, category: "{{ steps.classify.output.category }}"}}
      - {id: billing, type: end, output: {queue: billing, category: "{{ steps.classify.output.category }}"}}
      - {id: general, type: end, output: {queue: general, category: "{{ steps.classify.output.category }}"}}
`;

export const ORDER_STATUS = `apiVersion: atliq.agentbuilder/v1
kind: Agent
metadata:
  id: order-status
  name: Order status helper
  description: Looks up an order and writes a short status update for the customer.
spec:
  model: default
  instructions: |
    You write short, friendly order updates for Northwind Outfitters customers.
  input_schema:
    type: object
    required: [order_id]
    properties:
      order_id: {type: string}
  tools: [lookup_order]
  limits: {max_steps: 10, timeout_s: 90}
  workflow:
    start: lookup
    steps:
      - {id: lookup, type: tool, tool: lookup_order, args: {order_id: "{{ input.order_id }}"}, next: update}
      - id: update
        type: llm
        prompt: "Write a two sentence status update for this order: {{ steps.lookup.output }}"
        next: done
      - {id: done, type: end, output: {message: "{{ steps.update.output.text }}", status: "{{ steps.lookup.output.status }}"}}
`;

export const GEAR_ADVISOR = `apiVersion: atliq.agentbuilder/v1
kind: Agent
metadata:
  id: gear-advisor
  name: Gear advisor
  description: Recommends equipment for a trip, checking stock through the warehouse tool.
spec:
  model: default
  instructions: |
    You recommend outdoor equipment from the Northwind Outfitters catalogue. Only suggest items that are in stock.
  input_schema:
    type: object
    required: [trip]
    properties:
      trip: {type: string}
  tools: [warehouse]
  limits: {max_steps: 15, timeout_s: 180}
  workflow:
    start: plan
    steps:
      - id: plan
        type: agent
        prompt: "Suggest gear for this trip and check stock: {{ input.trip }}"
        tools: [warehouse]
        max_iterations: 6
        next: done
      - {id: done, type: end, output: {advice: "{{ steps.plan.output.text }}"}}
`;
