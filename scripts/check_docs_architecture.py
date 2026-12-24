#!/usr/bin/env python3
"""Mechanical CI guard for AgentShareFlow's Four-Layer Documentation Architecture."""

from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LINK_RE = re.compile(r"\[[^\]]+\]\(([^)]+)\)")
SKIP_PREFIXES = ("http://", "https://", "mailto:", "file://", "#")
FORBIDDEN_PATH_TOKENS = (
    "/" + "home" + "/",
    "/" + "Users" + "/",
    "C:" + "\\" + "Users" + "\\",
    "@~/",
)


def extract_local_links(md: Path, errors: list[str]) -> list[Path]:
    resolved: list[Path] = []
    text = md.read_text(encoding="utf-8")
    for raw in LINK_RE.findall(text):
        href = raw.strip().split()[0].split("#", 1)[0]
        if not href or href.startswith(SKIP_PREFIXES):
            continue
        target = (md.parent / href).resolve()
        if not target.exists():
            errors.append(f"broken link in {md.relative_to(ROOT)}: {raw}")
        else:
            resolved.append(target)
    return resolved


def main() -> int:
    errors: list[str] = []
    agents = ROOT / "AGENTS.md"
    ledger = ROOT / "docs" / "README.md"

    if not ledger.exists():
        print("FAIL: missing docs/README.md", file=sys.stderr)
        return 1
    if not agents.exists():
        print("FAIL: missing AGENTS.md", file=sys.stderr)
        return 1

    agents_text = agents.read_text(encoding="utf-8")
    if "git rev-parse --show-superproject-working-tree" not in agents_text:
        errors.append("AGENTS.md missing upward superproject check command")

    agent_links = extract_local_links(agents, errors)
    if ledger.resolve() not in agent_links:
        errors.append("AGENTS.md does not link to docs/README.md")
    else:
        doc_links = [
            p for p in agent_links if p.is_relative_to((ROOT / "docs").resolve())
        ]
        if doc_links and doc_links[0] != ledger.resolve():
            errors.append("docs/README.md must be the first docs link in AGENTS.md")

    indexed = set(extract_local_links(ledger, errors))

    tracked_docs = subprocess.check_output(
        ["git", "ls-files", "docs/*.md", "docs/**/*.md"],
        cwd=ROOT,
        text=True,
    ).splitlines()

    checked_docs = 0
    for rel in sorted(set(tracked_docs)):
        doc = (ROOT / rel).resolve()
        if not doc.exists():
            continue
        extract_local_links(doc, errors)

        content = doc.read_text(encoding="utf-8")
        for needle in FORBIDDEN_PATH_TOKENS:
            if needle in content:
                errors.append(f"host-local path token in {rel}: {needle}")

        if doc == ledger.resolve():
            continue

        checked_docs += 1
        if doc not in indexed:
            errors.append(f"orphan doc not linked in docs/README.md: {rel}")

        head = "\n".join(content.splitlines()[:10])
        if "Status:" not in head or "Authority:" not in head:
            errors.append(f"missing Status:/Authority: in first 10 lines: {rel}")

    if errors:
        print("FAIL:\n- " + "\n- ".join(errors), file=sys.stderr)
        return 1

    print(f"OK: {checked_docs} active docs verified against docs/README.md")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
