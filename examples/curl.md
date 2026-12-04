# The API with curl

Every call needs `Authorization: Bearer <key>`. The development key from `.env.example` is `ab-dev-key-0001`; it has the
roles `ops` and `finance_lead`. The service answers on `http://localhost:8702`; the interactive reference is at `/docs`.

```bash
export AB=http://localhost:8702
export KEY=ab-dev-key-0001
auth() { curl -sS -H "Authorization: Bearer $KEY" "$@"; }
```

## Register tools and an agent

```bash
./examples/seed.sh                      # tools, a secret and the three example agents

auth -X POST $AB/v1/agents/validate -H 'Content-Type: application/yaml' --data-binary @examples/agents/approval-demo.yaml
auth -X POST $AB/v1/agents          -H 'Content-Type: application/yaml' --data-binary @examples/agents/approval-demo.yaml
auth $AB/v1/agents
```

## Run it

```bash
# a small order needs no human; wait up to 10 seconds for the answer
auth -X POST $AB/v1/agents/approval-demo/runs -H 'Content-Type: application/json' \
  -d '{"input": {"order_id": "O-1001", "message": "refund please"}, "wait": 10}'

# a larger one pauses for a finance lead; the principal is who the run is made on behalf of
auth -X POST $AB/v1/agents/approval-demo/runs -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: demo-1' \
  -d '{"input": {"order_id": "O-1042", "message": "refund please"}, "principal": {"id": "care-1", "roles": ["care"]}}'
# repeating the request with the same Idempotency-Key returns the same run
```

## Watch and inspect

```bash
RUN=run_...                              # the id from the response
auth -N $AB/v1/runs/$RUN/events          # server-sent events; ends at the final run.status
auth $AB/v1/runs/$RUN/steps              # rendered inputs and outputs with tool calls and model calls
auth "$AB/v1/runs?status=waiting_approval&q=run_01"
```

## Approve

```bash
auth "$AB/v1/approvals?status=pending"
APR=apr_...
auth -X POST $AB/v1/approvals/$APR/decision -H 'Content-Type: application/json' -d '{"decision": "approve", "comment": "ok"}'
# change the amount (only fields listed in `editable`):
auth -X POST $AB/v1/approvals/$APR/decision -H 'Content-Type: application/json' -d '{"decision": "edit", "edits": {"amount": 3000}}'
auth -X POST $AB/v1/approvals/$APR/decision -H 'Content-Type: application/json' -d '{"decision": "reject", "comment": "not eligible"}'
```

The approver is the key you call with. The run's own principal cannot approve when the policy sets separation of
duties (the key `dev` started the run above only if you left the principal out): add keys with roles in `API_KEYS`, for
example `API_KEYS=dev:ab-dev-key-0001:ops|finance_lead,fin:ab-fin-key-0002:finance_lead`.

## Export, projects and the console session

```bash
auth -X POST "$AB/v1/agents/approval-demo/export?include_run_samples=true" -o approval-demo.zip

(cd examples/projects/refund-helper && zip -r ../../../refund-helper.zip atliq.toml requirements.lock pyproject.toml src)
auth -X POST $AB/v1/projects -F archive=@refund-helper.zip
auth $AB/v1/projects/refund-helper/versions/1        # status and build log

curl -sS -c jar -X POST $AB/auth/login -H 'Content-Type: application/json' -d '{"user":"admin","password":"admin"}'
curl -sS -b jar $AB/auth/me
```
