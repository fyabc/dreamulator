"""Base mesh generation, compact serialization, and raster sampling."""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path
from typing import TYPE_CHECKING, Any

import numpy as np
from scipy.spatial import cKDTree

from dreamulator.build_precision import simulation_face_size
from dreamulator.map.cube_grid import SIMULATION_GRID, cell_index, from_engine_xyz
from dreamulator.map.export import decode_mesh_payload, load_surface_grid
from dreamulator.map.grid_columns import cell_column
from dreamulator.map.material_grid import simulation_grid
from dreamulator.map.mesh_columns import MESH_FORMAT
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.map.plate_generator import mesh_adjacency_csr
from dreamulator.map.terrain_cache import shared_mesh_cache_dir

from .types import PlateMesh

if TYPE_CHECKING:
    from dreamulator.map.models import SurfaceGrid

DEFAULT_CELLS = 6 * 160**2
DEFAULT_RADIUS_KM = 6371.0
FEATURE_WIDTH = 4096
FEATURE_HEIGHT = 2048


def _fingerprint(
    *,
    num_cells: int,
    radius_km: float,
) -> str:
    payload = {
        "grid_id": f"{SIMULATION_GRID}:{simulation_face_size(num_cells)}",
        "radius_km": float(radius_km),
    }
    return hashlib.sha256(json.dumps(payload, sort_keys=True).encode("utf-8")).hexdigest()[:16]


def _cache_path(fingerprint: str) -> Path | None:
    root = shared_mesh_cache_dir()
    if root is None:
        return None
    return root / f"plate-v2-{fingerprint}.npz"


def _from_surface_grid(mesh: SurfaceGrid, *, source: str, fingerprint: str) -> PlateMesh:
    xyz = np.asarray(mesh.cell_xyz, dtype=np.float64)
    xyz = xyz / np.linalg.norm(xyz, axis=1, keepdims=True)
    lon, lat = mesh.cell_lon, mesh.cell_lat
    area = cell_column(mesh.cells, "area_km2")
    from ..grid_columns import IndexRows

    regions = None
    if getattr(mesh, "face_size", None) is not None:
        rows = mesh.regions
        vertices = rows.indices if isinstance(rows, IndexRows) else np.asarray(rows)
        regions = vertices.reshape(mesh.num_cells, 4)
    offsets, neighbors = mesh_adjacency_csr(mesh)
    return PlateMesh(
        xyz=xyz,
        lon=lon,
        lat=lat,
        area_km2=area,
        offsets=offsets.astype(np.int32, copy=False),
        neighbors=neighbors.astype(np.int32, copy=False),
        num_cells=len(mesh.cells),
        source=source,
        fingerprint=fingerprint,
        face_size=getattr(mesh, "face_size", None),
        regions=regions,
    )


def generate_plate_mesh(
    num_cells: int = DEFAULT_CELLS,
    *,
    radius_km: float = DEFAULT_RADIUS_KM,
) -> PlateMesh:
    cfg = TerrainPipelineConfig(
        num_nodes=int(num_cells),
        radius_km=float(radius_km),
    )
    mesh = simulation_grid(cfg)
    fp = _fingerprint(
        num_cells=num_cells,
        radius_km=radius_km,
    )
    return _from_surface_grid(mesh, source="generated", fingerprint=fp)


def _save_cache(mesh: PlateMesh, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    with tmp.open("wb") as fh:
        np.savez_compressed(
            fh,
            xyz=mesh.xyz,
            lon=mesh.lon,
            lat=mesh.lat,
            area_km2=mesh.area_km2,
            offsets=mesh.offsets,
            neighbors=mesh.neighbors,
            num_cells=np.array(mesh.num_cells, dtype=np.int64),
            source=np.array(mesh.source),
            face_size=np.array(mesh.face_size or 0),
            grid_id=np.array(mesh.grid_id or ""),
            regions=mesh.regions if mesh.regions is not None else np.empty((0, 4), np.int32),
            fingerprint=np.array(mesh.fingerprint),
        )
    tmp.replace(path)


def _load_cache(path: Path) -> PlateMesh | None:
    try:
        with np.load(path, allow_pickle=False) as data:
            mesh = PlateMesh(
                xyz=np.asarray(data["xyz"], dtype=np.float64),
                lon=np.asarray(data["lon"], dtype=np.float64),
                lat=np.asarray(data["lat"], dtype=np.float64),
                area_km2=np.asarray(data["area_km2"], dtype=np.float64),
                offsets=np.asarray(data["offsets"], dtype=np.int32),
                neighbors=np.asarray(data["neighbors"], dtype=np.int32),
                num_cells=int(data["num_cells"]),
                source=str(data["source"]),
                fingerprint=str(data["fingerprint"]),
                face_size=int(data["face_size"]) or None if "face_size" in data else None,
                regions=data.get("regions", None),
            )
            if mesh.face_size is not None and (
                mesh.face_size <= 0
                or mesh.num_cells != 6 * mesh.face_size**2
                or mesh.regions is None
                or mesh.regions.shape != (mesh.num_cells, 4)
                or not np.all(np.diff(mesh.offsets) == 4)
                or mesh.grid_id != str(data["grid_id"])
                or mesh.xyz.shape != (mesh.num_cells, 3)
                or mesh.area_km2.shape != (mesh.num_cells,)
                or mesh.offsets.shape != (mesh.num_cells + 1,)
                or mesh.offsets[-1] != len(mesh.neighbors)
            ):
                return None
            return mesh
    except (OSError, ValueError, KeyError):
        return None


def _column_mesh(payload: dict[str, Any]) -> PlateMesh:
    """Read only inference columns. Expanding 200k full CVT objects exhausts WASM memory."""
    n = int(payload["num_cells"])
    if n < 1:
        raise ValueError("empty inference mesh")

    def column(name: str) -> np.ndarray:
        entry = payload["columns"][name]
        values = np.frombuffer(entry["data"], dtype="<f8")
        if entry["t"] != "d" or values.size != n or not np.isfinite(values).all():
            raise ValueError(f"invalid mesh column {name}")
        return values

    xyz = np.column_stack([column(axis) for axis in "xyz"])
    lengths = np.linalg.norm(xyz, axis=1)
    area = column("area_km2")
    if np.any(lengths <= 0) or np.any(area <= 0):
        raise ValueError("invalid mesh geometry")
    offsets = np.frombuffer(payload["neighbors"]["off"], dtype="<i4")
    neighbors = np.frombuffer(payload["neighbors"]["idx"], dtype="<i4")
    if (
        offsets.size != n + 1
        or offsets[0] != 0
        or offsets[-1] != neighbors.size
        or np.any(offsets[1:] <= offsets[:-1])
        or np.any(neighbors < 0)
        or np.any(neighbors >= n)
    ):
        raise ValueError("invalid mesh adjacency")
    return PlateMesh(
        xyz / lengths[:, None],
        column("lon"),
        column("lat"),
        area,
        offsets,
        neighbors,
        n,
        "provided",
        "external",
    )


def load_plate_mesh(path: Path) -> PlateMesh:
    """Load a compact plate mesh npz or a simulation grid archive."""

    path = Path(path)
    if path.suffix == ".npz":
        mesh = _load_cache(path)
        if mesh is None:
            raise ValueError(f"not a plate-inference mesh cache: {path}")
        return PlateMesh(**{**mesh.__dict__, "source": "provided"})
    if path.suffix == ".gz" or path.name.endswith(".msgpack.gz"):
        payload = decode_mesh_payload(path.read_bytes())
        if payload.get("format") == MESH_FORMAT:
            return _column_mesh(payload)
        del payload
        model = load_surface_grid(path)
        return _from_surface_grid(model, source="provided", fingerprint="external")
    raise ValueError(f"unsupported mesh file '{path}'; expected .npz or cvt_mesh.msgpack.gz")


def load_or_generate_base_mesh(
    num_cells: int = DEFAULT_CELLS,
    *,
    radius_km: float = DEFAULT_RADIUS_KM,
    force: bool = False,
    mesh_path: Path | None = None,
) -> PlateMesh:
    if mesh_path is not None:
        return load_plate_mesh(mesh_path)
    fp = _fingerprint(
        num_cells=num_cells,
        radius_km=radius_km,
    )
    cache = _cache_path(fp)
    if cache is not None and not force and cache.exists():
        mesh = _load_cache(cache)
        if (
            mesh is not None
            and mesh.fingerprint == fp
            and mesh.face_size == simulation_face_size(num_cells)
            and np.isclose(mesh.radius_km, radius_km, rtol=1e-9, atol=0)
        ):
            from dataclasses import replace

            return replace(mesh, source="cached")
    mesh = generate_plate_mesh(
        num_cells,
        radius_km=radius_km,
    )
    if cache is not None:
        _save_cache(mesh, cache)
    return mesh


def build_raster_grid(
    mesh: PlateMesh,
    width: int = FEATURE_WIDTH,
    height: int = FEATURE_HEIGHT,
) -> np.ndarray:
    """Containing cell index for every equirectangular pixel (H, W)."""

    tree = cKDTree(mesh.xyz) if mesh.face_size is None else None
    out = np.empty((height, width), dtype=np.int32)
    lon = np.linspace(-np.pi, np.pi, width, endpoint=False)
    lat = np.linspace(np.pi / 2, -np.pi / 2, height, endpoint=False)
    chunk = max(1, 262144 // width)
    for row0 in range(0, height, chunk):
        rows = min(chunk, height - row0)
        lg, lb = np.meshgrid(lon, lat[row0 : row0 + rows])
        pts = np.stack(
            [np.cos(lb) * np.cos(lg), np.sin(lb), np.cos(lb) * np.sin(lg)], axis=-1
        ).reshape(-1, 3)
        if mesh.face_size is not None:
            idx = cell_index(from_engine_xyz(pts), mesh.face_size)
        else:
            assert tree is not None
            idx = tree.query(pts, workers=1 if sys.platform == "emscripten" else -1)[1]
        out[row0 : row0 + rows] = idx.reshape(rows, width)
    return out


def sample_raster_at_cells(mesh: PlateMesh, raster: np.ndarray) -> np.ndarray:
    """Sample the same containing pixel as the heightmap importer."""
    from ..elevation_input import raster_indices

    h, w = raster.shape
    ix, iy = raster_indices(mesh.lon, mesh.lat, w, h)
    return np.asarray(raster[iy, ix])


def boundary_mask(mesh: PlateMesh, labels: np.ndarray) -> np.ndarray:
    return np.asarray(
        np.logical_or.reduceat(labels[mesh.sources] != labels[mesh.neighbors], mesh.offsets[:-1])
    )
