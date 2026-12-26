"""Optional orbital cloud atlas. Browser and video use the same ambient shells."""

from __future__ import annotations

import hashlib
from functools import lru_cache
from pathlib import Path


@lru_cache(maxsize=32)
def _mesh_digest(path: Path, size: int, mtime_ns: int) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def atlas_path(mesh: Path, radius_km: float, *, for_write: bool = False) -> Path:
    stat = mesh.stat()
    key = _mesh_digest(mesh.resolve(), stat.st_size, stat.st_mtime_ns)
    directory = Path("exports/cloud-atlas")
    current = directory / f"v2-{key}-{radius_km:g}.png"
    previous = directory / f"v1-{key}-{radius_km:g}.png"
    if not for_write and not current.exists() and previous.exists():
        return previous
    return current


def atlas_metadata() -> dict[str, float]:
    from dreamulator.media.atmosphere_render import CIRRUS_ALTITUDE_KM, CLOUD_ALTITUDE_KM

    return {"low_km": CLOUD_ALTITUDE_KM, "cirrus_km": CIRRUS_ALTITUDE_KM}


def bake_atlas(source: Path, radius_km: float, width: int = 2048) -> Path:
    """Bake north-first low and high opacity into red and green. Blue stores wind azimuth."""
    import numpy as np
    from PIL import Image

    from dreamulator.map.export import export_cell_index_grid, load_cvt_mesh_model
    from dreamulator.media.cloud_render import ambient_cloud_layers

    target = atlas_path(source, radius_km, for_write=True)
    mesh = load_cvt_mesh_model(source)
    indices = export_cell_index_grid(mesh, width, width // 2)
    layers = ambient_cloud_layers(mesh, indices, radius_km=radius_km, seed=7)
    pixels = np.zeros((*indices.shape, 3), dtype=np.uint8)
    for channel, field in enumerate((layers.low, layers.cirrus)):
        pixels[..., channel] = np.clip(field * 255, 0, 255).astype(np.uint8)
    # Zero is reserved for atlases without a wind channel.
    pixels[..., 2] = np.rint(128 + layers.wind_angle * (127 / np.pi)).clip(1, 255)
    target.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(pixels).save(target)
    return target
