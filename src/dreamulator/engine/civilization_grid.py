"""Compact spatial inputs for the shared Node and browser civilization solver."""

from __future__ import annotations

import hashlib
import json
import math
import struct
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any, cast

import numpy as np
from scipy.spatial import cKDTree

from dreamulator.engine.civilization_water import SEA, WaterGrid, model_water, registered_water
from dreamulator.map.coast_distance import mesh_radius_km
from dreamulator.map.grid_columns import IndexRows, cell_column
from dreamulator.map.models import CubeSurfaceGrid
from dreamulator.map.node_runtime import node_ts_runtime
from dreamulator.map.water_bodies import resolve_land_mask

if TYPE_CHECKING:
    from collections.abc import Callable

    from dreamulator.map.manager import MapManager
    from dreamulator.map.models import SurfaceGrid

_browser_solver: Callable[[str, bytes, bytes], str] | None = None


def install_grid_solver(solver: Callable[[str, bytes, bytes], str]) -> None:
    global _browser_solver
    _browser_solver = solver


@dataclass
class SpatialInputs:
    meta: dict[str, Any]
    mesh: bytes
    raster: bytes
    keep: np.ndarray
    water: WaterGrid

    def solve(self, **params: Any) -> dict[str, Any]:
        request = json.dumps({**self.meta, **params}, allow_nan=False, separators=(",", ":"))
        if _browser_solver:
            return cast(
                "dict[str, Any]", json.loads(_browser_solver(request, self.mesh, self.raster))
            )
        package = Path(__file__).resolve().parents[1]
        entry = package / "_node_civ" / "exchange.mjs"
        if not entry.is_file():
            entry = package.parents[1] / "frontend" / "src" / "civ-core" / "exchange.mjs"
        node = node_ts_runtime()
        if not node or not entry.is_file():
            raise ValueError("Civilization grid requires Node.js 22.18+ and the civilization core")
        header = request.encode("utf8")
        payload = struct.pack("<II", len(header), len(self.mesh)) + header + self.mesh + self.raster
        result = subprocess.run(
            [node, str(package / "node_civilization.mjs"), str(entry)],
            input=payload,
            capture_output=True,
            timeout=360,
            check=False,
        )
        if result.returncode:
            raise ValueError("Civilization grid: " + result.stderr.decode("utf8", "replace")[:1500])
        return cast("dict[str, Any]", json.loads(result.stdout))


def _unit(x: np.ndarray) -> np.ndarray:
    return np.asarray(x / np.linalg.norm(x, axis=1)[:, None])


def _rings(
    mesh: SurfaceGrid, centers: np.ndarray
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    # Orient all rings consistently and rotate each to its lowest vertex.
    # Do this on contiguous buffers rather than allocating per-polygon arrays.
    v = _unit(np.asarray(mesh.vertices, dtype=np.float64))
    if isinstance(mesh.regions, np.ndarray):
        off = np.arange(len(mesh.regions) + 1, dtype=np.int32) * mesh.regions.shape[1]
        idx = mesh.regions.ravel().astype(np.int32, copy=False)
    else:
        regions = (
            mesh.regions.compact()
            if isinstance(mesh.regions, IndexRows)
            else IndexRows.from_rows(mesh.regions)
        )
        off = regions.offsets.astype(np.int32, copy=False)
        idx = regions.indices
    sizes = np.diff(off)
    if len(sizes) != mesh.num_cells or np.any(sizes < 3):
        raise ValueError("Incomplete civilization mesh")
    parent = np.repeat(np.arange(len(sizes), dtype=np.int32), sizes)
    seq = np.arange(len(idx), dtype=np.int32)
    nxt = np.roll(idx, -1)
    nxt[off[1:] - 1] = idx[off[:-1]]
    orient = np.add.reduceat(np.cross(v[idx], v[nxt]), off[:-1], axis=0)
    sign = np.where((orient * centers).sum(axis=1) < 0, -1, 1).astype(np.int32)
    loc = seq - off[parent]
    low = loc[idx == np.minimum.reduceat(idx, off[:-1])[parent]]
    idx = idx[off[parent] + (low[parent] + sign[parent] * loc) % sizes[parent]]
    nxt = np.roll(idx, -1)
    nxt[off[1:] - 1] = idx[off[:-1]]
    keys = np.minimum(idx, nxt).astype(np.int64) * len(v) + np.maximum(idx, nxt)
    order = keys.argsort()
    a, b = order[::2], order[1::2]
    if (
        len(a) != len(b)
        or np.any(idx[a] != nxt[b])
        or np.any(idx[b] != nxt[a])
        or np.any(np.diff(keys[a]) == 0)
    ):
        raise ValueError("Non-manifold civilization mesh")
    twin = np.empty_like(idx)
    twin[a] = b
    twin[b] = a
    # Quantized vertices can coincide or invert a very short edge. Contract
    # the side in both rings, keeping the remaining neighbor slots aligned.
    det = (np.cross(v[idx], v[nxt]) * centers[parent]).sum(axis=1)
    bad = (det <= 1e-15) | (det[twin] <= 1e-15)
    root = np.arange(len(v), dtype=np.int32)
    for j in np.flatnonzero(bad & (idx < nxt)):
        x, y = idx[j], nxt[j]
        if root[x] != x or root[y] != y or np.linalg.norm(v[x] - v[y]) > 0.0003:
            raise ValueError("Inconsistent spherical face")
        root[y] = x
        v[x] = _unit((v[x] + v[y])[None, :])[0]
    remap = np.cumsum(~bad, dtype=np.int32) - 1
    idx = root[idx[~bad]]
    twin = remap[twin[~bad]]
    parent = parent[~bad]
    off = np.r_[0, np.bincount(parent, minlength=len(sizes)).cumsum()]
    if np.any(np.diff(off) < 3):
        raise ValueError("Collapsed civilization polygon")
    return v, off, idx, twin, parent


def _terrain(
    manager: MapManager | None, planet: str
) -> tuple[np.ndarray | None, float, float, str]:
    """Read the authoritative raster or the imported world's exchange encoding."""
    if manager:
        from PIL import Image

        manifest = manager.find_map_artifact(planet, "truth_json")
        info = json.loads(manifest.read_bytes()) if manifest else {}
        if info.get("source") == "generated":
            path = manager.find_map_artifact(planet, "truth_tif")
            if path:
                import tifffile

                enc = info["encoding"]
                return (
                    tifffile.imread(path),
                    enc["scale_m"],
                    enc["offset_m"] - info["sea_level_m"],
                    "truth",
                )
        exchange = manager.find_map_artifact(planet, "exchange_png")
        meta = manager.get_map_metadata(planet)
        if exchange and meta:
            with Image.open(exchange) as image:
                raw = np.asarray(image)
            if raw.ndim != 2:
                raise ValueError("Expected monochrome elevation")
            return (
                raw,
                (meta.elevation_max_m - meta.elevation_min_m)
                / (255 if raw.dtype == np.uint8 else 65535),
                meta.elevation_min_m - meta.sea_level_m,
                "exchange",
            )
    return None, 1.0, 0.0, "mesh"


def _evidence(
    manager: MapManager | None,
    planet: str,
    centers: np.ndarray,
    land: np.ndarray,
    lake: np.ndarray,
    height: np.ndarray,
    use: np.ndarray,
) -> tuple[bytes, dict[str, Any], WaterGrid]:
    water, stale = registered_water(manager, planet)
    raw, scale, offset, source = _terrain(manager, planet)
    # The mesh-only case rasterizes existing categories, never synthesizes relief.
    width = raw.shape[1] if raw is not None else max(256, int(4 * math.sqrt(len(land))))
    width = 32 * math.ceil(width / 32)
    if width > 16384:
        raise ValueError("Civilization evidence exceeds 16384 columns")
    h = width // 2
    z = np.zeros((h, width), np.uint8)
    top = max(1.0, float(raw.max()) * scale + offset if raw is not None else float(height.max()))
    tree = cKDTree(centers)
    phi = ((np.arange(width) + 0.5) / width - 0.5) * 2 * np.pi
    cos, sin = np.cos(phi), np.sin(phi)
    for r in range(0, h, 32):
        rows = np.arange(r, min(h, r + 32))
        lat = (0.5 - (rows + 0.5) / h) * np.pi
        xyz = np.empty((len(rows), width, 3))
        xyz[:, :, 0] = np.cos(lat)[:, None] * cos
        xyz[:, :, 1] = np.sin(lat)[:, None]
        xyz[:, :, 2] = np.cos(lat)[:, None] * sin
        nearest = tree.query(xyz, workers=1 if _browser_solver else 3)[1]
        if raw is None:
            values = height[nearest]
            dry = land[nearest]
        else:
            ii = ((rows + 0.5) * raw.shape[0] / h).astype(int)
            jj = ((np.arange(width) + 0.5) * raw.shape[1] / width).astype(int)
            values = raw[np.ix_(ii, jj)] * scale + offset
            dry = values > 0
        encoded = np.rint(253 * np.sqrt(np.clip(values / top, 0, 1))).astype(np.uint8) + 2
        if water is None:
            encoded[~dry] = 0
            encoded[lake[nearest]] = 1
        else:
            # All path and shipping tests use these cells. Candidate centres also
            # consult the exact native pixel, which can straddle this footprint.
            classes = water.sample(phi, lat[:, None])
            # A mixed coastline footprint is not a reliable land or marine route.
            encoded[(classes != 0) | ~dry] = 1
            encoded[classes == SEA] = 0
        use[nearest[encoded >= 2]] = True
        z[r : r + len(rows)] = encoded
    tiles = z.reshape(h // 16, 16, width // 16, 16).transpose(0, 2, 1, 3).reshape(-1, 256)
    present = tiles.any(axis=1)
    table = np.where(present, present.cumsum() - 1, -1).astype("<i4")
    blob = table.tobytes() + tiles[present].tobytes()
    meta: dict[str, Any] = dict(width=width, height=h, top=top, source=source)
    if water is not None:
        meta["native"] = dict(water.spec, offset=len(blob))
        blob += water.packed
    else:
        water = model_water(z, stale)
    meta["evidence"] = [len(blob)]
    return blob, meta, water


def _cube_evidence(
    mesh: CubeSurfaceGrid,
    manager: MapManager | None,
    planet: str,
    land: np.ndarray,
    lake: np.ndarray,
    height: np.ndarray,
    use: np.ndarray,
) -> tuple[bytes, dict[str, Any], WaterGrid]:
    """Encode the native faces in strips. The solver walks the same faces for every arc."""
    from dreamulator.map.cube_grid import FRAMES
    from dreamulator.map.elevation_input import raster_indices

    size = mesh.face_size
    raw = None
    scale, offset = 1.0, 0.0
    manifest = manager.find_map_artifact(planet, "truth_json") if manager else None
    source = "mesh"
    dry_pixels = None
    requires_water = False
    n = size
    if manifest and manager:
        from dreamulator.map.layout import planet_root_for
        from dreamulator.map.terrain_truth import read_cube_codes
        from dreamulator.map.truth_sampling import truth_mesh_sha256

        info = json.loads(manifest.read_bytes())
        requires_water = "cube" in info or "water_face_pixels" in info
        if "cube" in info:
            raw = read_cube_codes(planet_root_for(manifest), info)
            expected = truth_mesh_sha256(mesh, source=info["cube"]["sha256"])
            if info["derived"]["mesh"] != expected:
                raise ValueError("Terrain does not match civilization grid")
            scale = info["encoding"]["scale_m"]
            offset = info["encoding"]["offset_m"] - info["sea_level_m"]
            n = raw.shape[1]
            source = "truth"
        elif info.get("source") == "imported" and info.get("retained_path"):
            from dreamulator.map.elevation_input import (
                read_elevation_source,
                world_elevation_source,
            )

            original = world_elevation_source(manager.world_dir, manager.branch, planet)
            if original is None or info["sha256"] != original[0].sha256:
                raise ValueError("Heightmap does not match civilization grid")
            imported = read_elevation_source(*original)
            raw, dry_pixels = imported.metres, imported.land
            offset = -info["sea_level_m"]
            source = "truth"
        elif info.get("source") == "imported" and info.get("projection") == "equirectangular":
            from dreamulator.map.terrain_truth import read_truth, truth_pixel_sha256

            truth = read_truth(planet_root_for(manifest))
            if truth is None or truth_pixel_sha256(truth.values) != info["sha256"]:
                raise ValueError("Invalid observation raster for civilization")
            raw = truth.values
            scale = info["encoding"]["scale_m"]
            offset = info["encoding"]["offset_m"] - info["sea_level_m"]
            source = "truth"
        elif info.get("source") == "generated" and info.get("projection") == "equirectangular":
            raw, scale, offset, source = _terrain(manager, planet)
            if source != "truth" or info["derived"]["mesh"] != truth_mesh_sha256(
                mesh, source=info["sha256"]
            ):
                raise ValueError("Terrain does not match civilization grid")
        else:
            raise ValueError("Missing native terrain for civilization")
        if raw is not None and raw.ndim == 2:
            # Geology resolves the requested or automatic face size before
            # hydrology runs. Only older rasters lack this registration.
            if "water_face_pixels" in info:
                n = info["water_face_pixels"]
                if type(n) is not int or n < 2:
                    raise ValueError("Invalid registered heightmap water resolution")
            else:
                from dreamulator.map.elevation_input import imported_face_pixels

                n = imported_face_pixels(raw.shape[1], raw.shape[0], size)
    water, stale = registered_water(manager, planet)
    if requires_water and (stale or water is None or not water.cube):
        raise ValueError("Missing or stale cube hydrology; rebuild climate before civilization")
    if water:
        expected_shape = (n, n) if water.cube else raw.shape if raw is not None else None
        if (water.height, water.width) != expected_shape:
            raise ValueError("Hydrology does not match civilization terrain")
    top = max(1.0, float(raw.max()) * scale + offset if raw is not None else float(height.max()))
    pixels = np.empty((6, n, n), np.uint8)
    parents = ((2 * np.arange(n) + 1) * size) // (2 * n)
    packed = np.frombuffer(water.packed, np.uint8) if water else None
    for face in range(6):
        for row in range(0, n, 64):
            block = pixels[face, row : row + 64]
            ids = (face * size + parents[row : row + 64, None]) * size + parents
            if raw is None:
                values = height[ids]
                dry = land[ids]
            elif raw.ndim == 2:
                from dreamulator.map.cube_grid import direction, to_engine_xyz
                from dreamulator.map.pipeline_types import xyz_to_lonlat

                positions = direction(
                    face, (np.arange(n) + 0.5) / n, (row + np.arange(len(block))[:, None] + 0.5) / n
                )
                lon, lat = xyz_to_lonlat(*np.moveaxis(to_engine_xyz(positions), -1, 0))
                x, y = raster_indices(np.asarray(lon), np.asarray(lat), raw.shape[1], raw.shape[0])
                values = raw[y, x] * scale + offset
                dry = dry_pixels[y, x] if dry_pixels is not None else values > 0
            else:
                values = raw[face, row : row + 64] * scale + offset
                dry = values > 0
            block[:] = np.rint(253 * np.sqrt(np.clip(values / top, 0, 1))) + 2
            if packed is not None and water is not None:
                if water.cube:
                    start = (face * n + row) * n
                    index = np.arange(start, start + block.size).reshape(block.shape)
                else:
                    index = y * water.width + x
                classes = (packed[index // 4] >> ((index % 4) * 2)) & 3
                block[(classes != 0) | ~dry] = 1
                block[classes == SEA] = 0
            else:
                block[~dry] = 0
                block[lake[ids]] = 1
            use[ids[block >= 2]] = True
    if water is None:
        water = model_water(pixels, stale)
    meta: dict[str, Any] = dict(
        width=4 * n,
        height=2 * n,
        top=top,
        cube=water.spec if water.cube else dict(width=n, height=n, frames=FRAMES.tolist()),
        evidence=[pixels.size],
        source=source,
    )
    blob = pixels.tobytes()
    if not water.cube:
        meta["native"] = dict(water.spec, offset=len(blob))
        blob += water.packed
        meta["evidence"] = [len(blob)]
    if dry_pixels is not None:
        from dreamulator.map.cube_grid import _ANGULAR_ROUNDOFF

        meta["sourceLand"] = dict(
            width=dry_pixels.shape[1],
            height=dry_pixels.shape[0],
            offset=len(blob),
            tolerance=_ANGULAR_ROUNDOFF,
        )
        blob += np.packbits(dry_pixels, bitorder="little").tobytes()
        meta["evidence"] = [len(blob)]
    return blob, meta, water


def prepare(
    mesh: SurfaceGrid, planet: str, manager: MapManager | None, capacity: np.ndarray, level: int
) -> SpatialInputs:
    if np.any(capacity >= 2**32):
        raise ValueError("Per-cell population exceeds the civilization grid range")
    cells = mesh.cells
    ids = cell_column(cells, "id", int)
    lon, lat = np.deg2rad(mesh.cell_lon), np.deg2rad(mesh.cell_lat)
    centers = np.column_stack([np.cos(lon) * np.cos(lat), np.sin(lat), np.cos(lat) * np.sin(lon)])
    lake = cell_column(cells, "is_lake", bool)
    land = resolve_land_mask(cells) & ~lake
    height = cell_column(cells, "elevation")
    vert, off, idx, twin, parent = _rings(mesh, centers)
    use = land | lake
    use[parent[twin[land[parent]]]] = True
    if isinstance(mesh, CubeSurfaceGrid):
        raster, meta, water = _cube_evidence(mesh, manager, planet, land, lake, height, use)
    else:
        raster, meta, water = _evidence(manager, planet, centers, land, lake, height, use)
    keep = np.flatnonzero(use)
    ring = use[parent]
    selected, vs = np.unique(idx[ring], return_inverse=True)
    rev = np.full(len(idx), -1, np.int32)
    rev[ring] = np.arange(ring.sum())
    edges = rev[twin[ring]]
    starts = np.r_[0, np.diff(off)[use].cumsum()]
    classes = np.where(land, 2, np.where(lake, 1, 0))
    # Preserve the parent area budget. Round to the output precision
    # before converting to float32 so sub-resolution CVT noise cannot move
    # a value across a binary rounding boundary on a different runtime.
    area = cell_column(cells, "area_km2")
    fields = [
        (ids[use], "u4"),
        (centers[use], "f4"),
        (height[use], "f4"),
        (capacity[use], "u4"),
        (np.round(area[use], 3), "f4"),
        (starts, "u4"),
        (vert[selected], "f4"),
        (vs, "u4"),
        (edges, "i4"),
        (classes[use], "u1"),
    ]
    blob = b"".join(np.asarray(x, dtype="<" + kind).tobytes() for x, kind in fields)
    # A millimetre is well below the solver's one-metre cost resolution.
    # Stabilize the reduction of upstream cell areas across NumPy and WASM.
    radius_km = round(mesh_radius_km(mesh), 6)
    meta.update(
        parents=len(keep),
        vertices=len(selected),
        sides=len(edges),
        level=level,
        radius=radius_km,
        capacity=int(capacity.sum()),
        fingerprint=hashlib.sha256(
            (mesh.grid_id.encode() if isinstance(mesh, CubeSurfaceGrid) else b"")
            + struct.pack("<Idd", meta["width"], meta["top"], radius_km)
            + blob
            + raster
            + (water.revision or "").encode("ascii")
        ).hexdigest(),
    )
    return SpatialInputs(meta, blob, raster, keep, water)
