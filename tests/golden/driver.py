"""Runs an exported project's workflow with the mock model and prints its event stream as JSON.

usage: python driver.py <project dir> '<json spec>'      (run inside the project's own virtual environment)
"""

from __future__ import annotations

import asyncio
import importlib
import json
import os
import sys
from pathlib import Path


async def main(project: Path, spec: dict) -> dict:
    sys.path.insert(0, str(project / "src"))
    os.chdir(project)
    package = next(p.name for p in (project / "src").iterdir() if p.is_dir() and (p / "agent.py").exists())
    module = importlib.import_module(f"{package}.agent")
    from atliq.agents import ApprovalDecision, Principal
    from atliq.agents.models.mock import MockModel

    workflow = module.build()
    events: list[dict] = []

    async def handler(event: object) -> None:
        events.append(event.model_dump(mode="json"))  # type: ignore[attr-defined]

    principal = spec.get("principal") or {"id": "tester", "roles": []}
    with workflow.override(model=MockModel.default(name="default", mock_output=spec.get("mock_output"))):
        result = await workflow.run(
            spec["input"],
            run_id=spec["run_id"],
            principal=Principal(principal["id"], principal.get("roles", ()), principal.get("claims", {})),
            metadata=spec.get("metadata", {}),
            stream=handler,
        )
        for approver in spec.get("approvers", []):
            if result.status != "awaiting_approval":
                break
            decisions = [
                ApprovalDecision(approval_id=a.approval_id, decision="approve", approver=Principal(approver["id"], approver["roles"]))
                for a in result.approvals
            ]
            result = await workflow.resume(result.state, decisions, stream=handler)
    return {"status": result.status, "output": result.output, "events": events}


if __name__ == "__main__":
    out = asyncio.run(main(Path(sys.argv[1]), json.loads(sys.argv[2])))
    sys.stdout.write(json.dumps(out, default=str))
