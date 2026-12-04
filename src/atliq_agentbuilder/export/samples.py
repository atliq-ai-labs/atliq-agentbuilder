"""A sample run input for exported projects whose spec declares no ``input_schema``.

The SDK exporter derives the input of the generated tests from the spec's ``input_schema``; without one it falls back
to the string ``"example"``, which breaks every template that reads ``input.<field>``. This module reads the fields the
spec's templates use, gives each a value of a fitting type and writes that input into the generated dataset and tests.
"""

from __future__ import annotations

import json
import logging
import re
from collections.abc import Mapping
from typing import Any

from atliq.agents.workflow.expressions import _ENV, walk_templates
from atliq.export._files import ProjectFiles
from atliq.testing.paths import sample_from_schema
from jinja2 import nodes

from atliq_agentbuilder.db import models as m

log = logging.getLogger("atliq.export")

PLACEHOLDER = "example"
_WHOLE_INPUT_FIELD = re.compile(r"^\s*\{\{\s*input((?:\.\w+)+)\s*\}\}\s*$")
_ARITHMETIC = (nodes.Add, nodes.Sub, nodes.Mul, nodes.Div, nodes.FloorDiv, nodes.Mod, nodes.Pow)

_RUN_PATH_CALL = "await run_path(build(), path, spec=SPEC, principal="
_PATHS_LINE = "PATHS = enumerate_paths(SPEC)\n"


def _chain(node: nodes.Node) -> tuple[str, ...] | None:
    """``("a", "b")`` for ``input.a.b`` (or ``input["a"]["b"]``); ``None`` for any other expression."""
    parts: list[str] = []
    cur: nodes.Node = node
    while isinstance(cur, (nodes.Getattr, nodes.Getitem)):
        if isinstance(cur, nodes.Getattr):
            parts.append(cur.attr)
        elif isinstance(cur.arg, nodes.Const) and isinstance(cur.arg.value, str):
            parts.append(cur.arg.value)
        else:
            return None
        cur = cur.node
    if isinstance(cur, nodes.Name) and cur.name == "input" and parts:
        return tuple(reversed(parts))
    return None


def _is_number(node: nodes.Node) -> bool:
    return (
        isinstance(node, nodes.Const)
        and isinstance(node.value, (int, float))
        and not isinstance(node.value, bool)
    )


def _numeric_fields(tree: nodes.Template) -> set[tuple[str, ...]]:
    """Fields compared with, or combined with, a number."""
    out: set[tuple[str, ...]] = set()
    groups: list[list[nodes.Node]] = []
    for compare in tree.find_all(nodes.Compare):
        groups.append([compare.expr, *(op.expr for op in compare.ops)])
    for arithmetic in tree.find_all(_ARITHMETIC):
        groups.append([arithmetic.left, arithmetic.right])
    for operands in groups:
        if any(_is_number(o) for o in operands):
            out.update(c for o in operands if (c := _chain(o)) is not None)
    return out


def _tool_schema(name: str, tools: Mapping[str, m.Tool]) -> Mapping[str, Any] | None:
    row = tools.get(name)
    if row is not None:
        return row.input_schema if isinstance(row.input_schema, dict) else None
    head, _, tail = name.partition(".")
    row = tools.get(head)
    if row is not None and row.type == "mcp":
        found = next((d for d in row.discovered or [] if d.get("name") == tail), None)
        schema = (found or {}).get("inputSchema")
        return schema if isinstance(schema, dict) else None
    return None


def _insert(tree: dict[str, Any], chain: tuple[str, ...], value: Any) -> None:
    cur = tree
    for part in chain[:-1]:
        nxt = cur.get(part)
        if not isinstance(nxt, dict):
            nxt = {}
            cur[part] = nxt
        cur = nxt
    if not isinstance(cur.get(chain[-1]), dict):
        cur[chain[-1]] = value


def infer_input(doc: Mapping[str, Any], tools: Mapping[str, m.Tool]) -> Any | None:
    """An input that satisfies the templates of a spec without ``input_schema``; ``None`` when there is nothing to infer
    (the spec has a schema, or reads no ``input`` field)."""
    spec = doc.get("spec", {})
    if spec.get("input_schema"):
        return None
    known: dict[tuple[str, ...], Any] = {}  # fields whose type a tool schema tells
    for step in (spec.get("workflow") or {}).get("steps", []):
        if (
            not isinstance(step, Mapping)
            or step.get("type") != "tool"
            or not isinstance(step.get("args"), Mapping)
        ):
            continue
        schema = _tool_schema(str(step.get("tool")), tools)
        props = (schema or {}).get("properties") or {}
        for key, template in step["args"].items():
            match = _WHOLE_INPUT_FIELD.match(template) if isinstance(template, str) else None
            if match is not None and isinstance(props.get(key), dict):
                known[tuple(match.group(1).lstrip(".").split("."))] = sample_from_schema(props[key])
    fields: set[tuple[str, ...]] = set()
    numeric: set[tuple[str, ...]] = set()
    for _, template in walk_templates({k: v for k, v in spec.items() if k != "input_schema"}):
        try:
            tree = _ENV.parse(template)
        except Exception:
            continue
        fields.update(
            c for n in tree.find_all((nodes.Getattr, nodes.Getitem)) if (c := _chain(n)) is not None
        )
        numeric |= _numeric_fields(tree)
    if not fields:
        return None
    sample: dict[str, Any] = {}
    for chain in sorted(fields, key=len):
        value = known.get(chain, 1 if chain in numeric else PLACEHOLDER)
        _insert(sample, chain, value)
    return sample


def apply_input(files: ProjectFiles, sample: Any) -> None:
    """Use ``sample`` as the smoke input of ``tests/evals/dataset.jsonl`` and of the workflow path tests."""
    rows = files.text("tests/evals/dataset.jsonl").splitlines()
    if not rows:
        return
    first = json.loads(rows[0])
    first["input"] = sample
    rows[0] = json.dumps(first, sort_keys=True)
    seen = {json.dumps(sample, sort_keys=True)}
    kept = [rows[0]]
    for row in rows[1:]:  # a recorded run input equal to the sample would be a duplicate
        key = json.dumps(json.loads(row).get("input"), sort_keys=True)
        if key not in seen:
            seen.add(key)
            kept.append(row)
    files.add("tests/evals/dataset.jsonl", "\n".join(kept) + "\n")
    text = files.text("tests/test_agent.py")
    if _RUN_PATH_CALL not in text or _PATHS_LINE not in text:
        log.warning(
            "the generated tests have an unexpected shape: the sample input was written to the dataset only"
        )
        return
    text = text.replace(_RUN_PATH_CALL, "await run_path(build(), path, SMOKE_INPUT, spec=SPEC, principal=")
    text = text.replace(
        _PATHS_LINE,
        _PATHS_LINE
        + 'SMOKE_INPUT = json.loads((Path(__file__).parent / "evals" / "dataset.jsonl").read_text(encoding="utf-8").splitlines()[0])["input"]\n',
    )
    text = text.replace("import pytest\n", "import json\nfrom pathlib import Path\n\nimport pytest\n", 1)
    files.add("tests/test_agent.py", text)
