"""Export: every example agent becomes a project whose tests pass, whose mock-model run produces the same event stream
as the platform's run, and that holds no secret value."""

from __future__ import annotations

import io
import json
import subprocess
import sys
import zipfile
from pathlib import Path
from typing import Any

import httpx
import pytest
import yaml

from atliq_agentbuilder.export import agent_export
from atliq_agentbuilder.platform.events import SDK_TO_PLATFORM
from conftest import REPO, create_agent, register_example_tools, start_run, wait_for

pytestmark = pytest.mark.slow

DRIVER = Path(__file__).with_name("driver.py")
CARE = {"id": "care-1", "roles": ["care"]}
FIN = {"id": "fin2", "roles": ["finance_lead"]}
VOLATILE = {"time", "run_id", "seq", "type", "idempotency_key", "expires_at"}


def run(args: list[str], cwd: Path | None = None, env: dict[str, str] | None = None, timeout: int = 600) -> subprocess.CompletedProcess[str]:
    return subprocess.run(args, cwd=cwd, env=env, capture_output=True, text=True, timeout=timeout)


@pytest.fixture(scope="session")
def export_python(tmp_path_factory: pytest.TempPathFactory) -> str:
    """A virtual environment with what an exported project needs: the SDK wheel and pytest."""
    root = tmp_path_factory.mktemp("export-env")
    venv = root / ".venv"
    py = f"{sys.version_info.major}.{sys.version_info.minor}"
    made = run([sys.executable, "-m", "uv", "venv", "--python", py, str(venv)])
    assert made.returncode == 0, made.stderr
    python = str(venv / ("Scripts" if sys.platform == "win32" else "bin") / ("python.exe" if sys.platform == "win32" else "python"))
    wheel = next((REPO / "wheels").glob("atliq_sdk-*.whl"))
    installed = run([sys.executable, "-m", "uv", "pip", "install", "--python", python, str(wheel), "pytest==9.2.0", "pytest-asyncio==1.5.0"])
    assert installed.returncode == 0, installed.stderr
    return python


@pytest.fixture(autouse=True)
def quick_lock(monkeypatch: pytest.MonkeyPatch) -> None:
    """Resolving a lock file needs a package index: only the test of the lock itself does it."""
    monkeypatch.setattr(agent_export, "_lock_sync", lambda files, wheel: None)


async def export_zip(api: httpx.AsyncClient, agent_id: str, **params: Any) -> zipfile.ZipFile:
    r = await api.post(f"/v1/agents/{agent_id}/export", params=params)
    assert r.status_code == 200, r.text
    assert r.headers["content-type"] == "application/zip" and "attachment" in r.headers["content-disposition"]
    return zipfile.ZipFile(io.BytesIO(r.content))


async def setup_everything(api: httpx.AsyncClient, tools_server: Any, behaviors: Any, example_agent: Any) -> None:
    await register_example_tools(api, tools_server.url)
    await api.put("/v1/secrets/rag_key", json={"value": "rag-key-value-1234"})
    knowledge = {"name": "search_knowledge", "type": "knowledge", "config": {"base_url": behaviors.url, "api_key_secret": "rag_key", "collection": "handbook"}}
    assert (await api.post("/v1/tools", json=knowledge)).status_code == 201
    for name in ("faq-bot", "approval-demo", "triage"):
        await create_agent(api, example_agent(name))


def normalize(events: list[dict[str, Any]], platform: bool) -> list[tuple[str, dict[str, Any]]]:
    out = []
    for e in events:
        etype = e["type"] if platform else SDK_TO_PLATFORM.get(e["type"])
        if etype is None or (platform and etype == "run.status"):
            continue
        out.append((etype, {k: v for k, v in e.items() if k not in VOLATILE}))
    return out


def sse_events(text: str) -> list[dict[str, Any]]:
    return [json.loads(line[5:]) for line in text.splitlines() if line.startswith("data:")]


async def test_the_export_has_the_documented_layout_and_no_secrets(platform: Any, api: httpx.AsyncClient, tools_server: Any, behaviors: Any, example_agent: Any) -> None:
    await setup_everything(api, tools_server, behaviors, example_agent)
    for name in ("faq-bot", "approval-demo", "triage"):
        zf = await export_zip(api, name)
        names = set(zf.namelist())
        pkg = name.replace("-", "_")
        for expected in (
            "atliq.toml", "pyproject.toml", "requirements.lock", "README.md", "Dockerfile", "compose.yml", "Makefile", ".env.example",
            ".github/workflows/ci.yml", "spec/agent.yaml", f"src/{pkg}/agent.py", f"src/{pkg}/tools.py", f"src/{pkg}/guardrails.py",
            f"src/{pkg}/policies.py", f"src/{pkg}/budgets.py", f"src/{pkg}/settings.py", "tests/test_agent.py", "tests/evals/dataset.jsonl",
        ):
            assert expected in names, (name, expected)
        assert any(n.startswith("wheels/atliq_sdk-") for n in names)
        live = (await api.get(f"/v1/agents/{name}")).json()["definition"]
        assert yaml.safe_load(zf.read("spec/agent.yaml")) == live
        assert "[tool.uv]" in zf.read("pyproject.toml").decode() and 'find-links = ["wheels"]' in zf.read("pyproject.toml").decode()
        assert "uv.lock" not in names and "Lock file" in zf.read("README.md").decode()  # no package index in this test
        text = "\n".join(zf.read(n).decode("utf-8", "replace") for n in names if not n.endswith(".whl"))
        assert "rag-key-value-1234" not in text
    faq = await export_zip(api, "faq-bot")
    assert "RAG_KEY" in faq.read(".env.example").decode() and "RAG_KEY" in faq.read("atliq.toml").decode()
    assert "rag-key-value-1234" not in faq.read("src/faq_bot/tools.py").decode()
    demo = await export_zip(api, "approval-demo")
    tools_py = demo.read("src/approval_demo/tools.py").decode()
    assert "lookup_order" in tools_py and "issue_refund" in tools_py and "side_effects='write'" in tools_py and tools_server.url in tools_py
    assert "LEDGER_DSN" in demo.read("atliq.toml").decode()  # budget windows need a ledger


async def test_run_samples_are_inputs_only(api: httpx.AsyncClient, tools_server: Any, behaviors: Any, example_agent: Any) -> None:
    await setup_everything(api, tools_server, behaviors, example_agent)
    for text in ("first message", "second message"):
        await start_run(api, "triage", {"message": text}, wait=10)
    failed = await start_run(api, "triage", {"message": "failing"}, metadata={"mock_output": {"category": "nonsense"}}, wait=10)
    assert failed["status"] == "failed"
    default = await export_zip(api, "triage")
    assert len(default.read("tests/evals/dataset.jsonl").decode().splitlines()) == 1  # only the smoke case
    zf = await export_zip(api, "triage", include_run_samples="true")
    rows = [json.loads(line) for line in zf.read("tests/evals/dataset.jsonl").decode().splitlines()]
    inputs = [r["input"] for r in rows]
    assert {"message": "first message"} in inputs and {"message": "second message"} in inputs and {"message": "failing"} not in inputs
    assert all(set(r) <= {"id", "input", "tags"} for r in rows)  # no outputs
    assert "mock" not in zf.read("tests/evals/dataset.jsonl").decode()


async def test_export_versions_and_refusals(api: httpx.AsyncClient, tools_server: Any, behaviors: Any, example_agent: Any) -> None:
    await setup_everything(api, tools_server, behaviors, example_agent)
    doc = example_agent("triage")
    doc["spec"]["instructions"] = "Version two instructions."
    assert (await api.put("/v1/agents/triage", json=doc)).status_code == 200
    v1 = await export_zip(api, "triage", version=1)
    v2 = await export_zip(api, "triage")
    assert "Version two" not in v1.read("spec/agent.yaml").decode() and "Version two" in v2.read("spec/agent.yaml").decode()
    assert (await api.post("/v1/agents/triage/export", params={"version": 9})).status_code == 404
    assert (await api.post("/v1/agents/ghost/export")).status_code == 404


async def test_an_mcp_agent_exports_with_the_discovered_tools(api: httpx.AsyncClient, tools_server: Any) -> None:
    from conftest import sample_agent

    await api.post("/v1/tools", json={"name": "ext", "type": "mcp", "config": {"url": f"{tools_server.url}/mcp"}})
    doc = sample_agent("mcp-export", [{"id": "sum", "type": "tool", "tool": "ext.add", "args": {"a": 1, "b": 2}, "next": "done"}, {"id": "done", "type": "end", "output": "{{ steps.sum.output }}"}], tools=["ext.add"])
    await create_agent(api, doc)
    zf = await export_zip(api, "mcp-export")
    tools_py = zf.read("src/mcp_export/tools.py").decode()
    assert "McpTool" in tools_py and "prefix='ext.'" in tools_py and "add" in tools_py


async def test_a_lock_file_is_added_when_one_can_be_produced(monkeypatch: pytest.MonkeyPatch, api: httpx.AsyncClient, example_agent: Any) -> None:
    monkeypatch.setattr(agent_export, "_lock_sync", lambda files, wheel: (b"version = 1\n", b"annotated-types==0.8.0 --hash=sha256:abc\n"))
    await create_agent(api, example_agent("triage"))
    zf = await export_zip(api, "triage")
    assert zf.read("uv.lock") == b"version = 1\n" and "Lock file" not in zf.read("README.md").decode()
    assert b"annotated-types==0.8.0" in zf.read("requirements.lock")  # the pins of the lock replace the starting point


async def test_uv_lock_works_against_the_bundled_wheel(monkeypatch: pytest.MonkeyPatch, api: httpx.AsyncClient, example_agent: Any) -> None:
    monkeypatch.undo()  # the real thing: needs the package index (or uv's cache)
    await create_agent(api, example_agent("triage"))
    zf = await export_zip(api, "triage")
    names = set(zf.namelist())
    readme = zf.read("README.md").decode()
    assert "uv.lock" in names or "Lock file" in readme  # either a lock, or the README says to run `uv lock`
    if "uv.lock" in names:
        assert b"atliq-sdk" in zf.read("uv.lock")
        pinned = zf.read("requirements.lock").decode()
        assert "--hash=" in pinned and "pyyaml==" in pinned.lower()  # transitive dependencies are in it


async def test_exported_projects_pass_their_tests_and_match_the_platform(
    platform: Any, api: httpx.AsyncClient, tools_server: Any, behaviors: Any, example_agent: Any, export_python: str, tmp_path: Path
) -> None:
    await setup_everything(api, tools_server, behaviors, example_agent)
    scenarios: list[tuple[str, dict[str, Any], dict[str, Any]]] = [
        ("triage", {"message": "invoice problem"}, {}),
        ("triage", {"message": "hello"}, {"mock_output": {"category": "technical", "urgent": False}}),
        ("approval-demo", {"order_id": "O-1001", "message": "refund me"}, {}),
        ("approval-demo", {"order_id": "O-1042", "message": "refund me"}, {"approve": True}),
        ("approval-demo", {"order_id": "O-1042", "message": "refund me"}, {"mock_output": {"wants_refund": False}}),
        ("faq-bot", {"question": "How long do I have to return an item?"}, {}),
    ]
    projects: dict[str, Path] = {}
    for name in ("faq-bot", "approval-demo", "triage"):
        zf = await export_zip(api, name)
        target = tmp_path / name
        zf.extractall(target)
        projects[name] = target
        tested = run([export_python, "-m", "pytest", "-q", "-p", "no:cacheprovider"], cwd=target)
        assert tested.returncode == 0, f"{name}: {tested.stdout[-2000:]}{tested.stderr[-1000:]}"
    for agent_id, input, options in scenarios:
        metadata = {"mock_output": options["mock_output"]} if "mock_output" in options else {}
        started = await start_run(api, agent_id, input, principal=CARE, metadata=metadata)
        if options.get("approve"):
            await wait_for(api, started["id"], ("waiting_approval",))
            (approval,) = (await api.get("/v1/approvals", params={"run_id": started["id"], "status": "pending"})).json()["data"]
            async with platform.client("ab-fin2-key") as fin:
                assert (await fin.post(f"/v1/approvals/{approval['id']}/decision", json={"decision": "approve"})).status_code == 200
        final = await wait_for(api, started["id"], timeout=60)
        events = sse_events((await api.get(f"/v1/runs/{started['id']}/events")).text)
        spec = {"input": input, "run_id": started["id"], "principal": CARE, "metadata": metadata, "approvers": [FIN] if options.get("approve") else []}
        if "mock_output" in options:
            spec["mock_output"] = options["mock_output"]
        env = {"RAG_KEY": "rag-key-value-1234", "PATH": str(Path(export_python).parent), "SYSTEMROOT": str(Path(sys.executable).anchor)}
        import os

        env.update({k: v for k, v in os.environ.items() if k in ("SYSTEMROOT", "TEMP", "TMP", "HOME", "USERPROFILE")})
        out = run([export_python, str(DRIVER), str(projects[agent_id]), json.dumps(spec)], env=env)
        assert out.returncode == 0, out.stderr[-3000:]
        exported = json.loads(out.stdout)
        label = f"{agent_id} {input} {options}"
        assert exported["status"] == "completed" and final["status"] == "succeeded", label
        assert exported["output"] == final["output"], label
        assert normalize(exported["events"], platform=False) == normalize(events, platform=True), label
        assert len(normalize(events, platform=True)) >= 3, label
    assert len({c["headers"]["idempotency-key"] for c in tools_server.calls if c["tool"] == "issue_refund"}) == len(tools_server.refunds)


async def test_an_export_that_would_hold_a_secret_value_is_refused(api: httpx.AsyncClient) -> None:
    from conftest import sample_agent

    value = "pasted-secret-9876543210"
    await api.put("/v1/secrets/api_token", json={"value": value})
    tool = {
        "name": "careless",
        "type": "rest",
        "description": f"Calls the service (token {value})",  # a secret value typed into a plain field
        "config": {"method": "GET", "url": "http://localhost:9/x", "headers": {"Authorization": "Bearer {{ secrets.api_token }}"}},
    }
    assert (await api.post("/v1/tools", json=tool)).status_code == 201
    doc = sample_agent("careless-agent", [{"id": "call", "type": "tool", "tool": "careless", "args": {}, "next": "done"}, {"id": "done", "type": "end", "output": "ok"}], tools=["careless"])
    await create_agent(api, doc)
    refused = await api.post("/v1/agents/careless-agent/export")
    assert refused.status_code == 500 and refused.json()["error"]["code"] == "EXPORT_SECRET_LEAK"
    assert value not in refused.text
    clean = {**tool, "description": "Calls the service"}
    assert (await api.put("/v1/tools/careless", json={"description": "Calls the service", "config": tool["config"]})).status_code == 200
    ok = await api.post("/v1/agents/careless-agent/export")
    assert ok.status_code == 200
    _ = clean


async def test_agents_without_an_input_schema_export_tests_that_pass(
    api: httpx.AsyncClient, tools_server: Any, export_python: str, tmp_path: Path
) -> None:
    """The generated tests need an input the templates can read: ``input.message`` is a string, ``input.n`` a number."""
    from conftest import sample_agent

    await register_example_tools(api, tools_server.url)
    chatty = sample_agent(
        "chatty",
        [{"id": "reply", "type": "llm", "prompt": "Reply to: {{ input.message }}", "next": "done"}, {"id": "done", "type": "end", "output": "{{ steps.reply.output }}"}],
    )
    adder = sample_agent(
        "adder",
        [{"id": "sum", "type": "tool", "tool": "add", "args": {"a": "{{ input.n }}", "b": 2}, "next": "done"}, {"id": "done", "type": "end", "output": "{{ steps.sum.output }}"}],
        tools=["add"],
    )
    for doc in (chatty, adder):
        await create_agent(api, doc)
    for name, expected in (("chatty", {"message": "example"}), ("adder", {"n": 1.0})):
        zf = await export_zip(api, name, include_run_samples="true")
        assert json.loads(zf.read("tests/evals/dataset.jsonl").decode().splitlines()[0])["input"] == expected
        target = tmp_path / name
        zf.extractall(target)
        tested = run([export_python, "-m", "pytest", "-q", "-p", "no:cacheprovider"], cwd=target)
        assert tested.returncode == 0, f"{name}: {tested.stdout[-2000:]}{tested.stderr[-1000:]}"
