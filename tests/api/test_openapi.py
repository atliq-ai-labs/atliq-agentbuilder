"""The generated OpenAPI document: complete, valid, and the committed copy is current."""

from __future__ import annotations

import json
from pathlib import Path

from fastapi.routing import APIRoute

from atliq_agentbuilder.config import Settings
from atliq_agentbuilder.main import create_app, dump_openapi

REPO = Path(__file__).resolve().parents[2]

SPEC_TABLE = [
    ("GET", "/health"),
    ("GET", "/v1/version"),
    ("POST", "/v1/agents"),
    ("GET", "/v1/agents"),
    ("GET", "/v1/agents/{agent_id}"),
    ("PUT", "/v1/agents/{agent_id}"),
    ("DELETE", "/v1/agents/{agent_id}"),
    ("GET", "/v1/agents/{agent_id}/versions"),
    ("GET", "/v1/agents/{agent_id}/versions/{version}"),
    ("POST", "/v1/agents/{agent_id}/rollback"),
    ("POST", "/v1/agents/validate"),
    ("POST", "/v1/agents/{agent_id}/export"),
    ("POST", "/v1/agents/{agent_id}/runs"),
    ("GET", "/v1/runs"),
    ("GET", "/v1/runs/{run_id}"),
    ("GET", "/v1/runs/{run_id}/steps"),
    ("GET", "/v1/runs/{run_id}/events"),
    ("GET", "/v1/runs/{run_id}/logs"),
    ("POST", "/v1/runs/{run_id}/cancel"),
    ("POST", "/v1/runs/{run_id}/resume"),
    ("GET", "/v1/approvals"),
    ("GET", "/v1/approvals/{approval_id}"),
    ("POST", "/v1/approvals/{approval_id}/decision"),
    ("POST", "/v1/projects"),
    ("GET", "/v1/projects"),
    ("GET", "/v1/projects/{project_id}"),
    ("DELETE", "/v1/projects/{project_id}"),
    ("GET", "/v1/projects/{project_id}/versions"),
    ("GET", "/v1/projects/{project_id}/versions/{version}"),
    ("POST", "/v1/projects/{project_id}/rollback"),
    ("POST", "/v1/tools"),
    ("GET", "/v1/tools"),
    ("GET", "/v1/tools/{name}"),
    ("PUT", "/v1/tools/{name}"),
    ("DELETE", "/v1/tools/{name}"),
    ("POST", "/v1/tools/{name}/test"),
    ("POST", "/v1/tools/{name}/refresh"),
    ("PUT", "/v1/secrets/{name}"),
    ("GET", "/v1/secrets"),
    ("DELETE", "/v1/secrets/{name}"),
    ("POST", "/v1/conversations"),
    ("GET", "/v1/conversations/{conversation_id}"),
    ("GET", "/v1/models"),
    ("GET", "/v1/budgets"),
    ("POST", "/auth/login"),
    ("POST", "/auth/logout"),
    ("GET", "/auth/me"),
]


def document() -> dict:
    return create_app(Settings(), start_workers=False).openapi()


def test_every_endpoint_of_the_api_reference_is_documented() -> None:
    paths = document()["paths"]
    missing = [(m, p) for m, p in SPEC_TABLE if m.lower() not in paths.get(p, {})]
    assert not missing


def test_every_route_of_the_app_is_in_the_document() -> None:
    app = create_app(Settings(), start_workers=False)
    doc = app.openapi()
    for route in app.routes:
        if isinstance(route, APIRoute) and route.include_in_schema:
            for method in route.methods - {"HEAD", "OPTIONS"}:
                assert method.lower() in doc["paths"][route.path], (method, route.path)


def test_only_the_documented_extra_endpoints_exist() -> None:
    documented = {(m, p) for m, p in SPEC_TABLE}
    actual = {(m.upper(), p) for p, ops in document()["paths"].items() for m in ops}
    assert actual == documented


def test_errors_are_documented_with_the_envelope() -> None:
    doc = document()
    assert "ErrorResponse" in doc["components"]["schemas"]
    get_agent = doc["paths"]["/v1/agents/{agent_id}"]["get"]
    assert get_agent["responses"]["404"]["content"]["application/json"]["schema"]["$ref"].endswith("/ErrorResponse")


def test_lists_use_data_and_next_cursor() -> None:
    schemas = document()["components"]["schemas"]
    page = next(v for k, v in schemas.items() if k.startswith("Page_RunRecord"))
    assert set(page["properties"]) == {"data", "next_cursor"}


def test_the_event_stream_is_documented() -> None:
    events = document()["paths"]["/v1/runs/{run_id}/events"]["get"]["responses"]["200"]["content"]
    assert "text/event-stream" in events


def test_both_credentials_are_documented() -> None:
    schemes = document()["components"]["securitySchemes"]
    assert {"ApiKey", "ConsoleSession"} <= set(schemes)


def test_the_committed_document_is_current() -> None:
    committed = (REPO / "openapi" / "openapi.json").read_text(encoding="utf-8")
    assert json.loads(committed) == json.loads(dump_openapi(Settings())), "run `make openapi`"
