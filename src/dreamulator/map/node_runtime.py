"""Shared Node runtime detection for the TypeScript cores consumed via subprocess.

Both the fast-climate core (`fast_climate.py`) and the TD geometry/conditioning core
(`td_core.py`) run raw `.ts` sources through Node's native type-stripping, which
needs Node >= 22.18. This module owns that single detection so the two adapters do
not duplicate it.
"""

from __future__ import annotations

import shutil
import subprocess


def node_ts_runtime() -> str | None:
    """Return a Node executable able to load bundled TypeScript directly, or None."""
    node = shutil.which("node")
    if node is None:
        return None
    try:
        version = (
            subprocess.check_output([node, "--version"], encoding="utf-8", timeout=5)
            .strip()
            .removeprefix("v")
        )
        major, minor, *_ = (int(piece) for piece in version.split("."))
    except (OSError, ValueError, subprocess.SubprocessError):
        return None
    return node if (major, minor) >= (22, 18) else None
