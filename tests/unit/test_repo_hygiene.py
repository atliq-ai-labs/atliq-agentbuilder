"""The repository reads like a product: its files avoid wording that belongs to other kinds of material.

The words are built from fragments so that this file does not match itself.
"""

from __future__ import annotations

import re
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]

# built from pieces on purpose
FORBIDDEN = [
    "tra" + "ining",
    "cour" + "se",
    "coh" + "ort",
    "lear" + "ner",
    "instruc" + "tor",
    "simul" + "at",
    "boot" + "camp",
    "stud" + "ent",
    "less" + "on",
    "work" + "shop",
    "teach" + "er",
    "class" + "room",
    "ex" + "ercise",
]
PATTERN = re.compile(r"\b(" + "|".join(FORBIDDEN) + r")", re.IGNORECASE)
SPEC_WORDS = re.compile(r"\bP" + "RD\\b|Atliq_[A-Za-z_]*_P" + "RD|sdk_p" + "rd|ab_p" + "rd", re.IGNORECASE)
CUSTOMER = re.compile(r"\b(" + "|".join(["air" + "line", "ban" + "king", "hos" + "pital", "insur" + "ance", "pharma" + "cy"]) + r")\b", re.IGNORECASE)

SKIP_DIRS = {".venv", "node_modules", ".git", "__pycache__", ".mypy_cache", ".ruff_cache", ".pytest_cache", "dist", "assets", "wheels"}
SKIP_FILES = {"uv.lock", "package-lock.json"}
TEXT = {".py", ".md", ".yaml", ".yml", ".toml", ".json", ".txt", ".sh", ".html", ".ini", ".mako", ".example", ".cfg", ".tsx", ".ts", ".css"}


def files() -> list[Path]:
    out = []
    for path in REPO.rglob("*"):
        if not path.is_file() or any(part in SKIP_DIRS for part in path.relative_to(REPO).parts):
            continue
        if path.name in SKIP_FILES or path.suffix not in TEXT and path.name not in {"Makefile", "Dockerfile", "LICENSE", ".gitignore", ".dockerignore", ".env.example"}:
            continue
        out.append(path)
    return out


def findings(pattern: re.Pattern[str]) -> list[str]:
    hits = []
    for path in files():
        for number, line in enumerate(path.read_text(encoding="utf-8", errors="ignore").splitlines(), start=1):
            if pattern.search(line):
                hits.append(f"{path.relative_to(REPO)}:{number}: {line.strip()[:100]}")
    return hits


def test_the_repository_has_the_files_of_a_product() -> None:
    for name in ("README.md", "CHANGELOG.md", "CONTRIBUTING.md", "LICENSE", "Makefile", "compose.yml", ".env.example", "Dockerfile", "pyproject.toml", "uv.lock", "alembic.ini"):
        assert (REPO / name).is_file(), name
    for doc in ("overview", "concepts", "workflow-reference", "projects", "api", "operations", "known-limitations"):
        assert (REPO / "docs" / f"{doc}.md").is_file(), doc
    assert (REPO / ".github" / "workflows" / "ci.yml").is_file() and (REPO / "openapi" / "openapi.json").is_file()
    assert (REPO / "wheels" / "atliq_sdk-1.0.0-py3-none-any.whl").is_file()


def test_nothing_refers_to_training_courses_or_learners() -> None:
    assert findings(PATTERN) == []


def test_nothing_refers_to_the_specification_documents() -> None:
    assert findings(SPEC_WORDS) == []


def test_no_particular_industry_is_named() -> None:
    assert findings(CUSTOMER) == []


def test_the_changelog_covers_the_releases() -> None:
    text = (REPO / "CHANGELOG.md").read_text(encoding="utf-8")
    for version in ("0.1.0", "0.2.0", "0.3.0", "0.4.0", "0.5.0", "0.6.0", "0.7.0", "0.8.0", "0.9.0", "1.0.0"):
        assert f"## [{version}]" in text, version


def test_known_limitations_are_documented() -> None:
    text = (REPO / "docs" / "known-limitations.md").read_text(encoding="utf-8")
    for topic in ("SOAP", "API-triggered", "Saving publishes", "API keys", "restricted subprocesses", "evaluation", "Single node", "Secrets", "egress"):
        assert topic.lower() in text.lower(), topic


def test_the_example_files_exist() -> None:
    for name in ("agents/faq-bot.yaml", "agents/approval-demo.yaml", "agents/triage.yaml", "projects/refund-helper/atliq.toml", "tools-server/app.py", "tools-server/Dockerfile", "seed.sh", "curl.md"):
        assert (REPO / "examples" / name).is_file(), name


def test_the_example_agents_validate_with_the_sdk() -> None:
    import yaml
    from atliq.agents.spec import validate_spec

    known = {"lookup_order", "issue_refund", "search_knowledge", "get_time", "add"}
    for path in sorted((REPO / "examples" / "agents").glob("*.yaml")):
        report = validate_spec(yaml.safe_load(path.read_text(encoding="utf-8")), known_tools=known)
        assert report.ok, (path.name, report.errors)
