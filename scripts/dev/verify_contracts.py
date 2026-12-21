#!/usr/bin/env python3
"""One-command lightweight verification of docs, i18n, parameter registry and contracts."""

from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from scripts.dev import check_capability_matrix, contract_checks  # noqa: E402


def _run(script: str, *args: str) -> int:
    return subprocess.run(
        [sys.executable, str(ROOT / "scripts/dev" / script), *args],
        cwd=ROOT,
        check=False,
    ).returncode


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", default="HEAD", help="Git base for changed-document checks")
    args = parser.parse_args()
    failed = False
    if _run("check_docs.py", "--base", args.base):
        failed = True
    capability = check_capability_matrix.matrix_issues(ROOT)
    if capability:
        print("\n".join(capability))
        failed = True
    else:
        print("Capability manifest and matrix checks passed.")
    checks = (
        ("i18n key parity", contract_checks.i18n_issues),
        ("i18n literal key existence", contract_checks.literal_i18n_issues),
        ("parameter registry bilingual copy", contract_checks.parameter_registry_issues),
        ("static client delegation", contract_checks.static_client_issues),
    )
    for name, check in checks:
        issues = check(ROOT)
        if issues:
            print(f"{name}:")
            print("\n".join(issues))
            failed = True
        else:
            print(f"{name} checks passed.")
    if failed:
        return 1
    print("All contract checks passed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
