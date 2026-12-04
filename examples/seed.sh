#!/usr/bin/env bash
# Registers the example tools and agents on a running AgentBuilder and prints a sample run command.
#
#   make up-examples && cp -n .env.example .env
#   ./examples/seed.sh
#
# Settings (environment):
#   AB_URL     the AgentBuilder API                       default http://localhost:8702
#   AB_KEY     an API key                                 default ab-dev-key-0001 (see .env.example)
#   TOOLS_URL  the tools server as the service sees it    default http://example-tools:8810
#   RAG_URL    an Atliq Enterprise RAG for faq-bot        default http://host.docker.internal:8701
#   RAG_KEY    its API key                                default change-me
set -euo pipefail

AB_URL="${AB_URL:-http://localhost:8702}"
AB_KEY="${AB_KEY:-ab-dev-key-0001}"
TOOLS_URL="${TOOLS_URL:-http://example-tools:8810}"
RAG_URL="${RAG_URL:-http://host.docker.internal:8701}"
RAG_KEY="${RAG_KEY:-change-me}"
here="$(cd "$(dirname "$0")" && pwd)"

call() { curl -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer ${AB_KEY}" "$@"; }

# create-or-replace: POST, and PUT when the thing exists already
upsert() {  # upsert <kind: tools|agents> <name> <content-type> <body-file>
  local kind="$1" name="$2" ctype="$3" body="$4" code
  code="$(call -X POST "${AB_URL}/v1/${kind}" -H "Content-Type: ${ctype}" --data-binary "@${body}")"
  if [ "${code}" = "409" ]; then
    code="$(call -X PUT "${AB_URL}/v1/${kind}/${name}" -H "Content-Type: ${ctype}" --data-binary "@${body}")"
  fi
  case "${code}" in
    200|201) echo "ok       ${kind}/${name}" ;;
    *)       echo "FAILED (${code}) ${kind}/${name}" >&2 ;;
  esac
}

tmp="$(mktemp -d)"
trap 'rm -rf "${tmp}"' EXIT

tool() {  # tool <name> <json>
  printf '%s' "$2" > "${tmp}/$1.json"
  upsert tools "$1" application/json "${tmp}/$1.json"
}

no_args='{"type":"object","properties":{},"additionalProperties":false}'

tool get_time "{\"name\":\"get_time\",\"type\":\"rest\",\"description\":\"The current time in UTC.\",
  \"config\":{\"method\":\"GET\",\"url\":\"${TOOLS_URL}/tools/get_time\"},\"input_schema\":${no_args}}"

tool add "{\"name\":\"add\",\"type\":\"rest\",\"description\":\"Add two numbers.\",
  \"config\":{\"method\":\"POST\",\"url\":\"${TOOLS_URL}/tools/add\",\"side_effects\":\"read\"},
  \"input_schema\":{\"type\":\"object\",\"properties\":{\"a\":{\"type\":\"number\"},\"b\":{\"type\":\"number\"}},\"required\":[\"a\",\"b\"],\"additionalProperties\":false}}"

tool lookup_order "{\"name\":\"lookup_order\",\"type\":\"rest\",\"description\":\"Look up an order: its total and status.\",
  \"config\":{\"method\":\"GET\",\"url\":\"${TOOLS_URL}/tools/lookup_order\"},
  \"input_schema\":{\"type\":\"object\",\"properties\":{\"order_id\":{\"type\":\"string\"}},\"required\":[\"order_id\"],\"additionalProperties\":false}}"

tool issue_refund "{\"name\":\"issue_refund\",\"type\":\"rest\",\"description\":\"Refund an amount on an order.\",
  \"config\":{\"method\":\"POST\",\"url\":\"${TOOLS_URL}/tools/issue_refund\",\"side_effects\":\"write\",\"idempotent\":true,
             \"retry\":{\"max_attempts\":3,\"backoff_s\":0.5,\"retry_on\":[\"Http5xx\",\"Timeout\"]}},
  \"input_schema\":{\"type\":\"object\",\"properties\":{\"order_id\":{\"type\":\"string\"},\"amount\":{\"type\":\"number\"}},\"required\":[\"order_id\",\"amount\"],\"additionalProperties\":false}}"

# the same four tools as one MCP server: ext.get_time, ext.add, ext.lookup_order, ext.issue_refund
tool ext "{\"name\":\"ext\",\"type\":\"mcp\",\"description\":\"The example tools over MCP.\",\"config\":{\"url\":\"${TOOLS_URL}/mcp\"}}"

# a knowledge tool for faq-bot (the API key is a secret: write-only, never exported)
printf '{"value":"%s"}' "${RAG_KEY}" > "${tmp}/rag.json"
code="$(call -X PUT "${AB_URL}/v1/secrets/rag_key" -H 'Content-Type: application/json' --data-binary "@${tmp}/rag.json")"
echo "secret   rag_key (${code})"
tool search_knowledge "{\"name\":\"search_knowledge\",\"type\":\"knowledge\",\"description\":\"Search the handbook.\",
  \"config\":{\"base_url\":\"${RAG_URL}\",\"api_key_secret\":\"rag_key\",\"collection\":\"handbook\",\"top_k\":5}}"

for agent in faq-bot approval-demo triage; do
  upsert agents "${agent}" application/yaml "${here}/agents/${agent}.yaml"
done

cat <<EOF

Try it (the order O-1042 totals 8400, so the refund waits for a finance lead):

  curl -s -X POST ${AB_URL}/v1/agents/approval-demo/runs \\
    -H "Authorization: Bearer ${AB_KEY}" -H 'Content-Type: application/json' \\
    -d '{"input": {"order_id": "O-1042", "message": "I want a refund"}, "wait": 10}'

Then open ${AB_URL}/ (user admin, password admin) and approve it, or see examples/curl.md.
EOF
