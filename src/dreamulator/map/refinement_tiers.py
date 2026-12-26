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

import contextlib
import json
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal

import numpy as np
from scipy.ndimage import gaussian_filter

from .refinement_grid import (
    RefinementChartSpec,
    _load_truth_elevation,
    _sample_bilinear,
    load_blocks_manifest,
)
from .td_core import recipe_constants

if TYPE_CHECKING:
    from collections.abc import Callable

    from .refinement_store import TileProvider

RefinementMode = Literal["blend", "redraw"]

#: Output-pixel halo requested around each redraw tile; decoder/base edge
#: padding artifacts stay inside it and are cropped away (seam-free borders).
REDRAW_HALO_PX = int(recipe_constants()["redrawHaloPixels"])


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
    """Keep low-frequency ``base_m`` and add high-frequency detail from ``synthesized_m``.

    The detail fades out over open water: the model's sea texture is noise, and
    adding it unmasked sprinkles islets over ocean the base maps as sea.
    """
    sigma_px = max(1.0, (preserve_wavelength_km * 1000.0) / (2.0 * pixel_m))
    detail = synthesized_m.astype(np.float32) - gaussian_filter(
        synthesized_m.astype(np.float32), sigma=sigma_px
    )
    masked = detail * ocean_detail_mask(base_m, sigma_px)
    return np.asarray(base_m.astype(np.float32) + masked, dtype=np.float32)


def ocean_detail_mask(base_m: np.ndarray, sigma_px: float) -> np.ndarray:
    """Weight of synthesized detail: full on land, fading to zero over open water."""
    land = np.clip(base_m.astype(np.float32) / 2.0 + 0.5, 0.0, 1.0)
    return np.asarray(gaussian_filter(land, sigma=max(0.5, sigma_px / 32.0)), dtype=np.float32)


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
progress_path = req.get("progress_path")
counts = {"coarse": 0, "base": 0, "decoder": 0}


def report(stage, step):
    if progress_path:
        Path(progress_path).write_text(json.dumps({"stage": stage, "step": step}), encoding="utf-8")


cond = np.load(req["chart_npz"])
elev = np.asarray(cond["elevation_m"], dtype=np.float32)
channels = {
    # Channel 0 stays in metres: WorldPipeline applies sign*sqrt itself when
    # feeding the coarse U-Net, so pre-transforming here would double it.
    0: elev,
    1: np.asarray(cond["temperature_sea_level_c"], dtype=np.float32),
    2: (np.asarray(cond["temperature_std_c"], dtype=np.float32) * 100.0).astype(np.float32),
    3: np.asarray(cond["precipitation_mm"], dtype=np.float32),
    4: np.asarray(cond["precipitation_cv_pct"], dtype=np.float32),
}
block_origin = req.get("block_origin")
device = "cuda" if torch.cuda.is_available() else "cpu"
report("load", 0)
model = req["model_id"]
if req.get("model_revision"):
    from huggingface_hub import hf_hub_download
    revision = req["model_revision"]
    config = hf_hub_download(model, "config.json", revision=revision)
    for component in ("coarse_model", "base_model", "decoder_model"):
        for asset in ("config.json", "diffusion_pytorch_model.safetensors"):
            hf_hub_download(model, f"{component}/{asset}", revision=revision)
    model = str(Path(config).parent)
world = WorldPipeline.from_pretrained(
    model,
    seed=int(req["seed"]),
    latents_batch_size=[1, 2, 4, 8, 16],
    torch_compile=False,
    dtype=None,
    caching_strategy="indirect",
    cache_limit=2 << 30,
)
world.to(device)
# Upstream mixes cos(atan(snr))*conditioning + sin(atan(snr))*noise: SMALLER snr
# means STRONGER conditioning. The value comes from the canvas chain's
# DEFAULT_GENERATION (single calibration source); a large elevation snr here
# lets the model ignore the coast and generate synthetic mountains.
world.set_cond_snr(req["cond_snr"])
report("conditioning", 0)
pad = int(req["edge_padding_cells"])
defaults = {int(k): v for k, v in req["cond_defaults"].items()}
if req.get("import_scope") == "chart":
    # Redraw: import the WHOLE chart edge-padded so every run sees identical
    # true conditioning on overlapping coarse cells; with the globally keyed
    # noise this makes independent per-tile runs agree at shared boundaries
    # (block-scoped imports truncate the context and leave seam lines).
    for channel, values in channels.items():
        world.set_custom_conditioning_import(
            channel, np.pad(values, pad, mode="edge"),
            origin_i=-pad, origin_j=-pad,
            default_value=defaults[channel], periodic=False, rebuild=False,
        )
elif block_origin is None:
    world.set_periodic_conditioning_imports(channels, rebuild=False)
else:
    # Blend: block footprint + edge pad (detail is faded over the truth base).
    for channel, values in channels.items():
        world.set_custom_conditioning_import(
            channel, np.pad(values, pad, mode="edge"),
            origin_i=int(block_origin[0]) - pad, origin_j=int(block_origin[1]) - pad,
            default_value=defaults[channel], periodic=False, rebuild=False,
        )
h5_path = Path(req["h5_path"])
h5_path.parent.mkdir(parents=True, exist_ok=True)
world.bind(hdf5_file=str(h5_path))
stages = (("coarse", "coarse_model"), ("base", "base_model"), ("decoder", "decoder_model"))
for name, attribute in stages:
    model = getattr(world, attribute)
    original = model.forward

    def wrapped(*args, _name=name, _original=original, **kwargs):
        counts[_name] += 1
        report(_name, counts[_name])
        return _original(*args, **kwargs)

    model.forward = wrapped
with world:
    out = world.get(
        int(req["i1"]), int(req["j1"]), int(req["i2"]), int(req["j2"]), with_climate=False
    )
    arr = out["elev"].detach().cpu().numpy().astype(np.float32)
np.save(req["out_npy"], arr)
"""


def make_conditioning_tile_provider(
    conditioning_dir: Path,
    *,
    tier_id: str,
    pixels_per_cell: int,
    tile_cells: int,
    channel: str = "elevation_m",
) -> TileProvider:
    """Read prepared conditioning channels as tiles, for previewing the input field."""
    from .refinement_grid import conditioning_block_path, fingerprint_matches

    get_tier(tier_id)
    manifest = load_blocks_manifest(conditioning_dir)
    global_manifest = conditioning_dir / "conditioning.json"
    if manifest is not None and (
        int(manifest["tile_cells"]) != tile_cells
        or global_manifest.is_file()
        and not fingerprint_matches(
            manifest, json.loads(global_manifest.read_text(encoding="utf-8"))
        )
    ):
        manifest = None
    halo = int(manifest["halo_cells"]) if manifest else 0
    prepared = {
        chart: {tuple(pair) for pair in pairs}
        for chart, pairs in (manifest or {}).get("blocks", {}).items()
    }
    charts: dict[str, np.ndarray] = {}

    def provider(
        chart: RefinementChartSpec,
        tile_row: int,
        tile_col: int,
        r0_cell: int,
        c0_cell: int,
        r1_cell: int,
        c1_cell: int,
    ) -> tuple[np.ndarray, dict[str, Any]]:
        block = conditioning_block_path(conditioning_dir, chart.chart_id, tile_row, tile_col)
        if (tile_row, tile_col) in prepared.get(chart.chart_id, ()) and block.is_file():
            with np.load(block) as data:
                cells = np.asarray(data[channel], dtype=np.float32)[
                    halo : halo + (r1_cell - r0_cell), halo : halo + (c1_cell - c0_cell)
                ]
            source = "conditioning-block"
        else:
            if chart.chart_id not in charts:
                with np.load(conditioning_dir / f"{chart.chart_id}.npz") as data:
                    charts[chart.chart_id] = np.asarray(data[channel], dtype=np.float32)
            cells = charts[chart.chart_id][r0_cell:r1_cell, c0_cell:c1_cell]
            source = "conditioning-chart"
        out = np.repeat(np.repeat(cells, pixels_per_cell, axis=0), pixels_per_cell, axis=1)
        return out, {"source": source, "tier": tier_id}

    return provider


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
    model_revision: str | None = None,
    on_sub: Callable[[dict[str, Any]], None] | None = None,
    conditioning_fingerprint: dict[str, Any] | None = None,
) -> TileProvider:
    """Create a TD subprocess tile provider backed by per-chart HDF5 caches.

    ``on_sub`` receives the tile worker's intra-tile progress (model load,
    conditioning import, then per-stage inference call counts).
    """
    tier = get_tier(tier_id)
    if tier.model_id is None:
        return make_truth_tile_provider(planet_dir, pixels_per_cell=tier.pixels_per_cell)

    from dreamulator.map.td_canvas_build import DEFAULT_GENERATION
    from dreamulator.map.td_canvas_worker import CHANNELS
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
    blocks_manifest = load_blocks_manifest(conditioning_dir)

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
        # Redraw requests a halo beyond the tile so decoder/base box-edge
        # padding artifacts land in the discarded halo, not on the tile border
        # (seam lines); blend uses its preserve-wavelength halo instead.
        halo_px = int(np.ceil(3.0 * sigma_px)) if truth_provider is not None else REDRAW_HALO_PX
        chart_npz = conditioning_dir / f"{chart.chart_id}.npz"
        block_npz = conditioning_dir / chart.chart_id / f"r{tile_row:04d}_c{tile_col:04d}.npz"
        block_origin: tuple[int, int] | None = None
        # Redraw imports the whole chart (seam-free across independent runs);
        # blend keeps the block footprint for its halo'd detail extraction.
        import_scope = "chart" if truth_provider is None else "block"
        if import_scope == "block" and block_npz.is_file() and blocks_manifest is not None:
            block_halo_px = int(blocks_manifest["halo_cells"]) * ppc
            if halo_px <= block_halo_px:
                chart_npz = block_npz
                halo_cells = int(blocks_manifest["halo_cells"])
                block_origin = (r0_cell - halo_cells, c0_cell - halo_cells)
        # Per-tile cache file: the indirect HDF5 cache keys the coarse field by
        # chart+seed+params, NOT by conditioning content, so a per-chart file
        # leaks one window's import footprint (edge-replicated constants) into
        # every later window on the same chart.
        # Cache key includes scope+halo: the indirect cache ignores conditioning
        # content and box size, so changing either must not reuse stale fields.
        h5_path = cache_root / (
            f"{chart.chart_id}_r{tile_row:04d}_c{tile_col:04d}_{import_scope}_h{halo_px}.h5"
        )
        with tempfile.TemporaryDirectory(prefix="dreamulator-td-tile-") as tmp:
            tmp_dir = Path(tmp)
            req_path = tmp_dir / "req.json"
            out_npy = tmp_dir / "tile.npy"
            sub_path = tmp_dir / "progress.json"
            req_path.write_text(
                json.dumps(
                    {
                        "model_id": tier.model_id,
                        "model_revision": model_revision,
                        "seed": seed,
                        "cond_snr": list(DEFAULT_GENERATION["cond_snr"]),
                        "edge_padding_cells": int(DEFAULT_GENERATION["edge_padding_cells"]),
                        "cond_defaults": {str(ch): default for _, ch, _, default in CHANNELS},
                        "import_scope": import_scope,
                        "block_origin": list(block_origin) if block_origin is not None else None,
                        "chart_npz": str(chart_npz.resolve()),
                        "h5_path": str(h5_path.resolve()),
                        "i1": r0_cell * ppc - halo_px,
                        "j1": c0_cell * ppc - halo_px,
                        "i2": r1_cell * ppc + halo_px,
                        "j2": c1_cell * ppc + halo_px,
                        "out_npy": str(out_npy),
                        "progress_path": str(sub_path),
                    }
                ),
                encoding="utf-8",
            )
            env_py = str(repo.resolve())
            with subprocess.Popen(
                [str(py_exe), "-c", _TD_TILE_WORKER, str(req_path)],
                cwd=env_py,
                stdout=sys.stderr if model_revision else None,
            ) as process:
                while process.poll() is None:
                    if on_sub is not None and sub_path.is_file():
                        with contextlib.suppress(ValueError, OSError):
                            on_sub(json.loads(sub_path.read_text(encoding="utf-8")))
                    time.sleep(0.5)
                if process.returncode:
                    raise subprocess.CalledProcessError(process.returncode, py_exe)
            td_halo = np.load(out_npy).astype(np.float32)

        if truth_provider is not None:
            base_arr, _ = truth_provider(
                chart, tile_row, tile_col, r0_cell, c0_cell, r1_cell, c1_cell
            )
            detail_halo = td_halo - gaussian_filter(td_halo, sigma=sigma_px)
            detail = detail_halo[halo_px:-halo_px, halo_px:-halo_px]
            final_arr = np.asarray(
                base_arr.astype(np.float32) + detail * ocean_detail_mask(base_arr, sigma_px),
                dtype=np.float32,
            )
        else:
            final_arr = td_halo[halo_px:-halo_px, halo_px:-halo_px] if halo_px else td_halo

        provenance: dict[str, Any] = {
            "tier": tier.tier_id,
            "model_id": tier.model_id,
            "seed": seed,
            "mode": mode,
            "preserve_wavelength_km": preserve_wavelength_km if mode == "blend" else None,
        }
        if conditioning_fingerprint is not None:
            provenance["conditioning_fingerprint"] = dict(conditioning_fingerprint)
        if model_revision:
            provenance["model_revision"] = model_revision
        return final_arr, provenance

    return provider
