# Known limitations

These are part of the product as released. They are listed in the console's About page and in the API reference.

1. **No SOAP tool type.** Spec agents call REST, MCP and knowledge tools only. A SOAP service needs an MCP server, or a
   custom toolkit connector in a code project, in front of it.
2. **API-triggered only.** Runs start from the API or a conversation. There are no schedule, inbound webhook, queue or event
   triggers.
3. **Saving publishes.** A saved version is live immediately. Only schema and reference validation precede it; there is no
   evaluation gate, staging, canary or review of changes in the console. SDK evaluations can be run in CI, not in the
   console. Rollback is manual.
4. **Approver identities come from API keys and one console account.** There is no SSO, user directory or group
   management; roles are configured per key.
5. **Code projects run as restricted subprocesses.** Process limits and a scrubbed environment are not a hardened sandbox.
   The egress allowlist is advisory unless an egress proxy is configured.
6. **No evaluation runs or datasets in the console.**
7. **Single node.** Workers and runners run on the API host; there is no clustering.
8. **Secrets** are encrypted at rest with one key from the environment; no external secret manager.
9. **No egress controls** for the REST and MCP calls of spec agents.

## Behaviour worth knowing

- A secret name is written like a variable (letters, digits, `_`, not starting with a digit) so that templates can
  reference it.
- Memory and CPU limits of code projects depend on `setrlimit` and are not applied on Windows hosts; the wall-clock limit is
  always enforced.
- Code project runners do not export spans: the SDK runner configures no tracer, so only `ATLIQ_OTEL_EXPORTER_OTLP_ENDPOINT`
  is passed to a project, and a project that wants telemetry sets up its own tracer provider. Spec agents are traced by the
  service as usual.
- A tool call interrupted by a restart runs again with the same idempotency key. Write tools must honour the key.
- A run waiting for approval ends its event stream; reconnect after the decision.
- `STORE_CONTENT=false` stops model request and response bodies and rendered prompts from being stored; the run state needed
  to resume still contains the conversation.
- The `forward_principal` option applies to REST and MCP tools, not to knowledge tools.
- Spec agents cannot use `mcp://` shorthands in `spec.tools`: register the server as a tool first.
- Deleting an agent or a project is a soft delete; its runs stay.
