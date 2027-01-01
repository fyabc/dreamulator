"""Cut registered cube pixels and their directed river edges without rerouting."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

import numpy as np

from .cube_drainage import _indices
from .cube_grid import Tile, pixel_stencils
from .cube_pair import CubePair
from .cube_snapshot import TIERS, cap_pixels
from .cube_water_audit import _tiles
from .inland_view import _reaches
from .models import WaterMode
from .prog_erosion import REGIME_ACTIVE_DISCHARGE_M3S
from .terrain_pyramid import _ref, tile_key
from .water_snapshot import CUBE_SCHEMA

if TYPE_CHECKING:
    from .cube_grid import CubeGrid
    from .terrain_pyramid import TerrainPyramid


def _footprint(grid: CubeGrid, depth: int, view: dict[str, float]) -> tuple[np.ndarray, np.ndarray]:
    size = grid.level(depth).size
    cells = cap_pixels(view, grid.radius_km, size)
    frame = np.unique(pixel_stencils(cells, size))
    return cells, frame[frame >= 0]


def window_tiles(
    grid: CubeGrid,
    tier: str,
    lat: float,
    lon: float,
    span_km: float,
    span_km_y: float | None = None,
) -> list[Tile]:
    """Select whole tiles covering the same sample and river halo as a future export."""
    if tier not in TIERS[1:]:
        raise ValueError("Expected a fine cube tier")
    depth = TIERS.index(tier) + 1
    view = {
        "lat": lat,
        "lon": lon,
        "span_km": span_km,
        "span_km_y": span_km if span_km_y is None else span_km_y,
    }
    _, frame = _footprint(grid, depth, view)
    count = grid.level(depth).count
    return [
        Tile(depth, *divmod(int(key), count)) for key in np.unique(_tiles(grid, depth, frame, 1))
    ]


def _sections(
    pixels: np.ndarray,
    targets: np.ndarray,
    codes: np.ndarray,
    flow: np.ndarray,
    refs: dict[int, str | None],
    inside: np.ndarray,
) -> list[dict[str, Any]]:
    enters = _indices(pixels[inside], targets) >= 0
    return [
        {
            "from_pixel": int(pixels[index]),
            "to_pixel": int(targets[index]),
            "direction": "out" if inside[index] else "in",
            "ref": refs[int(codes[index])],
            "q_m3s": float(flow[index]),
        }
        for index in np.flatnonzero((codes > 0) & (inside != enters))
    ]


def cube_window(
    store: TerrainPyramid, view: dict[str, float], tier: str, pair: str | None, allow_fallback: bool
) -> dict[str, Any]:
    grid = store.grid
    if grid is None or store.elevation_m is None or tier not in TIERS:
        raise ValueError("Expected a cube root and a supported tier")
    if tier == "truth" and pair is not None:
        raise ValueError("A pinned cube pair requires a fine tier")
    joint = CubePair.open(store, pair) if pair is not None else None
    requested = TIERS.index(tier) + 1
    for depth in range(requested, 0 if allow_fallback else requested - 1, -1):
        level = grid.level(depth)
        if depth > 1 and (joint is None or depth > len(joint.manifest["levels"]) + 1):
            continue
        cells, frame = _footprint(grid, depth, view)
        inside = _indices(cells, frame) >= 0
        actual = TIERS[depth - 1]
        if depth == 1:
            ground = store.elevation_m.ravel()[cells]
            targets = store.water.receiver.ravel()[frame]
            flow = store.water.discharge_m3s.ravel()[frame]
            codes = store.water.bodies.ravel()[frame]
            refs = {int(code): _ref(int(code)) for code in np.unique(codes)}
            bodies = {ref: store._body(code) for code, ref in refs.items() if ref}
            break
        assert joint is not None
        patch = joint.read(depth)
        slots = _indices(patch.pixels, frame)
        submerged = patch.submerged()
        external = (patch.receiver < 0) & ~submerged & ~patch.dry_mask()
        if np.any(slots < 0) or np.any(external[slots[inside]]):
            continue
        active = (patch.monthly_m3s >= REGIME_ACTIVE_DISCHARGE_M3S).sum(axis=1)
        reaches, upstream = _reaches(patch.receiver, patch.registered(), active)
        reaches[submerged] = patch.receiving_body[submerged]
        codes = reaches[slots]
        links = patch.receiver[slots]
        targets = np.where(links >= 0, patch.pixels[links], -1)
        flow = patch.discharge_m3s[slots]
        ground = patch.ground_m[slots[inside]]
        refs = {0: None}
        bodies = {}
        for code in np.unique(codes[codes < 0]):
            body_ref = _ref(int(code))
            assert body_ref is not None
            refs[int(code)] = body_ref
            local = patch.audit.get("local_lakes", {}).get(str(code))
            bodies[body_ref] = local if local is not None else store._body(int(code))
        for code in np.unique(codes[codes > 0]):
            last = int(code) - 1
            ref = f"river/{actual}/{patch.pixels[last]}"
            refs[int(code)] = ref
            months = int(active[last])
            target = int(patch.receiver[last])
            following = int(reaches[target]) if target >= 0 else 0
            bodies[ref] = {
                "kind": "perennial_river" if months == 12 else "seasonal_river",
                "active_months": months,
                "regime_basis": "model_monthly_runoff",
                "q_m3s": float(patch.discharge_m3s[last]),
                "upstream": [
                    f"river/{actual}/{patch.pixels[item - 1]}"
                    for item in upstream.get(int(code), [])
                ],
                "downstream": f"river/{actual}/{patch.pixels[following - 1]}"
                if following > 0
                else _ref(following),
            }
        break
    else:
        raise ValueError("The requested cube window and its halo require complete joint coverage")
    keys = [
        tile_key(Tile(depth, *divmod(int(key), level.count)))
        for key in np.unique(_tiles(grid, depth, cells, 1))
    ]
    mode = joint.water_mode if depth > 1 and joint is not None else WaterMode.STRICT
    display = mode != WaterMode.STRICT
    return {
        "schema": CUBE_SCHEMA,
        "state": "display" if display else "accepted",
        **({"water_mode": mode.value, "strict_verified": False} if display else {}),
        "parent": store.revision,
        "planet": store.meta["planet"],
        "sea_level_m": store.meta["sea_level_m"],
        "tier": actual,
        "requested_tier": tier,
        "view": view,
        "fallback": None if actual == tier else "no_joint_fine_coverage",
        "resampling": "native",
        "pixels": cells.tolist(),
        "tiles": {key: store.meta["tiles"][key] if depth == 1 else pair for key in keys},
        **({"pair": pair} if depth > 1 else {}),
        "grid": {
            "projection": "eac-v1",
            "grid_id": grid.grid_id,
            "face_pixels": level.size,
            "radius_km": grid.radius_km,
        },
        "elevation_m": ground.tolist(),
        "receiver_pixel": targets[inside].tolist(),
        "discharge_m3s": flow[inside].tolist(),
        "water": [refs[int(code)] for code in codes[inside]],
        "bodies": bodies,
        "river_sections": _sections(frame, targets, codes, flow, refs, inside),
    }
