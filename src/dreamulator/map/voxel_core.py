"""Python adapter for the shared voxel core (`frontend/src/voxel-core/`).

The TS core is the canonical voxelization recipe and format contract; Python keeps
a parity-pinned numpy dual (`map/voxel_numpy.py`) for the Minecraft exporter and
parity tests (16M columns cannot cross a JSON bridge). This adapter reads the
recipe constants straight from `voxelRecipe.json` (no Node at runtime) and exposes
the Node bridge for scalar references and VXC1 cross-decode used by parity tests —
the td-core precedent.
"""

from __future__ import annotations

import json
import subprocess
from functools import lru_cache
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any, cast

from .node_runtime import node_ts_runtime

_PACKAGE = Path(__file__).resolve().parents[1]
_BRIDGE = _PACKAGE / "node_voxel.mjs"


def _core_path() -> Path:
    packaged = _PACKAGE / "_node_voxel" / "voxel-core" / "voxelExchange.ts"
    if packaged.is_file():
        return packaged
    checkout = _PACKAGE.parents[1] / "frontend" / "src" / "voxel-core" / "voxelExchange.ts"
    if checkout.is_file():
        return checkout
    raise ValueError("The shared TypeScript voxel core is missing from this installation")


def _recipe_path() -> Path:
    packaged = _PACKAGE / "_node_voxel" / "voxel-core" / "voxelRecipe.json"
    if packaged.is_file():
        return packaged
    checkout = _PACKAGE.parents[1] / "frontend" / "src" / "voxel-core" / "voxelRecipe.json"
    if checkout.is_file():
        return checkout
    raise ValueError("The voxel recipe constants are missing from this installation")


@lru_cache(maxsize=1)
def recipe_constants() -> dict[str, Any]:
    """The single-source voxelization constants (read directly, no Node)."""
    return cast("dict[str, Any]", json.loads(_recipe_path().read_text(encoding="utf-8")))


def _node_call(op: str, params: dict[str, Any]) -> Any:
    node = node_ts_runtime()
    if node is None:
        raise RuntimeError("Node >= 22.18 is required for the voxel core bridge")
    with TemporaryDirectory(prefix="voxel-core-") as tmp:
        directory = Path(tmp)
        (directory / "request.json").write_text(
            json.dumps({"op": op, "params": params}), encoding="utf-8"
        )
        proc = subprocess.run(
            [node, str(_BRIDGE), str(_core_path()), str(directory)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=120,
            check=True,
        )
        return json.loads(proc.stdout)


def reference_evaluate(op: str, points: list[dict[str, float]]) -> list[Any]:
    """Evaluate core scalar reference formulas on points (parity harness only)."""
    return cast("list[Any]", _node_call("referenceEvaluate", {"op": op, "points": points}))


def decode_chunk_base64(b64: str) -> dict[str, Any]:
    """Decode Python-written VXC1 bytes through the TS decoder (format parity)."""
    return cast("dict[str, Any]", _node_call("decodeChunkBase64", {"b64": b64}))


def decode_overview_base64(b64: str) -> dict[str, Any]:
    """Decode Python-written overview bundle through the TS decoder (layout parity)."""
    return cast("dict[str, Any]", _node_call("decodeOverviewBase64", {"b64": b64}))


def chunk_fields_ref(params: dict[str, Any]) -> dict[str, Any]:
    """Compute chunk fields through the TS core (parity with numpy chunk_fields)."""
    return cast("dict[str, Any]", _node_call("chunkFields", params))
