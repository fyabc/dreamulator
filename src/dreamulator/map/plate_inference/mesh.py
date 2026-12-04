"""Base mesh generation, compact serialization, and raster sampling."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import TYPE_CHECKING

import numpy as np
from scipy.spatial import cKDTree

from dreamulator.map.cvt_mesh import generate_cvt_mesh
from dreamulator.map.export import load_cvt_mesh_model
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.map.plate_generator import mesh_adjacency_csr
from dreamulator.map.terrain_cache import shared_mesh_cache_dir

from .types import PlateMesh

if TYPE_CHECKING:
    from dreamulator.map.models import CVTMesh

DEFAULT_CELLS = 200_000
DEFAULT_SEED = 42
DEFAULT_JITTER = 0.3
DEFAULT_LLOYD = 8
DEFAULT_RADIUS_KM = 6371.0
FEATURE_WIDTH = 4096
FEATURE_HEIGHT = 2048


def _fingerprint(
    *,
    num_cells: int,
    jitter_sigma: float,
    lloyd_iterations: int,
    seed: int,
    radius_km: float,
) -> str:
    payload = {
        "num_cells": int(num_cells),
        "jitter_sigma": float(jitter_sigma),
        "lloyd_iterations": int(lloyd_iterations),
        "seed": int(seed),
        "radius_km": float(radius_km),
    }
    return hashlib.sha256(json.dumps(payload, sort_keys=True).encode("utf-8")).hexdigest()[:16]


def _cache_path(fingerprint: str) -> Path | None:
    root = shared_mesh_cache_dir()
    if root is None:
        return None
    return root / f"plate-v1-{fingerprint}.npz"


def _from_cvt_mesh(mesh: CVTMesh, *, source: str, fingerprint: str) -> PlateMesh:
    xyz = np.asarray(mesh.cell_xyz, dtype=np.float64)
    xyz = xyz / np.linalg.norm(xyz, axis=1, keepdims=True)
    lon = np.array([c.lon for c in mesh.cells], dtype=np.float64)
    lat = np.array([c.lat for c in mesh.cells], dtype=np.float64)
    area = np.array([c.area_km2 for c in mesh.cells], dtype=np.float64)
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
    )


def generate_plate_mesh(
    num_cells: int = DEFAULT_CELLS,
    *,
    seed: int = DEFAULT_SEED,
    jitter_sigma: float = DEFAULT_JITTER,
    lloyd_iterations: int = DEFAULT_LLOYD,
    radius_km: float = DEFAULT_RADIUS_KM,
) -> PlateMesh:
    cfg = TerrainPipelineConfig(
        seed=int(seed),
        num_nodes=int(num_cells),
        jitter_sigma=float(jitter_sigma),
        lloyd_iterations=int(lloyd_iterations),
        radius_km=float(radius_km),
    )
    mesh = generate_cvt_mesh(cfg)
    fp = _fingerprint(
        num_cells=num_cells,
        jitter_sigma=jitter_sigma,
        lloyd_iterations=lloyd_iterations,
        seed=seed,
        radius_km=radius_km,
    )
    return _from_cvt_mesh(mesh, source="generated", fingerprint=fp)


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
            fingerprint=np.array(mesh.fingerprint),
        )
    tmp.replace(path)


def _load_cache(path: Path) -> PlateMesh | None:
    try:
        with np.load(path, allow_pickle=False) as data:
            return PlateMesh(
                xyz=np.asarray(data["xyz"], dtype=np.float64),
                lon=np.asarray(data["lon"], dtype=np.float64),
                lat=np.asarray(data["lat"], dtype=np.float64),
                area_km2=np.asarray(data["area_km2"], dtype=np.float64),
                offsets=np.asarray(data["offsets"], dtype=np.int32),
                neighbors=np.asarray(data["neighbors"], dtype=np.int32),
                num_cells=int(data["num_cells"]),
                source=str(data["source"]),
                fingerprint=str(data["fingerprint"]),
            )
    except (OSError, ValueError, KeyError):
        return None


def load_plate_mesh(path: Path) -> PlateMesh:
    """Load a compact plate mesh npz or a canonical CVT mesh file."""

    path = Path(path)
    if path.suffix == ".npz":
        mesh = _load_cache(path)
        if mesh is None:
            raise ValueError(f"not a plate-inference mesh cache: {path}")
        return PlateMesh(**{**mesh.__dict__, "source": "provided"})
    if path.suffix == ".gz" or path.name.endswith(".msgpack.gz"):
        model = load_cvt_mesh_model(path)
        return _from_cvt_mesh(model, source="provided", fingerprint="external")
    raise ValueError(f"unsupported mesh file '{path}'; expected .npz or cvt_mesh.msgpack.gz")


def load_or_generate_base_mesh(
    num_cells: int = DEFAULT_CELLS,
    *,
    seed: int = DEFAULT_SEED,
    jitter_sigma: float = DEFAULT_JITTER,
    lloyd_iterations: int = DEFAULT_LLOYD,
    radius_km: float = DEFAULT_RADIUS_KM,
    force: bool = False,
    mesh_path: Path | None = None,
) -> PlateMesh:
    if mesh_path is not None:
        return load_plate_mesh(mesh_path)
    fp = _fingerprint(
        num_cells=num_cells,
        jitter_sigma=jitter_sigma,
        lloyd_iterations=lloyd_iterations,
        seed=seed,
        radius_km=radius_km,
    )
    cache = _cache_path(fp)
    if cache is not None and not force and cache.exists():
        mesh = _load_cache(cache)
        if mesh is not None:
            return PlateMesh(**{**mesh.__dict__, "source": "cached"})
    mesh = generate_plate_mesh(
        num_cells,
        seed=seed,
        jitter_sigma=jitter_sigma,
        lloyd_iterations=lloyd_iterations,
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
    """Nearest-cell index for every equirectangular pixel (H, W)."""

    tree = cKDTree(mesh.xyz)
    out = np.empty((height, width), dtype=np.int32)
    lon = np.linspace(-np.pi, np.pi, width, endpoint=False)
    lat = np.linspace(np.pi / 2, -np.pi / 2, height, endpoint=False)
    chunk = 256
    for row0 in range(0, height, chunk):
        rows = min(chunk, height - row0)
        lg, lb = np.meshgrid(lon, lat[row0 : row0 + rows])
        pts = np.stack(
            [np.cos(lb) * np.cos(lg), np.sin(lb), np.cos(lb) * np.sin(lg)], axis=-1
        ).reshape(-1, 3)
        out[row0 : row0 + rows] = tree.query(pts, workers=-1)[1].reshape(rows, width)
    return out


def sample_raster_at_cells(mesh: PlateMesh, raster: np.ndarray) -> np.ndarray:
    """Nearest-pixel sample of a 2-D equirectangular raster at mesh cells."""

    h, w = raster.shape
    ix = np.clip(((mesh.lon + 180.0) / 360.0 * w).astype(np.int64), 0, w - 1)
    iy = np.clip(((90.0 - mesh.lat) / 180.0 * h).astype(np.int64), 0, h - 1)
    return np.asarray(raster[iy, ix])


def boundary_mask(mesh: PlateMesh, labels: np.ndarray) -> np.ndarray:
    out = np.zeros(mesh.num_cells, dtype=bool)
    off, nbr = mesh.offsets, mesh.neighbors
    for i in range(mesh.num_cells):
        for k in range(off[i], off[i + 1]):
            if labels[nbr[k]] != labels[i]:
                out[i] = True
                break
    return out
