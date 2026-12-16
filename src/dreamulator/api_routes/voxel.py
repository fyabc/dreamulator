"""Voxel (Minecraft-style) view of a refinement-repository window.

The browser-local 3D view (G3) consumes VXC1 chunks produced by the parity-pinned
numpy dual of the shared TS voxel core (`map/voxel_numpy.py`). The manifest endpoint
prepares the window (conditioning blocks, refined elevation, climate channels and
regional hydrology) and caches the inputs under a fingerprint; chunk and overview
endpoints then encode lazily from that cache. A window with no persisted refinement
tiles answers 204 so the client falls back to its local truth raster + browser core.
"""

from __future__ import annotations

import contextlib
import gzip
import hashlib
import json
from functools import lru_cache
from pathlib import Path
from typing import Any

import numpy as np
from fastapi import APIRouter, HTTPException, Request, Response

from dreamulator.map import voxel_numpy
from dreamulator.map.prog_erosion import river_threshold_cells
from dreamulator.map.refinement_grid import (
    load_blocks_manifest,
    resolve_conditioning_dir,
    store_dir_for,
)
from dreamulator.map.refinement_store import RefinementStore
from dreamulator.map.refinement_tiers import (
    get_tier,
    make_conditioning_tile_provider,
    make_truth_tile_provider,
)
from dreamulator.map.region_hydrology import (
    compute_region_hydrology,
    conditioning_climate_sha,
    hydrology_dir_for,
    load_hydrology,
    store_hydrology,
    window_fingerprint,
)
from dreamulator.map.voxel_core import recipe_constants
from dreamulator.world_manager import WorldManager

router = APIRouter(prefix="/api/worlds", tags=["voxel"])
_manager = WorldManager()

_R = recipe_constants()
_SIDE = int(_R["format"]["chunkSide"])
_LOD_LEVELS = int(_R["format"]["lodLevels"])
_SEA = int(_R["seaLevelY"])
_FLAG_HYDROLOGY = 1
_FLAG_CLIMATE = 2
_FLAG_VEGETATION = 4
#: Server-side column cap (memory rule): a window above this is refused so the
#: client narrows the selection or drops a tier instead of OOM-ing the host.
#: 8192² columns × ~7 float32 rasters ≈ 1.9 GB peak, within half of a 32 GB host;
#: chunk encoding stays lazy so no full-window binary is ever held.
_MAX_BLOCKS = 8192
_VOXEL_SCHEMA = "voxel-manifest-v1"


def _planet_dir(world_name: str, planet_id: str, branch: str | None) -> Path:
    try:
        world_dir = _manager.world_dir(world_name)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=f"World not found: {world_name}") from exc
    maps_dir = world_dir / "branches" / branch / "maps" if branch else world_dir / "maps"
    target = maps_dir / planet_id
    if not target.is_dir():
        raise HTTPException(status_code=404, detail=f"Planet not found: {planet_id}")
    return target


def _recipe_sha() -> str:
    from dreamulator.map.voxel_core import _recipe_path

    return hashlib.sha256(_recipe_path().read_bytes()).hexdigest()[:16]


def _module_digest() -> str:
    return hashlib.sha256(Path(voxel_numpy.__file__).read_bytes()).hexdigest()[:16]


def _voxel_key(base_fp: str, seed: int, trees: bool, tall: bool) -> str:
    digest = hashlib.sha256()
    digest.update(
        f"{base_fp}|{_recipe_sha()}|{_module_digest()}|{seed}|{int(trees)}|{int(tall)}".encode()
    )
    return digest.hexdigest()[:16]


def _halo_for(beach_band: int) -> int:
    return max(beach_band + 1, 5) + 1


def _grid_dims(blocks_z: int, blocks_x: int, lod: int) -> tuple[int, int]:
    stride = 2**lod
    return max(1, blocks_z // (_SIDE * stride)), max(1, blocks_x // (_SIDE * stride))


def _window_geometry(
    lat: float, lon: float, span_km: float, span_km_y: float | None, output_m: float
) -> tuple[int, int, float, float]:
    """Native-resolution window snapped to whole chunks; isotropic pixel pitch."""
    pitch_km = output_m / 1000.0
    blocks_x = max(_SIDE, int(round(span_km / pitch_km)) // _SIDE * _SIDE)
    span_y = span_km if span_km_y is None else span_km_y
    blocks_z = max(_SIDE, int(round(span_y / pitch_km)) // _SIDE * _SIDE)
    eff_span_km = blocks_x * pitch_km
    eff_span_km_y = blocks_z * pitch_km
    return blocks_z, blocks_x, eff_span_km, eff_span_km_y


def _cache_dir(pdir: Path, tier_id: str, key: str) -> Path:
    return pdir / "refinement" / "voxel" / tier_id / key


def _gzip_response(request: Request, raw: bytes, fingerprint: str) -> Response:
    """Serve gzip bytes as application/gzip (client gunzips; no Content-Encoding)."""
    etag = f'W/"{fingerprint}-{len(raw):x}"'
    headers = {"ETag": etag, "Cache-Control": "no-cache", "X-Voxel-Fingerprint": fingerprint}
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers=headers)
    return Response(
        content=gzip.compress(raw, mtime=0), media_type="application/gzip", headers=headers
    )


@router.get("/{world_name}/maps/{planet_id}/refinement-repo/voxel-manifest")
def get_voxel_manifest(
    world_name: str,
    planet_id: str,
    lat: float,
    lon: float,
    span_km: float = 120.0,
    span_km_y: float | None = None,
    tier: str = "90m",
    profile: str = "default",
    seed: int = 42,
    trees: bool = True,
    tall: bool = False,
    branch: str | None = None,
) -> Response:
    """Prepare a voxel window and return its manifest (scalars, geometry, flags).

    Returns 204 when no persisted refinement tiles cover the window, so the client
    falls back to truth sampling + the browser voxel core.
    """
    try:
        tier_spec = get_tier(tier)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    if tier_spec.tier_id == "truth":
        return Response(status_code=204)

    pdir = _planet_dir(world_name, planet_id, branch)
    blocks_z, blocks_x, eff_span_km, eff_span_km_y = _window_geometry(
        lat, lon, span_km, span_km_y, tier_spec.output_m
    )
    if blocks_z > _MAX_BLOCKS or blocks_x > _MAX_BLOCKS:
        raise HTTPException(
            status_code=422,
            detail=f"Voxel window exceeds {_MAX_BLOCKS} blocks per side; narrow the selection",
        )
    if seed < 0 or seed >= 2**31:
        raise HTTPException(status_code=422, detail="seed must be in [0, 2^31)")

    repo_dir = store_dir_for(pdir, tier_spec.tier_id, tier_spec.coarse_km)
    if not (repo_dir / "store.json").is_file():
        return Response(status_code=204)
    store = RefinementStore.open(repo_dir)
    coverage = store.coverage_summary(tier_spec.tier_id, profile)
    if not coverage:
        return Response(status_code=204)
    # Window-level overlap before any heavy work: a window touching no persisted
    # tile falls back to the browser engine immediately.  Previously this was
    # only discovered after conditioning blocks and a full truth sampling had
    # been built (seconds to tens of seconds of wasted work per 204).
    touched = store.window_tiles(
        lat,
        lon,
        eff_span_km,
        output_px=blocks_x,
        output_px_y=blocks_z,
        span_km_y=eff_span_km_y,
    )
    if not any(
        pair in set(coverage.get(chart_id, ()))
        for chart_id, pairs in touched.items()
        for pair in pairs
    ):
        return Response(status_code=204)

    cdir = resolve_conditioning_dir(pdir, tier_spec.tier_id)
    # Warm path: a cached manifest whose window, settings, conditioning fingerprint
    # and tile count still match answers without re-querying the 17M-column window.
    tile_count = sum(len(pairs) for pairs in coverage.values())
    cond_sha = conditioning_climate_sha(cdir)
    voxel_root = pdir / "refinement" / "voxel" / tier_spec.tier_id
    if voxel_root.is_dir():
        for candidate in sorted(voxel_root.iterdir()):
            meta_path = candidate / "meta.json"
            manifest_path = candidate / "manifest.json"
            if not meta_path.is_file() or not manifest_path.is_file():
                continue
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            if (
                meta.get("lat") == lat
                and meta.get("lon") == lon
                and meta.get("span_km") == eff_span_km
                and meta.get("span_km_y") == eff_span_km_y
                and meta.get("seed") == seed
                and meta.get("trees") == trees
                and meta.get("tall") == tall
                and meta.get("profile") == profile
                and meta.get("cond_sha") == cond_sha
                and meta.get("tile_count") == tile_count
            ):
                return Response(content=manifest_path.read_bytes(), media_type="application/json")
    # Climate conditioning is optional for the voxel view: when the planet has no
    # mesh/climate inputs, biomes fall back to elevation bands (climateDriven=False)
    # rather than failing the whole window.
    with contextlib.suppress(FileNotFoundError):
        store.ensure_conditioning_blocks(
            pdir,
            lat,
            lon,
            eff_span_km,
            tier_id=tier_spec.tier_id,
            output_m=tier_spec.output_m,
            cond_dir=cdir,
            span_km_y=eff_span_km_y,
        )

    # Read-only elevation query: persisted refined tiles with in-memory truth
    # fallback, never writing fallback tiles into the store (refinement_repo pattern).
    truth_provider = make_truth_tile_provider(pdir, pixels_per_cell=store.pixels_per_cell)
    orig_put = store.put_tile

    def _noop_put(*_args: Any, **_kwargs: Any) -> Any:
        return None

    store.put_tile = _noop_put  # type: ignore[method-assign]
    try:
        res = store.query_window(
            lat,
            lon,
            eff_span_km,
            tier_id=tier_spec.tier_id,
            profile_id=profile,
            provider=truth_provider,
            output_px=blocks_x,
            output_px_y=blocks_z,
            span_km_y=eff_span_km_y,
        )
    finally:
        store.put_tile = orig_put  # type: ignore[method-assign]
    if res.tiles_hit == 0:
        return Response(status_code=204)
    elev = res.elevation_m.astype(np.float32)

    # Climate channels from the same repository window (never pollute the tile store).
    temp_c: np.ndarray | None = None
    precip_mm: np.ndarray | None = None
    if (cdir / "eq.npz").is_file() or load_blocks_manifest(cdir) is not None:
        channels: dict[str, np.ndarray] = {}
        for channel in ("temperature_sea_level_c", "precipitation_mm"):
            provider = make_conditioning_tile_provider(
                cdir,
                tier_id=tier_spec.tier_id,
                pixels_per_cell=store.pixels_per_cell,
                tile_cells=store.tile_cells,
                channel=channel,
            )
            channels[channel] = store.query_window(
                lat,
                lon,
                eff_span_km,
                tier_id=tier_spec.tier_id,
                profile_id=profile,
                provider=provider,
                output_px=blocks_x,
                output_px_y=blocks_z,
                span_km_y=eff_span_km_y,
                cache_tiles=False,
            ).elevation_m
        temp_c = channels["temperature_sea_level_c"]
        precip_mm = channels["precipitation_mm"]
    climate_driven = temp_c is not None and precip_mm is not None

    climate_sha = conditioning_climate_sha(cdir)
    base_fp = window_fingerprint(elev, lat, lon, eff_span_km, climate_sha, span_km_y=eff_span_km_y)
    key = _voxel_key(base_fp, seed, trees, tall)
    cache = _cache_dir(pdir, tier_spec.tier_id, key)
    cache.mkdir(parents=True, exist_ok=True)

    scalars = voxel_numpy.window_scalars(
        elev, blocks_z, blocks_x, span_km=eff_span_km, tall=tall, temp=temp_c
    )
    halo = _halo_for(int(scalars["beachBand"]))

    # Regional hydrology, reusing the shared per-window cache when present.
    hdir = hydrology_dir_for(pdir, tier_spec.tier_id)
    hyd = load_hydrology(hdir, base_fp)
    if hyd is None:
        hyd = compute_region_hydrology(
            elev, km_per_px=eff_span_km / blocks_x, temp_c=temp_c, precip_mm=precip_mm
        )
        store_hydrology(
            hdir,
            base_fp,
            hyd,
            meta={
                "lat": lat,
                "lon": lon,
                "span_km": eff_span_km,
                "span_km_y": eff_span_km_y,
                "tier": tier_spec.tier_id,
                "size": blocks_x,
                "size_y": blocks_z,
            },
        )
    hydrology_present = bool(hyd.channels.any() or hyd.lakes.any())
    river_onset = float(river_threshold_cells(hyd.km_per_px))

    # Uncompressed: a 17M-column window is ~480 MB of rasters and zlib would add
    # tens of seconds to the manifest; disk is cheap, the read is a memcpy.
    np.savez(
        cache / "window.npz",
        elev=elev,
        temp=temp_c if temp_c is not None else np.zeros(0, dtype=np.float32),
        precip=precip_mm if precip_mm is not None else np.zeros(0, dtype=np.float32),
        accumulation=hyd.accumulation.astype(np.float32),
        channels=hyd.channels,
        perennial=hyd.perennial,
        lakes=hyd.lakes,
        lake_level_m=hyd.lake_level_m.astype(np.float32),
    )
    flags = (
        (_FLAG_HYDROLOGY if hydrology_present else 0)
        | (_FLAG_CLIMATE if climate_driven else 0)
        | (_FLAG_VEGETATION if trees else 0)
    )
    meta = {
        "schema": _VOXEL_SCHEMA,
        "fingerprint": key,
        "base_fingerprint": base_fp,
        "tier": tier_spec.tier_id,
        "profile": profile,
        "seed": seed,
        "trees": trees,
        "tall": tall,
        "halo": halo,
        "river_onset": river_onset,
        "flags": flags,
        "scalars": scalars,
        "blocks_z": blocks_z,
        "blocks_x": blocks_x,
        "span_km": eff_span_km,
        "span_km_y": eff_span_km_y,
        "lat": lat,
        "lon": lon,
        "cond_sha": cond_sha,
        "tile_count": tile_count,
    }
    (cache / "meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")

    chunks_z = blocks_z // _SIDE
    chunks_x = blocks_x // _SIDE
    lod_grids = [list(_grid_dims(blocks_z, blocks_x, lod)) for lod in range(_LOD_LEVELS)]
    manifest = {
        "schema": _VOXEL_SCHEMA,
        "fingerprint": key,
        "vScale": scalars["vScale"],
        "maxY": scalars["maxY"],
        "seaLevelY": _SEA,
        "minY": int(_R["minY"]),
        "effSnowline": scalars["effSnowline"],
        "coniferY": scalars["coniferY"],
        "baseLandY": scalars["baseLandY"],
        "climateSnowline": scalars["climateSnowline"],
        "beachBand": scalars["beachBand"],
        "blocksX": blocks_x,
        "blocksZ": blocks_z,
        "chunksX": chunks_x,
        "chunksZ": chunks_z,
        "lodLevels": _LOD_LEVELS,
        "lodGrids": lod_grids,
        "hScaleM": scalars["hM"],
        "climateDriven": climate_driven,
        "hydrology": hydrology_present,
        "trees": trees,
        "tall": tall,
        "seed": seed,
        "window": {
            "lat": lat,
            "lon": lon,
            "spanKm": eff_span_km,
            "spanKmY": eff_span_km_y,
            "tier": tier_spec.tier_id,
        },
    }
    manifest_bytes = json.dumps(manifest).encode("utf-8")
    (cache / "manifest.json").write_bytes(manifest_bytes)
    return Response(content=manifest_bytes, media_type="application/json")


def _chunk_cache_path(cache: Path, lod: int, cz: int, cx: int) -> Path:
    return cache / "chunks" / f"l{lod}_{cz}_{cx}.gz"


def _encoded_chunk(
    cache: Path, arrays: dict[str, Any], meta: dict[str, Any], lod: int, cz: int, cx: int
) -> bytes:
    """One VXC1 chunk, disk-cached: cold encode ~40 ms, warm read ~1 ms.

    Progressive clients stream coarse chunks first, so the cache fills in visit
    order and a revisited window serves every chunk (and the overview assembled
    from them) without re-encoding.
    """
    path = _chunk_cache_path(cache, lod, cz, cx)
    if path.is_file():
        return gzip.decompress(path.read_bytes())
    temp, precip = _climate_arrays(arrays)
    raw = voxel_numpy.encode_chunk(
        arrays["elev"],
        meta["scalars"],
        cx,
        cz,
        lod=lod,
        stride=2**lod,
        halo=meta["halo"],
        seed=meta["seed"],
        river_onset=meta["river_onset"],
        flags=meta["flags"],
        trees=meta["trees"],
        temp=temp,
        precip=precip,
        hydrology=_hydrology_patch(arrays),
    )
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(gzip.compress(raw, mtime=0))
    return raw


@lru_cache(maxsize=2)
def _window_arrays_cached(
    pdir_str: str, tier_id: str, fingerprint: str
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Window rasters held in process memory: a 17M-column window is ~480 MB and
    re-reading it per chunk request would dominate progressive streaming."""
    cache = _cache_dir(Path(pdir_str), tier_id, fingerprint)
    meta = json.loads((cache / "meta.json").read_text(encoding="utf-8"))
    with np.load(cache / "window.npz") as d:
        arrays = {k: d[k] for k in d.files}
    return meta, arrays


def _load_window(
    pdir: Path, tier_id: str, fingerprint: str
) -> tuple[dict[str, Any], dict[str, Any]]:
    cache = _cache_dir(pdir, tier_id, fingerprint)
    if not (cache / "meta.json").is_file() or not (cache / "window.npz").is_file():
        raise HTTPException(
            status_code=409, detail="Voxel fingerprint not cached; re-fetch the manifest"
        )
    return _window_arrays_cached(str(pdir), tier_id, fingerprint)


def _hydrology_patch(arrays: dict[str, Any]) -> dict[str, np.ndarray] | None:
    if "accumulation" not in arrays:
        return None
    return {
        "accumulation": arrays["accumulation"],
        "channels": arrays["channels"],
        "perennial": arrays["perennial"],
        "lakes": arrays["lakes"],
        "lakeLevelM": arrays["lake_level_m"],
    }


def _climate_arrays(arrays: dict[str, Any]) -> tuple[np.ndarray | None, np.ndarray | None]:
    temp = arrays.get("temp")
    precip = arrays.get("precip")
    if temp is None or precip is None or temp.size == 0 or precip.size == 0:
        return None, None
    return temp, precip


@router.get("/{world_name}/maps/{planet_id}/refinement-repo/voxel-overview/{lod}")
def get_voxel_overview(
    world_name: str,
    planet_id: str,
    lod: int,
    fingerprint: str,
    request: Request,
    tier: str = "90m",
    branch: str | None = None,
) -> Response:
    """One LOD level's overview bundle (all chunks concatenated), gzip over HTTP."""
    if not 0 <= lod < _LOD_LEVELS:
        raise HTTPException(status_code=422, detail=f"lod must be in [0, {_LOD_LEVELS})")
    pdir = _planet_dir(world_name, planet_id, branch)
    meta, arrays = _load_window(pdir, tier, fingerprint)
    chunks_z, chunks_x = _grid_dims(meta["blocks_z"], meta["blocks_x"], lod)
    cache = _cache_dir(pdir, tier, fingerprint)
    chunks = [
        _encoded_chunk(cache, arrays, meta, lod, cz, cx)
        for cz in range(chunks_z)
        for cx in range(chunks_x)
    ]
    return _gzip_response(request, voxel_numpy.encode_overview(chunks), fingerprint)


@router.get("/{world_name}/maps/{planet_id}/refinement-repo/voxel-chunk/{lod}/{cz}/{cx}")
def get_voxel_chunk(
    world_name: str,
    planet_id: str,
    lod: int,
    cz: int,
    cx: int,
    fingerprint: str,
    request: Request,
    tier: str = "90m",
    branch: str | None = None,
) -> Response:
    """One VXC1 chunk at a LOD level, gzip over HTTP."""
    if not 0 <= lod < _LOD_LEVELS:
        raise HTTPException(status_code=422, detail=f"lod must be in [0, {_LOD_LEVELS})")
    pdir = _planet_dir(world_name, planet_id, branch)
    meta, arrays = _load_window(pdir, tier, fingerprint)
    chunks_z, chunks_x = _grid_dims(meta["blocks_z"], meta["blocks_x"], lod)
    if not (0 <= cz < chunks_z and 0 <= cx < chunks_x):
        raise HTTPException(status_code=422, detail="chunk coordinate outside the window")
    cache = _cache_dir(pdir, tier, fingerprint)
    raw = _encoded_chunk(cache, arrays, meta, lod, cz, cx)
    return _gzip_response(request, raw, fingerprint)
