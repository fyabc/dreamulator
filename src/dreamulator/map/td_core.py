"""Python adapter for the shared TD geometry/conditioning core (`frontend/src/td-core/`).

The core is the single source of TD window geometry and conditioning constants. The
browser imports it directly; Python consumes it two ways:

* **Recipe constants** are read straight from the committed `tdRecipe.json` (no Node
  needed at runtime), so the lapse rate, CV epsilon, channel scales, padding, defaults
  and cond_snr never drift between ends.
* **Window plan / chart spec / scalar reference** cross a small JSON Node bridge
  (`node_td.mjs`, mirroring `node_climate.mjs`). The per-pixel tangent grid stays in
  numpy (`refinement_store.tangent_plane_latlon`), pinned against the core's scalar
  reference by `test_td_core_parity.py` — moving it over IPC would dominate the
  interactive previews for no gain (the stitch layer is already rectangle-native).

The repository's hot path (`query_window`) uses numpy directly and never requires
Node; only plan validation and parity use the bridge. When Node is absent the plan
falls back to the parity-pinned numpy computation with a logged notice.
"""

from __future__ import annotations

import json
import logging
import subprocess
from functools import lru_cache
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any, cast

from .node_runtime import node_ts_runtime

logger = logging.getLogger(__name__)

_PACKAGE = Path(__file__).resolve().parents[1]
_BRIDGE = _PACKAGE / "node_td.mjs"


def _core_path() -> Path:
    packaged = _PACKAGE / "_node_td" / "td-core" / "tdExchange.ts"
    if packaged.is_file():
        return packaged
    checkout = _PACKAGE.parents[1] / "frontend" / "src" / "td-core" / "tdExchange.ts"
    if checkout.is_file():
        return checkout
    raise ValueError("The shared TypeScript TD core is missing from this installation")


def _recipe_path() -> Path:
    packaged = _PACKAGE / "_node_td" / "td-core" / "tdRecipe.json"
    if packaged.is_file():
        return packaged
    checkout = _PACKAGE.parents[1] / "frontend" / "src" / "td-core" / "tdRecipe.json"
    if checkout.is_file():
        return checkout
    raise ValueError("The TD recipe constants are missing from this installation")


@lru_cache(maxsize=1)
def recipe_constants() -> dict[str, Any]:
    """The single-source TD conditioning constants (read directly, no Node)."""
    return cast("dict[str, Any]", json.loads(_recipe_path().read_text(encoding="utf-8")))


def conditioning_recipe(tier: str) -> dict[str, Any]:
    """Machine-readable assembly recipe for a tier, sourced from tdRecipe.json."""
    c = recipe_constants()
    coarse_km = c["coarseKm"].get(tier)
    if coarse_km is None:
        raise ValueError(f"Unknown TD tier: {tier}")
    return {
        "schema": c["schema"],
        "tier": tier,
        "coarseKm": coarse_km,
        "channels": c["channels"],
        "internalScales": c["internalScales"],
        "lapse": c["lapse"],
        "precipitationCvEpsilonMm": c["precipitationCvEpsilonMm"],
        "edgePaddingCells": c["edgePaddingCells"],
        "condDefaults": c["condDefaults"],
        "condSnr": c["condSnr"],
        "seed": c["seed"],
        "seaLevelReference": c["seaLevelReference"],
        "referencePolicy": {
            "repository": "truth-cell",
            "browser": "truth-cell",
            "canvas": "mesh-block-mean",
        },
    }


def _node_call(op: str, params: dict[str, Any]) -> Any:
    node = node_ts_runtime()
    if node is None:
        raise RuntimeError("Node >= 22.18 is required for the TD core bridge")
    with TemporaryDirectory(prefix="td-core-") as tmp:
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


def native_subdivision_plan(radius_km: float, source_rows: int) -> dict[str, Any]:
    """Use the browser's native grid, not the nominal model or display spacing."""
    return cast(
        "dict[str, Any]",
        _node_call("nativeSubdivisionPlan", {"radiusKm": radius_km, "sourceRows": source_rows}),
    )


def chart_spec(radius_km: float, coarse_km: float) -> list[dict[str, Any]]:
    """Five-chart grid spec from the core (Node bridge)."""
    return cast(
        "list[dict[str, Any]]",
        _node_call("chartSpec", {"radiusKm": radius_km, "coarseKm": coarse_km}),
    )


def reference_evaluate(op: str, points: list[dict[str, float]]) -> list[Any]:
    """Evaluate core scalar reference formulas on points (parity harness only)."""
    return cast("list[Any]", _node_call("referenceEvaluate", {"op": op, "points": points}))


def plan_selection(req: dict[str, Any]) -> dict[str, Any]:
    """Plan fixed repository jobs with the same core used for browser budgets."""
    return cast("dict[str, Any]", _node_call("planSelection", req))


def plan_window(req: dict[str, Any]) -> dict[str, Any]:
    """Window plan from the core; falls back to parity-pinned numpy without Node."""
    if node_ts_runtime() is not None:
        return cast("dict[str, Any]", _node_call("planWindow", req))
    logger.debug("Node unavailable; computing TD window plan with the numpy fallback")
    return _plan_window_numpy(req)


def _plan_window_numpy(req: dict[str, Any]) -> dict[str, Any]:
    """Mirror of `tdWindow.windowPlan` using the parity-pinned numpy geometry."""
    import math

    import numpy as np

    from .refinement_grid import make_global_grid

    w = req["window"]
    coarse_km = float(req["coarseKm"])
    ppc = int(req.get("pixelsPerCell", recipe_constants()["pixelsPerCell"]))
    px_km = coarse_km / ppc
    radius_km = float(w["radiusKm"])
    lat0 = float(w["lat"])
    lon0 = float(w["lon"])
    span_x = float(w["spanXKm"])
    span_y = float(w["spanYKm"])
    n_x = int(req.get("outputPxX") or max(32, round(span_x / px_km)))
    pitch = span_x / n_x
    n_y = int(req.get("outputPxY") or max(32, round(span_y / pitch)))
    grid = make_global_grid(radius_km, coarse_km=coarse_km)
    primary = grid.chart(grid.select_chart(lat0))

    def aeq_corner(x_km: float, y_km: float) -> tuple[float, float]:
        # Azimuthal-equidistant inverse for the exact window corner (mirrors core).
        dist = math.hypot(x_km, y_km)
        if dist == 0:
            return lat0, lon0
        lat0r = math.radians(lat0)
        ang = dist / radius_km
        sin_c, cos_c = math.sin(ang), math.cos(ang)
        scale = sin_c / dist
        sin_lat = cos_c * math.sin(lat0r) + y_km * scale * math.cos(lat0r)
        lon_delta = math.atan2(
            x_km * sin_c, dist * math.cos(lat0r) * cos_c - y_km * math.sin(lat0r) * sin_c
        )
        return math.degrees(math.asin(max(-1.0, min(1.0, sin_lat)))), lon0 + math.degrees(lon_delta)

    top_lat, top_lon = aeq_corner(-span_x / 2, span_y / 2)
    row, col = primary.latlon_to_cell(np.array(top_lat), np.array(top_lon))
    origin = {"row": math.floor(float(row)), "col": math.floor(float(col))}
    lat_top, _ = aeq_corner(0.0, span_y / 2)
    lat_bottom, _ = aeq_corner(0.0, -span_y / 2)
    weights_top = grid.boundary_weights(np.array([lat_top]))
    weights_bottom = grid.boundary_weights(np.array([lat_bottom]))
    weights_mid = grid.boundary_weights(np.array([lat0]))
    charts = [
        cid
        for cid in weights_mid
        if max(
            float(weights_top[cid][0]), float(weights_bottom[cid][0]), float(weights_mid[cid][0])
        )
        > 1e-6
    ]

    def side(span: float) -> int:
        cells = span / coarse_km
        lower = math.floor(cells)
        nearest = lower + lower % 2 if cells - lower == 0.5 else round(cells)
        return max(2, nearest)

    return {
        "nX": n_x,
        "nY": n_y,
        "pitchKm": span_x / n_x,
        "origin": origin,
        "charts": charts,
        "inputSizeX": side(span_x),
        "inputSizeY": side(span_y),
    }
