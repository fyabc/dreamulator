"""Python adapter for the shared client surface composer.

The TS composer (`frontend/src/viewers/map/surfaceComposer.ts`) is the canonical
per-pixel satellite reflectance formula for the browser; the server keeps the
same formula in `display_raster.satellite_surface_colour` as the parity
reference.  This adapter exposes the Node bridge used by the parity test,
following the voxel-core / td-core precedent.
"""

from __future__ import annotations

import json
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any, cast

from .node_runtime import node_ts_runtime

_PACKAGE = Path(__file__).resolve().parents[1]
_BRIDGE = _PACKAGE / "node_surface.mjs"


def _core_path() -> Path:
    checkout = _PACKAGE.parents[1] / "frontend" / "src" / "viewers" / "map" / "surfaceComposer.ts"
    if checkout.is_file():
        return checkout
    raise ValueError("The shared TypeScript surface composer is missing from this installation")


def _node_call(op: str, params: dict[str, Any]) -> Any:
    node = node_ts_runtime()
    if node is None:
        raise RuntimeError("Node >= 22.18 is required for the surface composer bridge")
    with TemporaryDirectory(prefix="surface-core-") as tmp:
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


def compose_surface_ref(params: dict[str, Any]) -> list[int]:
    """RGBA bytes of the fixture raster through the TS composer (parity harness)."""
    return cast("list[int]", _node_call("composeSurface", params)["rgba"])


def biome_rgb_ref(names: list[str], tables: dict[str, Any]) -> list[list[float]]:
    """Biome reflectance triples through the TS lookup (parity harness)."""
    reply = _node_call("biomeRgb", {"names": names, "tables": tables})
    return cast("list[list[float]]", reply["names"])
