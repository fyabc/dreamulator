"""Fixed refinement tier definitions and tile providers (truth + Terrain Diffusion).

Only a small set of fixed tiers is supported:
- ``truth``: authoritative global elevation raster (no synthesis).
- ``90m``: Terrain Diffusion 90 m model (23.0 km coarse cells, 256 px/cell).
- ``30m``: Terrain Diffusion 30 m model (7.86 km coarse cells, 256 px/cell).

The default synthesis semantics are ``blend`` (preserve-and-add-detail): keep
the authoritative base elevation at wavelengths above ``preserve_wavelength_km``
and add only the high-frequency detail synthesized by TD.
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal

import numpy as np
from scipy.ndimage import gaussian_filter

from .refinement_grid import (
    RefinementChartSpec,
    _load_truth_elevation,
    _sample_bilinear,
)

if TYPE_CHECKING:
    from .refinement_store import TileProvider

RefinementMode = Literal["blend", "redraw"]


@dataclass(frozen=True)
class TierSpec:
    """Fixed resolution tier on the refinement ladder."""

    tier_id: str
    coarse_km: float
    output_m: float
    pixels_per_cell: int
    model_id: str | None
    description: str


REFINEMENT_TIERS: dict[str, TierSpec] = {
    "truth": TierSpec(
        tier_id="truth",
        coarse_km=23.0,
        output_m=89.84,
        pixels_per_cell=256,
        model_id=None,
        description="Authoritative global terrain truth (resampled without synthesis).",
    ),
    "90m": TierSpec(
        tier_id="90m",
        coarse_km=23.0,
        output_m=89.84,
        pixels_per_cell=256,
        model_id="xandergos/terrain-diffusion-90m",
        description="Terrain Diffusion 90 m fine tier.",
    ),
    "30m": TierSpec(
        tier_id="30m",
        coarse_km=7.86,
        output_m=30.71,
        pixels_per_cell=256,
        model_id="xandergos/terrain-diffusion-30m",
        description="Terrain Diffusion 30 m ultra-fine tier.",
    ),
}


def get_tier(tier_id: str) -> TierSpec:
    """Look up a fixed refinement tier by ID."""
    if tier_id not in REFINEMENT_TIERS:
        valid = ", ".join(REFINEMENT_TIERS)
        raise ValueError(f"Unknown refinement tier '{tier_id}'. Supported tiers: {valid}")
    return REFINEMENT_TIERS[tier_id]


def apply_preserve_detail(
    base_m: np.ndarray,
    synthesized_m: np.ndarray,
    *,
    pixel_m: float,
    preserve_wavelength_km: float = 10.0,
) -> np.ndarray:
    """Keep low-frequency ``base_m`` and add high-frequency detail from ``synthesized_m``."""
    sigma_px = max(1.0, (preserve_wavelength_km * 1000.0) / (2.0 * pixel_m))
    detail = synthesized_m.astype(np.float32) - gaussian_filter(
        synthesized_m.astype(np.float32), sigma=sigma_px
    )
    return np.asarray(base_m.astype(np.float32) + detail, dtype=np.float32)


def make_truth_tile_provider(planet_dir: Path, *, pixels_per_cell: int = 256) -> TileProvider:
    """Pure-Python tile provider that resamples authoritative ``terrain/truth.tif``."""
    elev_m, _, truth_sha = _load_truth_elevation(planet_dir)
    th, tw = elev_m.shape

    def provider(
        chart: RefinementChartSpec,
        tile_row: int,
        tile_col: int,
        r0_cell: int,
        c0_cell: int,
        r1_cell: int,
        c1_cell: int,
    ) -> tuple[np.ndarray, dict[str, Any]]:
        tile_px = (r1_cell - r0_cell) * pixels_per_cell
        pr, pc = np.mgrid[0:tile_px, 0:tile_px]
        cell_r = r0_cell + (pr + 0.5) / pixels_per_cell - 0.5
        cell_c = c0_cell + (pc + 0.5) / pixels_per_cell - 0.5
        lat, lon = chart.cell_to_latlon(cell_r, cell_c)
        ty = (90.0 - lat) / 180.0 * th - 0.5
        tx = (np.mod(lon + 180.0, 360.0) / 360.0) * tw - 0.5
        sampled = _sample_bilinear(elev_m, ty, tx, wrap_x=True)
        return sampled, {"tier": "truth", "algorithm": "truth-resample", "truth_sha256": truth_sha}

    return provider


_TD_TILE_WORKER = r"""
import json, sys
from pathlib import Path
import numpy as np
import torch
from terrain_diffusion.inference.world_pipeline import WorldPipeline

req = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
cond = np.load(req["chart_npz"])
elev = np.asarray(cond["elevation_m"], dtype=np.float32)
channels = {
    0: (np.sign(elev) * np.sqrt(np.abs(elev))).astype(np.float32),
    1: np.asarray(cond["temperature_sea_level_c"], dtype=np.float32),
    2: (np.asarray(cond["temperature_std_c"], dtype=np.float32) * 100.0).astype(np.float32),
    3: np.asarray(cond["precipitation_mm"], dtype=np.float32),
    4: np.asarray(cond["precipitation_cv_pct"], dtype=np.float32),
}
device = "cuda" if torch.cuda.is_available() else "cpu"
world = WorldPipeline.from_pretrained(
    req["model_id"],
    seed=int(req["seed"]),
    latents_batch_size=[1, 2, 4, 8, 16],
    torch_compile=False,
    dtype=None,
    caching_strategy="indirect",
    cache_limit=2 << 30,
)
world.to(device)
world.set_cond_snr([5.0, 1.0, 1.0, 1.0, 1.0])
world.set_periodic_conditioning_imports(channels, rebuild=False)
h5_path = Path(req["h5_path"])
h5_path.parent.mkdir(parents=True, exist_ok=True)
world.bind(hdf5_file=str(h5_path))
with world:
    out = world.get(
        int(req["i1"]), int(req["j1"]), int(req["i2"]), int(req["j2"]), with_climate=False
    )
    arr = out["elev"].detach().cpu().numpy().astype(np.float32)
np.save(req["out_npy"], arr)
"""


def make_td_tile_provider(
    planet_dir: Path,
    conditioning_dir: Path,
    cache_root: Path,
    *,
    tier_id: str = "90m",
    seed: int = 42,
    mode: RefinementMode = "blend",
    preserve_wavelength_km: float = 10.0,
    td_repo: Path | None = None,
) -> TileProvider:
    """Create a TD subprocess tile provider backed by per-chart HDF5 caches."""
    tier = get_tier(tier_id)
    if tier.model_id is None:
        return make_truth_tile_provider(planet_dir, pixels_per_cell=tier.pixels_per_cell)

    from dreamulator.media.terrain_refine import search_td_checkout

    repo = td_repo if td_repo is not None else search_td_checkout([Path.cwd()])
    if repo is None:
        raise FileNotFoundError(
            "terrain-diffusion checkout not found; pass --td or install terrain-diffusion."
        )
    py_exe = (
        repo / ".venv" / "Scripts" / "python.exe"
        if sys.platform == "win32"
        else repo / ".venv" / "bin" / "python"
    )
    if not py_exe.is_file():
        raise FileNotFoundError(f"terrain-diffusion venv python not found: {py_exe}")

    truth_provider = (
        make_truth_tile_provider(planet_dir, pixels_per_cell=tier.pixels_per_cell)
        if mode == "blend"
        else None
    )

    def provider(
        chart: RefinementChartSpec,
        tile_row: int,
        tile_col: int,
        r0_cell: int,
        c0_cell: int,
        r1_cell: int,
        c1_cell: int,
    ) -> tuple[np.ndarray, dict[str, Any]]:
        ppc = tier.pixels_per_cell
        sigma_px = max(1.0, (preserve_wavelength_km * 1000.0) / (2.0 * tier.output_m))
        halo_px = int(np.ceil(3.0 * sigma_px)) if truth_provider is not None else 0
        chart_npz = conditioning_dir / f"{chart.chart_id}.npz"
        h5_path = cache_root / f"{chart.chart_id}.h5"
        with tempfile.TemporaryDirectory(prefix="dreamulator-td-tile-") as tmp:
            tmp_dir = Path(tmp)
            req_path = tmp_dir / "req.json"
            out_npy = tmp_dir / "tile.npy"
            req_path.write_text(
                json.dumps(
                    {
                        "model_id": tier.model_id,
                        "seed": seed,
                        "chart_npz": str(chart_npz.resolve()),
                        "h5_path": str(h5_path.resolve()),
                        "i1": r0_cell * ppc - halo_px,
                        "j1": c0_cell * ppc - halo_px,
                        "i2": r1_cell * ppc + halo_px,
                        "j2": c1_cell * ppc + halo_px,
                        "out_npy": str(out_npy),
                    }
                ),
                encoding="utf-8",
            )
            env_py = str(repo.resolve())
            subprocess.run(
                [str(py_exe), "-c", _TD_TILE_WORKER, str(req_path)],
                cwd=env_py,
                check=True,
            )
            td_halo = np.load(out_npy).astype(np.float32)

        if truth_provider is not None:
            base_arr, _ = truth_provider(
                chart, tile_row, tile_col, r0_cell, c0_cell, r1_cell, c1_cell
            )
            detail_halo = td_halo - gaussian_filter(td_halo, sigma=sigma_px)
            detail = detail_halo[halo_px:-halo_px, halo_px:-halo_px]
            final_arr = np.asarray(base_arr.astype(np.float32) + detail, dtype=np.float32)
        else:
            final_arr = td_halo

        return final_arr, {
            "tier": tier.tier_id,
            "model_id": tier.model_id,
            "seed": seed,
            "mode": mode,
            "preserve_wavelength_km": preserve_wavelength_km if mode == "blend" else None,
        }

    return provider
