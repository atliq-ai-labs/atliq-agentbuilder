"""Code projects: upload checks, builds, runs, pauses, resumes, limits, environment and connectors."""

from __future__ import annotations

import asyncio
import hashlib
import io
import os
import sys
import time
import zipfile
from pathlib import Path
from typing import Any

import httpx
import pytest
from atliq.agents.projects import package_project
from fastapi import FastAPI, Request

from conftest import REPO, ServerThread, create_agent, register_example_tools, start_run, wait_for

EXAMPLE = REPO / "examples" / "projects" / "refund-helper"
LOCK = (EXAMPLE / "requirements.lock").read_text(encoding="utf-8")
CARE = {"id": "care-1", "roles": ["care"]}

pytestmark = pytest.mark.slow

MANIFEST = """[project]
kind = "agent"
name = "{name}"
entrypoint = "{pkg}.agent:agent"
description = "A test project."

[sdk]
version = "1.0"

[runtime]
python = ">=3.10"
memory_mb = 256
timeout_s = {timeout}
egress = []
env = {env}
"""

PROBE = '''"""A project that misbehaves when asked to."""

import asyncio
import os
from pathlib import Path

from atliq.agents import tool
from atliq.agents.workflow import Workflow


@tool(side_effects="none")
async def quick(n: int) -> dict:
    """A quick step."""
    return {"n": n}


@tool(side_effects="none")
async def risky(mode: str) -> dict:
    """Misbehave as asked."""
    marker = Path("crashed.marker")
    if mode == "sleep":
        await asyncio.sleep(120)
    if mode == "crash_once" and not marker.exists():
        marker.write_text("x")
        os._exit(3)
    if mode == "alloc":
        blob = bytearray(3 * 1024 * 1024 * 1024)
        return {"mode": str(len(blob))}
    if mode == "boom":
        raise RuntimeError("boom")
    if mode == "env":
        return {"mode": "env", "env": sorted(os.environ), "probe": os.environ.get("PROBE_SECRET"), "run": os.environ.get("ATLIQ_RUN_ID"),
                "agent": os.environ.get("ATLIQ_AGENT"), "model": os.environ.get("ATLIQ_MODEL_BASE_URL"), "proxy": os.environ.get("HTTP_PROXY"),
                "allow": os.environ.get("ATLIQ_EGRESS_ALLOW")}
    return {"mode": mode}


def build() -> Workflow:
    wf = Workflow("probe", tools=[quick, risky], input_schema={"type": "object"})
    wf.tool("first", quick, args={"n": 1}, next="second")
    wf.tool("second", risky, args={"mode": "{{ input.mode }}"}, next="done")
    wf.end("done", output={"mode": "{{ steps.second.output.mode }}", "details": "{{ steps.second.output }}"})
    return wf


agent = build()
'''


def zip_files(files: dict[str, str | bytes]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for name, content in files.items():
            zf.writestr(name, content)
    return buf.getvalue()


def project_zip(name: str = "probe-agent", pkg: str = "probe_agent", code: str = PROBE, timeout: int = 120, env: str = "[]", lock: str = LOCK) -> bytes:
    return zip_files(
        {
            "atliq.toml": MANIFEST.format(name=name, pkg=pkg, timeout=timeout, env=env),
            "requirements.lock": lock,
            f"src/{pkg}/__init__.py": "",
            f"src/{pkg}/agent.py": code,
        }
    )


async def upload(api: httpx.AsyncClient, data: bytes, name: str | None = None) -> httpx.Response:
    return await api.post("/v1/projects", files={"archive": ("project.zip", data, "application/zip")}, data={"name": name} if name else None)


async def build(api: httpx.AsyncClient, data: bytes, name: str | None = None, expect: str = "ready") -> dict[str, Any]:
    r = await upload(api, data, name)
    assert r.status_code == 202, r.text
    body = r.json()
    end = time.monotonic() + 240
    while True:
        version = (await api.get(f"/v1/projects/{body['id']}/versions/{body['version']}")).json()
        if version["status"] in ("ready", "failed"):
            break
        assert time.monotonic() < end, version
        await asyncio.sleep(0.3)
    assert version["status"] == expect, version.get("build_log")
    return version  # type: ignore[no-any-return]


# ------------------------------------------------------------------------------------------ upload checks


async def test_uploads_that_are_not_projects_are_refused(make_platform: Any) -> None:
    p = await make_platform(project_max_upload_mb=1)
    async with p.client() as api:
        not_zip = await upload(api, b"this is not a zip")
        assert not_zip.status_code == 422 and not_zip.json()["error"]["code"] == "INVALID_ARCHIVE"
        slip = await upload(api, zip_files({"../evil.py": "x", "atliq.toml": "x"}))
        assert slip.status_code == 422 and slip.json()["error"]["code"] == "UNSAFE_ARCHIVE"
        no_lock = await upload(api, zip_files({"atliq.toml": MANIFEST.format(name="x-agent", pkg="x", timeout=60, env="[]")}))
        assert no_lock.status_code == 422 and any(d["path"] == "requirements.lock" for d in no_lock.json()["error"]["details"])
        no_manifest = await upload(api, zip_files({"requirements.lock": LOCK}))
        assert no_manifest.status_code == 422 and no_manifest.json()["error"]["code"] == "INVALID_PROJECT"
        bad_manifest = await upload(api, zip_files({"atliq.toml": "[project]\nkind='agent'\nname='X'\nentrypoint='nope'\n", "requirements.lock": LOCK}))
        assert bad_manifest.status_code == 422 and bad_manifest.json()["error"]["code"] == "INVALID_MANIFEST"
        big = await upload(api, zip_files({"atliq.toml": "x", "requirements.lock": "x", "blob.bin": os.urandom(2 * 1024 * 1024)}))
        assert big.status_code == 413 and big.json()["error"]["code"] == "ARCHIVE_TOO_LARGE"
        link = io.BytesIO()
        with zipfile.ZipFile(link, "w") as zf:
            info = zipfile.ZipInfo("src/link")
            info.external_attr = (0o120777) << 16
            zf.writestr(info, "/etc/passwd")
            zf.writestr("atliq.toml", "x")
        assert (await upload(api, link.getvalue())).json()["error"]["code"] == "UNSAFE_ARCHIVE"
        assert (await api.get("/v1/projects")).json()["data"] == []


async def test_a_project_cannot_take_the_name_of_a_spec_agent(api: httpx.AsyncClient, example_agent: Any) -> None:
    await create_agent(api, example_agent("triage"))
    r = await upload(api, project_zip(name="triage", pkg="probe_agent"))
    assert r.status_code == 409 and r.json()["error"]["code"] == "AGENT_EXISTS"


# ------------------------------------------------------------------------------------------ builds


async def test_a_project_that_fails_to_import_ends_failed_with_its_build_log(api: httpx.AsyncClient) -> None:
    code = "import definitely_not_installed_module\nagent = None\n"
    version = await build(api, project_zip(name="bad-import", pkg="bad_import", code=code), expect="failed")
    assert "definitely_not_installed_module" in version["error"] and "definitely_not_installed_module" in version["build_log"]
    assert "dry import of the entrypoint" in version["build_log"] and version["built_at"]
    project = (await api.get("/v1/projects/bad-import")).json()
    assert project["live_version"] is None and project["build_status"] == "failed"
    assert (await api.post("/v1/agents/bad-import/runs", json={"input": {}})).status_code == 404
    listed = (await api.get("/v1/projects")).json()["data"]
    assert listed[0]["name"] == "bad-import" and listed[0]["build_status"] == "failed"


async def test_the_example_project_builds_runs_pauses_and_resumes(api: httpx.AsyncClient, tools_server: Any, example_agent: Any, platform: Any) -> None:
    await register_example_tools(api, tools_server.url)
    await create_agent(api, example_agent("approval-demo"))
    assert (await api.put("/v1/secrets/TOOLS_URL", json={"value": tools_server.url})).status_code == 200  # injected as TOOLS_URL
    data = package_project(EXAMPLE)
    version = await build(api, data)
    assert version["version"] == 1 and "ok: the entrypoint imports" in version["build_log"] and version["error"] is None
    project = (await api.get("/v1/projects/refund-helper")).json()
    assert project["live_version"] == 1 and project["build_status"] == "ready" and project["id"].startswith("prj_")
    assert [v["version"] for v in project["versions"]] == [1] and project["versions"][0]["live"] is True
    agent = (await api.get("/v1/agents/refund-helper")).json()
    assert agent["source"] == "project" and agent["project_id"] == project["id"] and agent["definition"] is None and agent["live_version"] == 1
    assert (await api.put("/v1/agents/refund-helper", json=example_agent("approval-demo"))).json()["error"]["code"] == "NOT_A_SPEC_AGENT"
    assert (await api.post("/v1/agents/refund-helper/export")).status_code == 409

    small = await start_run(api, "refund-helper", {"order_id": "O-1001", "message": "refund"}, principal=CARE, wait=30)
    assert small["status"] == "succeeded" and small["output"]["status"] == "refunded" and small["source"] == "project" and small["project_version"] == 1

    inputs = {"order_id": "O-1042", "message": "refund"}
    spec_run = await start_run(api, "approval-demo", inputs, principal=CARE)
    proj_run = await start_run(api, "refund-helper", inputs, principal=CARE)
    for r in (spec_run, proj_run):
        await wait_for(api, r["id"], ("waiting_approval", "failed"), timeout=60)
    spec_apr = (await api.get("/v1/approvals", params={"run_id": spec_run["id"]})).json()["data"][0]
    proj_apr = (await api.get("/v1/approvals", params={"run_id": proj_run["id"]})).json()["data"][0]
    for key in ("kind", "step_id", "title", "summary", "payload", "editable", "roles", "approvals_required", "separation_of_duties", "status"):
        assert spec_apr[key] == proj_apr[key], key
    assert proj_apr["agent_id"] == "refund-helper"
    async with platform.client("ab-care-key") as care:
        assert (await care.post(f"/v1/approvals/{proj_apr['id']}/decision", json={"decision": "approve"})).status_code == 403
    async with platform.client("ab-fin2-key") as fin:
        for apr in (spec_apr, proj_apr):
            assert (await fin.post(f"/v1/approvals/{apr['id']}/decision", json={"decision": "approve"})).status_code == 200
    done = [await wait_for(api, r["id"], timeout=60) for r in (spec_run, proj_run)]
    assert [d["status"] for d in done] == ["succeeded", "succeeded"] and done[0]["output"]["status"] == done[1]["output"]["status"] == "refunded"

    def shape(run_id: str, steps: list[dict[str, Any]]) -> list[Any]:
        return [(s["step_id"], s["type"], s["status"], [(c["tool_name"], c["args"]) for c in s["tool_calls"]]) for s in steps]

    spec_steps = (await api.get(f"/v1/runs/{spec_run['id']}/steps")).json()["data"]
    proj_steps = (await api.get(f"/v1/runs/{proj_run['id']}/steps")).json()["data"]
    assert shape("", spec_steps) == shape("", proj_steps)

    def event_types(text: str) -> list[str]:
        return [line[7:] for line in text.splitlines() if line.startswith("event: ") and line[7:] != "run.status"]

    spec_events = event_types((await api.get(f"/v1/runs/{spec_run['id']}/events")).text)
    proj_events = event_types((await api.get(f"/v1/runs/{proj_run['id']}/events")).text)
    assert spec_events == proj_events  # including the guardrail checks around every tool call
    assert spec_events.count("guardrail.checked") >= 6
    logs = (await api.get(f"/v1/runs/{proj_run['id']}/logs")).json()
    assert any("runner started" in line for line in logs["lines"]) and logs["status"] == "succeeded"
    assert (await api.get(f"/v1/runs/{spec_run['id']}/logs")).json()["lines"] == []
    # a second upload is version 2 and live; rollback makes version 1 live again
    assert (await build(api, data))["version"] == 2
    assert (await api.get("/v1/projects/refund-helper")).json()["live_version"] == 2
    again = await start_run(api, "refund-helper", {"order_id": "O-3003", "message": "refund"}, wait=30)
    assert again["project_version"] == 2 and again["status"] == "succeeded"
    back = await api.post(f"/v1/projects/{project['id']}/rollback", json={"version": 1})
    assert back.json()["live_version"] == 1 and (await api.get("/v1/agents/refund-helper")).json()["live_version"] == 1
    assert (await api.post(f"/v1/projects/{project['id']}/rollback", json={"version": 5})).status_code == 404
    assert (await api.delete(f"/v1/projects/{project['id']}")).status_code == 204
    assert (await api.get(f"/v1/projects/{project['id']}")).status_code == 404
    assert (await api.get("/v1/agents/refund-helper")).status_code == 404


async def test_the_sdk_client_deploys_and_drives_a_project(platform: Any, tools_server: Any) -> None:
    from atliq.agents import Client, Principal

    await platform.ctx.secrets.put("TOOLS_URL", tools_server.url)
    dev = Client("http://test", "ab-dev-key-0001", client=platform.client())
    fin = Client("http://test", "ab-fin2-key", client=platform.client("ab-fin2-key"))
    deployment = await dev.projects.deploy(str(EXAMPLE))
    deployment = await deployment.wait(timeout=240, poll_interval=0.5)
    assert deployment.status == "ready" and (await dev.projects.logs(deployment.id)).status == "ready"
    run = await dev.runs.create("refund-helper", {"order_id": "O-1042", "message": "refund"}, principal=Principal("care-1", ["care"]), wait=30)
    assert run.awaiting_approval
    approval = (await dev.approvals.list(status="pending", run_id=run.id)).items[0]
    assert (await fin.approvals.decide(approval.id, "approve", comment="ok")).status == "approved"
    final = await dev.runs.wait(run.id, timeout=60, poll_interval=0.2)
    assert final.status == "succeeded" and final.output["status"] == "refunded"
    await dev.aclose()
    await fin.aclose()


# ------------------------------------------------------------------------------------------ the runner


async def probe(api: httpx.AsyncClient, mode: str, **extra: Any) -> dict[str, Any]:
    run = await start_run(api, "probe-agent", {"mode": mode}, **extra)
    return await wait_for(api, run["id"], ("succeeded", "failed", "cancelled", "waiting_approval"), timeout=90)


async def test_the_runner_is_killed_at_the_timeout_and_a_crashed_runner_can_be_resumed(make_platform: Any) -> None:
    p = await make_platform(project_timeout_s=4)
    async with p.client() as api:
        await build(api, project_zip())
        started = time.monotonic()
        slow = await probe(api, "sleep")
        assert slow["status"] == "failed" and slow["error"]["code"] == "RUN_TIMEOUT"
        assert 3 <= time.monotonic() - started < 25
        logs = (await api.get(f"/v1/runs/{slow['id']}/logs")).json()["lines"]
        assert any("killed after" in line for line in logs)

        crashed = await probe(api, "crash_once")
        assert crashed["status"] == "failed" and crashed["error"]["code"] == "RUNNER_EXITED" and crashed["error"]["details"]["exit_code"] == 3
        assert crashed["current_step"] == "second"  # the first step had been stored
        after_crash = (await api.get(f"/v1/runs/{crashed['id']}/steps")).json()["data"]
        assert [s["status"] for s in after_crash if s["step_id"] == "second"] == ["failed"]  # not left `running`
        assert not [s for s in after_crash if s["status"] in ("running", "waiting")]
        resumed = await api.post(f"/v1/runs/{crashed['id']}/resume")
        assert resumed.status_code == 200 and resumed.json()["status"] == "queued"
        done = await wait_for(api, crashed["id"], timeout=60)
        assert done["status"] == "succeeded" and done["output"]["mode"] == "crash_once"
        steps = (await api.get(f"/v1/runs/{crashed['id']}/steps")).json()["data"]
        first_calls = [c for s in steps if s["step_id"] == "first" for c in s["tool_calls"]]
        assert len(first_calls) == 1  # the finished step ran once
        assert (await api.post(f"/v1/runs/{done['id']}/resume")).status_code == 409  # only failed runs resume

        boom = await probe(api, "boom")
        assert boom["status"] == "failed" and "boom" in boom["error"]["message"]
        assert (await api.post("/v1/runs/run_nope/resume")).status_code == 404


async def test_a_running_project_run_can_be_cancelled(api: httpx.AsyncClient) -> None:
    await build(api, project_zip())
    run = await start_run(api, "probe-agent", {"mode": "sleep"})
    await wait_for(api, run["id"], ("running",))
    await asyncio.sleep(2.5)  # the runner is inside the sleeping tool
    cancelled = await api.post(f"/v1/runs/{run['id']}/cancel")
    assert cancelled.status_code == 200
    final = await wait_for(api, run["id"], ("cancelled", "failed", "succeeded"), timeout=30)
    assert final["status"] == "cancelled"


@pytest.mark.skipif(sys.platform == "win32", reason="setrlimit does not exist on Windows: the runner only logs that the limit was not applied")
async def test_the_memory_limit_is_enforced(make_platform: Any) -> None:
    p = await make_platform(project_memory_mb=128)
    async with p.client() as api:
        await build(api, project_zip())
        run = await probe(api, "alloc")
        assert run["status"] == "failed" and ("Memory" in run["error"]["message"] or run["error"]["code"] == "RUNNER_EXITED")


async def test_the_runner_reports_that_limits_are_not_applied_on_windows(api: httpx.AsyncClient) -> None:
    if sys.platform != "win32":
        pytest.skip("only meaningful where setrlimit is missing")
    await build(api, project_zip())
    run = await probe(api, "ok")
    logs = (await api.get(f"/v1/runs/{run['id']}/logs")).json()["lines"]
    assert any("limit not applied: memory_mb" in line for line in logs)


async def test_the_runner_environment_is_scrubbed(make_platform: Any, monkeypatch: Any) -> None:
    monkeypatch.setenv("CANARY_SECRET", "must-not-leak")
    monkeypatch.setenv("DATABASE_URL", "postgresql://leak@localhost/leak")
    p = await make_platform(egress_proxy_url="http://127.0.0.1:9", llm_base_url="http://models.invalid/v1", llm_api_key="model-key-123")
    async with p.client() as api:
        assert (await api.put("/v1/secrets/PROBE_SECRET", json={"value": "probe-value-42"})).status_code == 200
        await build(api, project_zip(env='["PROBE_SECRET", "MISSING_ONE"]'))
        run = await probe(api, "env")
        assert run["status"] == "succeeded", run
        details = run["output"]["details"]
        names = set(details["env"])
        assert "CANARY_SECRET" not in names and "DATABASE_URL" not in names and "API_KEYS" not in names and "SECRETS_KEY" not in names
        assert details["probe"] == "probe-value-42" and details["run"] == run["id"] and details["agent"] == "probe-agent"
        assert details["model"] == "http://models.invalid/v1" and "ATLIQ_MODEL_API_KEY" in names
        assert details["proxy"] == "http://127.0.0.1:9" and details["allow"] == ""
        logs = (await api.get(f"/v1/runs/{run['id']}/logs")).json()["lines"]
        assert any("MISSING_ONE" in line for line in logs)
        assert not any("probe-value-42" in line or "model-key-123" in line for line in logs)


async def test_the_egress_allowlist_is_announced_to_a_proxy(make_platform: Any) -> None:
    seen: list[tuple[str, str]] = []
    proxy = FastAPI()

    @proxy.put("/atliq/runs/{run_id}")
    async def allow(run_id: str, request: Request) -> dict[str, str]:
        seen.append((run_id, request.headers.get("x-atliq-egress-allow", "")))
        return {}

    server = ServerThread(proxy).start()
    try:
        p = await make_platform(egress_proxy_url=server.url)
        async with p.client() as api:
            zip_data = zip_files(
                {
                    "atliq.toml": MANIFEST.format(name="egress-agent", pkg="probe_agent", timeout=60, env="[]").replace("egress = []", 'egress = ["tools:8810", "rag:8701"]'),
                    "requirements.lock": LOCK,
                    "src/probe_agent/__init__.py": "",
                    "src/probe_agent/agent.py": PROBE,
                }
            )
            await build(api, zip_data)
            run = await start_run(api, "egress-agent", {"mode": "ok"})
            await wait_for(api, run["id"], timeout=60)
        assert seen == [(run["id"], "rag:8701,tools:8810")]
    finally:
        server.stop()


# ------------------------------------------------------------------------------------------ connectors


def connector_wheel(directory: Path) -> tuple[Path, str]:
    """A tiny wheel for a custom connector package, so the lock file names a package of its own."""
    name = "acme_connector-0.1.0-py3-none-any.whl"
    files = {
        "acme_connector/__init__.py": 'def greet(who: str) -> str:\n    return f"hello {who} from the acme connector"\n',
        "acme_connector-0.1.0.dist-info/METADATA": "Metadata-Version: 2.1\nName: acme-connector\nVersion: 0.1.0\n",
        "acme_connector-0.1.0.dist-info/WHEEL": "Wheel-Version: 1.0\nGenerator: test\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
        "acme_connector-0.1.0.dist-info/RECORD": "",
    }
    path = directory / name
    with zipfile.ZipFile(path, "w") as zf:
        for member, content in files.items():
            zf.writestr(member, content)
    return path, hashlib.sha256(path.read_bytes()).hexdigest()


async def test_a_project_can_use_a_connector_package_from_its_lock_file(make_platform: Any, tmp_path: Path) -> None:
    links = tmp_path / "links"
    links.mkdir()
    for wheel in (REPO / "wheels").glob("*.whl"):
        (links / wheel.name).write_bytes(wheel.read_bytes())
    _, digest = connector_wheel(links)
    lock = LOCK.rstrip("\n") + f"\nacme-connector==0.1.0 \\\n    --hash=sha256:{digest}\n"
    code = '''
from acme_connector import greet
from atliq.agents import tool
from atliq.agents.workflow import Workflow


@tool(side_effects="none")
async def say(who: str) -> str:
    """Greet through the connector package."""
    return greet(who)


wf = Workflow("connected", tools=[say], input_schema={"type": "object"})
wf.tool("hi", say, args={"who": "{{ input.who }}"}, next="done")
wf.end("done", output={"text": "{{ steps.hi.output }}"})
agent = wf
'''
    p = await make_platform(find_links=str(links))
    async with p.client() as api:
        version = await build(api, project_zip(name="connected-agent", pkg="connected", code=code, lock=lock))
        assert "acme-connector==0.1.0" in version["build_log"]
        run = await start_run(api, "connected-agent", {"who": "Asha"}, wait=30)
        assert run["status"] == "succeeded" and run["output"] == {"text": "hello Asha from the acme connector"}


async def test_an_exported_project_whose_requirements_are_a_starting_point_builds_from_its_uv_lock(api: httpx.AsyncClient) -> None:
    """The deploy-back path: the export's resolved ``uv.lock`` supplies the pins, whatever ``requirements.lock`` holds."""
    from conftest import sample_agent

    doc = sample_agent("deploy-back", [{"id": "say", "type": "llm", "prompt": "Reply to: {{ input.message }}", "next": "done"}, {"id": "done", "type": "end", "output": "{{ steps.say.output }}"}])
    await create_agent(api, doc)
    exported = await api.post("/v1/agents/deploy-back/export")
    assert exported.status_code == 200
    files = zipfile.ZipFile(io.BytesIO(exported.content))
    if "uv.lock" not in files.namelist():
        pytest.skip("no lock file could be produced here (no package index)")
    assert "--hash=" in files.read("requirements.lock").decode()  # the export ships a resolved requirements.lock
    stub = {n: files.read(n) for n in files.namelist()}
    stub["requirements.lock"] = b"atliq-sdk==1.0.0\n"  # what older exports held
    for variant, archive in (("deploy-back-code", zip_files(zip_files_dict(files))), ("deploy-back-stub", zip_files(stub))):
        version = await build(api, archive, name=variant)
        assert "ok: the entrypoint imports" in version["build_log"]
    stubbed = (await api.get("/v1/projects/deploy-back-stub/versions/1")).json()
    assert "installing the pins of uv.lock" in stubbed["build_log"]


def zip_files_dict(files: zipfile.ZipFile) -> dict[str, bytes]:
    return {n: files.read(n) for n in files.namelist()}
