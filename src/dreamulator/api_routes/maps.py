"""Map API routes — REST endpoints for planet map data."""

from __future__ import annotations

import json
from functools import lru_cache
from io import BytesIO
from typing import TYPE_CHECKING, Any

from fastapi import APIRouter, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel, Field

from dreamulator.world_manager import WorldManager

from ..map.cube_display import cube_packet, display_source
from ..map.heightmap_import import GLOBAL_HEIGHTMAP_MAX_MIB, install_heightmap, validate_heightmap
from ..map.koppen_product import resolve_koppen_product
from ..map.manager import MapManager
from ..map.published_terrain import published_terrain, published_windows

if TYPE_CHECKING:
    from pathlib import Path

    from dreamulator.map.importer import MetricImport
    from dreamulator.map.models import (
        ElevationMapping,
        MapMetadata,
    )

router = APIRouter(prefix="/api/worlds", tags=["maps"])
#: Routes that do not belong to one world (the import preview runs before a world exists).
preview_router = APIRouter(prefix="/api", tags=["maps"])
_manager = WorldManager()


# ---------------------------------------------------------------------------
# Request / response models
# ---------------------------------------------------------------------------


class GenerateRequest(BaseModel):
    """Request body for procedural terrain generation (CVT pipeline)."""

    seed: int | None = Field(default=None, description="RNG seed (world seed if omitted)")
    num_nodes: int = Field(default=100_000, ge=100, le=1_000_000)
    num_plates: int = Field(default=20, ge=1, le=100)
    jitter_sigma: float = Field(default=0.3, ge=0, le=2.0)
    lloyd_iterations: int = Field(default=8, ge=0, le=30)
    export_width: int = Field(default=4096, ge=256, le=8192)
    export_height: int = Field(default=2048, ge=128, le=4096)


class MapListResponse(BaseModel):
    ok: bool = True
    data: list[str]


class TerrainWaterQuery(BaseModel, extra="forbid", allow_inf_nan=False):
    parent: str = Field(pattern=r"^[0-9a-f]{64}$")
    revision: str = Field(pattern=r"^[0-9a-f]{64}$")
    lat: float
    lon: float
    radius_km: float
    max_spacing_m: float
    kinds: list[str]
    allow_fallback: bool = Field(default=False, strict=True)


# ---------------------------------------------------------------------------
# Helper
# ---------------------------------------------------------------------------


def _get_map_manager(world_name: str, branch: str | None = None) -> MapManager:
    """Create a MapManager for the given world/branch."""
    try:
        world_dir = _manager.world_dir(world_name)
    except FileNotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e)) from e
    return MapManager(world_dir, branch)


def _weak_etag(path: Path) -> str:
    """Weak ETag from size + mtime.

    The large map artifacts are deterministic build outputs — a stat-based
    validator is exact for them and avoids hashing tens of MB per request.
    """
    stat = path.stat()
    return f'W/"{stat.st_size:x}-{stat.st_mtime_ns:x}"'


def _file_response(
    request: Request,
    path: Path,
    media_type: str,
    extra_headers: dict[str, str] | None = None,
) -> Response:
    """Stream *path* with ETag revalidation (``If-None-Match`` → 304).

    ``Cache-Control: no-cache`` makes the browser revalidate once per load —
    unchanged files answer 304 with zero body, so page revisits stop
    re-transferring ~60 MB of mesh/elevation/climate data. The 304 check
    runs before the file is read, short-circuiting disk I/O as well.
    """
    etag = _weak_etag(path)
    headers = {"ETag": etag, "Cache-Control": "no-cache"}
    if extra_headers:
        headers.update(extra_headers)
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers=headers)
    return Response(content=path.read_bytes(), media_type=media_type, headers=headers)


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------


@router.get("/{world_name}/maps", response_model=MapListResponse)
def list_map_planets(
    world_name: str,
    branch: str | None = None,
) -> MapListResponse:
    """List planet IDs that have map data."""
    mgr = _get_map_manager(world_name, branch)
    return MapListResponse(data=mgr.list_planets_with_maps())


def _cloud_atlas(manager: MapManager, planet_id: str, meta: dict[str, Any]) -> Path | None:
    from dreamulator.map.export import find_mesh_file
    from dreamulator.media.cloud_atlas import atlas_path

    for directory in manager.map_overlay_dirs(planet_id):
        if mesh := find_mesh_file(directory):
            path = atlas_path(mesh, float(meta.get("radius_km") or 6371))
            return path if path.is_file() else None
    return None


@router.get("/{world_name}/maps/{planet_id}/cloud-atlas.png")
def get_cloud_atlas(
    world_name: str, planet_id: str, request: Request, branch: str | None = None
) -> Response:
    """Stream the optional baked opacity shells without generating weather on request."""
    mgr = _get_map_manager(world_name, branch)
    meta = mgr.get_map_metadata_result(planet_id)
    atlas = _cloud_atlas(mgr, planet_id, meta) if meta else None
    if atlas is None:
        raise HTTPException(status_code=404, detail="No cloud atlas for this mesh")
    return _file_response(request, atlas, "image/png")


@router.get("/{world_name}/maps/{planet_id}/meta")
def get_map_meta(
    world_name: str,
    planet_id: str,
    branch: str | None = None,
) -> dict[str, Any]:
    """Get map metadata for a planet."""
    mgr = _get_map_manager(world_name, branch)
    meta = mgr.get_map_metadata_result(planet_id)
    if meta is None:
        raise HTTPException(status_code=404, detail=f"No map metadata for '{planet_id}'")
    if _cloud_atlas(mgr, planet_id, meta):
        from dreamulator.media.cloud_atlas import atlas_metadata

        meta["cloud_atlas"] = atlas_metadata()
    meta["koppen"], _ = resolve_koppen_product(mgr.map_overlay_dirs(planet_id))
    from ..map.published_terrain import overview_revision

    scope = mgr.world_dir / "branches" / mgr.branch if mgr.branch else mgr.world_dir
    if cube := display_source(mgr.map_overlay_dirs(planet_id), meta):
        meta["cube_terrain"] = cube.source
    if revision := overview_revision(scope / "maps" / planet_id):
        meta["water_overview"] = revision
    if terrain := published_terrain(mgr, planet_id):
        meta["native_refinement"] = terrain.metadata
    return meta


@router.post("/{world_name}/maps/{planet_id}/terrain-pyramid/site")
def query_terrain_water_site(
    world_name: str, planet_id: str, body: TerrainWaterQuery, branch: str | None = None
) -> dict[str, Any]:
    """Query the pinned published coverage, including neighbours outside the display crop."""
    from ..map.water_snapshot import query_published_site

    manager = _get_map_manager(world_name, branch)
    asset = f"windows/{body.revision}.json"
    payload = published_windows(manager, planet_id, asset=asset).get(asset)
    try:
        return query_published_site(
            payload,
            planet_id,
            body.revision,
            body.parent,
            body.model_dump(exclude={"parent", "revision"}),
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.get("/{world_name}/maps/{planet_id}/terrain-pyramid/{asset:path}")
def get_published_terrain(
    world_name: str, planet_id: str, asset: str, branch: str | None = None
) -> Response:
    """Serve the same manifest and immutable elevation bytes as the static export."""
    manager = _get_map_manager(world_name, branch)
    if asset.startswith("preview/"):
        from ..map.terrain_preview import published_preview

        path = published_preview(manager, planet_id).get(asset)
        if path is None:
            raise HTTPException(status_code=404, detail="No complete current terrain preview")
        return FileResponse(
            path,
            media_type="application/octet-stream" if asset.endswith(".f32") else "application/json",
            headers={"Cache-Control": "no-cache"},
        )
    if asset == "sheets/index.json":
        from fastapi.responses import JSONResponse

        from ..map.published_terrain import region_candidates

        candidates = region_candidates(manager, planet_id)
        if candidates is None:
            return Response(status_code=204)
        return JSONResponse(candidates, headers={"Cache-Control": "no-cache"})
    if asset.startswith("overview/") and asset.endswith(".msgpack"):
        from ..map.region_sheet import region_overview

        parent = asset.removeprefix("overview/").removesuffix(".msgpack")
        try:
            packet = region_overview(manager, planet_id, parent)
        except (OSError, KeyError, ValueError) as exc:
            raise HTTPException(404, detail="No current regional overview") from exc
        return Response(
            packet, media_type="application/gzip", headers={"Cache-Control": "no-cache"}
        )
    if asset.startswith(("sheets/", "flights/", "ground/")) and asset.endswith(".msgpack"):
        from ..map.region_sheet import has_ground, region_ground, region_sheet

        digest = asset.split("/", 1)[1].removesuffix(".msgpack")
        tier = None
        if asset.startswith("ground/") and "." in digest:
            digest, tier = digest.split(".", 1)
        if len(digest) != 64:
            raise HTTPException(status_code=404, detail="Invalid regional sheet key")
        key = f"windows/{digest}.json"
        cut = published_windows(manager, planet_id, asset=key).get(key)
        if cut is None:
            raise HTTPException(status_code=404, detail="No current regional sheet")
        if asset.startswith("ground/"):
            if not has_ground(json.loads(cut)):
                raise HTTPException(404, detail="No joint terrain")
            try:
                packet = region_ground(manager, cut, digest, tier=tier)
            except ValueError as exc:
                raise HTTPException(404, detail="No matching display tier") from exc
        else:
            packet = region_sheet(
                cut, digest, flight=manager if asset.startswith("flights/") else None
            )
        return Response(
            packet,
            media_type="application/msgpack",
            headers={"Cache-Control": "no-cache"},
        )
    if asset.startswith("windows/"):
        payload = published_windows(manager, planet_id, asset=asset).get(asset)
        if payload is None:
            raise HTTPException(status_code=404, detail="No current published terrain/water window")
        return Response(
            payload, media_type="application/json", headers={"Cache-Control": "no-cache"}
        )
    terrain = published_terrain(manager, planet_id)
    if terrain is None:
        raise HTTPException(status_code=404, detail="No published terrain pyramid")
    if asset == "native.json":
        return Response(
            terrain.manifest,
            media_type="application/json",
            headers={"Cache-Control": "no-cache", "ETag": f'"{terrain.revision}"'},
        )
    if asset not in terrain.assets:
        raise HTTPException(status_code=404, detail="Unknown terrain asset")
    return FileResponse(
        terrain.root / asset,
        media_type="application/octet-stream" if asset.endswith(".f32") else "application/json",
        headers={"Cache-Control": "public, max-age=31536000, immutable"},
    )


@router.get("/{world_name}/maps/{planet_id}/koppen-observed")
def get_observed_koppen(
    world_name: str,
    planet_id: str,
    request: Request,
    branch: str | None = None,
) -> Response:
    mgr = _get_map_manager(world_name, branch)
    _, raster = resolve_koppen_product(mgr.map_overlay_dirs(planet_id))
    if raster is None:
        raise HTTPException(status_code=404, detail=f"No observed Köppen raster for '{planet_id}'")
    return _file_response(request, raster, "application/gzip")


@router.get("/{world_name}/maps/{planet_id}/elevation")
def get_elevation(
    world_name: str,
    planet_id: str,
    request: Request,
    branch: str | None = None,
    preview: bool = False,
) -> Response:
    """Get the 16-bit heightmap or its display-only loading preview."""
    mgr = _get_map_manager(world_name, branch)
    png_path = mgr.find_map_artifact(planet_id, "exchange_png")
    if png_path is None:
        raise HTTPException(status_code=404, detail=f"No elevation data for '{planet_id}'")
    if preview:
        from dreamulator.map.elevation_codec import elevation_preview

        return Response(elevation_preview(png_path), media_type="image/png")
    return _file_response(request, png_path, "image/png")


@router.get("/{world_name}/maps/{planet_id}/cube/{revision}/{size}")
def get_cube_elevation(
    world_name: str, planet_id: str, revision: str, size: int, branch: str | None = None
) -> Response:
    """Native face codes for one of the map's declared display tiers."""
    manager = _get_map_manager(world_name, branch)
    meta = manager.get_map_metadata_result(planet_id)
    cube = display_source(manager.map_overlay_dirs(planet_id), meta) if meta else None
    if (
        not cube
        or revision != cube.source["revision"]
        or size not in (cube.source["size"], cube.source["preview"])
    ):
        raise HTTPException(status_code=404, detail="Unavailable cube terrain revision or size")
    return Response(cube_packet(cube, revision, size), media_type="application/octet-stream")


@router.get("/{world_name}/maps/{planet_id}/truth")
def get_truth_elevation(
    world_name: str,
    planet_id: str,
    request: Request,
    branch: str | None = None,
) -> Response:
    """Get the elevation truth as a 16-bit PNG.

    The browser rendition of ``terrain/truth.tif`` (same uint16 codes), which
    the viewer loads only when the terrain source is set to the truth.  It is
    written next to the TIFF on first request and rebuilt when the TIFF changes.
    """
    from dreamulator.map.terrain_truth import ensure_truth_png

    mgr = _get_map_manager(world_name, branch)
    png_path = next(
        (
            found
            for d in mgr.map_overlay_dirs(planet_id)
            if (found := ensure_truth_png(d)) is not None
        ),
        None,
    )
    if png_path is None:
        raise HTTPException(status_code=404, detail=f"No elevation truth for '{planet_id}'")
    return _file_response(request, png_path, "image/png")


@router.get("/{world_name}/maps/{planet_id}/voronoi")
def get_voronoi(
    world_name: str,
    planet_id: str,
    branch: str | None = None,
) -> dict[str, Any]:
    """Get the Voronoi network for a planet."""
    mgr = _get_map_manager(world_name, branch)
    network = mgr.get_voronoi(planet_id)
    if network is None and mgr.branch is not None:
        # Branch overlay lacks voronoi data — inherit from the root world.
        network = MapManager(mgr.world_dir, None).get_voronoi(planet_id)
    if network is None:
        raise HTTPException(status_code=404, detail=f"No Voronoi data for '{planet_id}'")
    return network.model_dump(mode="json")


@router.get("/{world_name}/maps/{planet_id}/plates")
def get_plates(
    world_name: str,
    planet_id: str,
    branch: str | None = None,
) -> list[dict[str, Any]]:
    """Get tectonic plate definitions for a planet."""
    mgr = _get_map_manager(world_name, branch)
    plates = mgr.get_plates(planet_id)
    return [p.model_dump(mode="json") for p in plates]


@router.get("/{world_name}/maps/{planet_id}/cvt-mesh")
def get_cvt_mesh(
    world_name: str,
    planet_id: str,
    request: Request,
    branch: str | None = None,
    fmt: str = "json",
) -> Any:
    """Get the CVT mesh data (cells, adjacency, vertices, regions).

    Query params:
        fmt: ``"json"`` (default) or ``"msgpack"`` — response encoding.

    The canonical on-disk format is gzip-framed MessagePack, streamed back
    byte-for-byte as ``application/gzip`` (the MessagePack worker gunzips
    client-side, same as the static site's mesh blobs) — zero server-side
    parse.  Legacy gzip-JSON / plain-JSON files are decoded and re-encoded;
    raw JSON text is never shipped as msgpack.
    """
    mgr = _get_map_manager(world_name, branch)

    from dreamulator.map.export import decode_mesh_bytes, find_mesh_file

    mesh_file = None
    for candidate_dir in mgr.map_overlay_dirs(planet_id):
        mesh_file = find_mesh_file(candidate_dir)
        if mesh_file is not None:
            break
    if mesh_file is None:
        raise HTTPException(
            status_code=404,
            detail=f"No CVT mesh data for '{planet_id}'. Run terrain generation first.",
        )

    # Revalidation check runs before the file is read, so revisits skip the
    # disk read AND the format sniff below (which decompresses the entire
    # gzip payload just to peek at one byte).
    etag = _weak_etag(mesh_file)
    cache_headers = {"ETag": etag, "Cache-Control": "no-cache"}
    if fmt == "msgpack" and request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers=cache_headers)

    if fmt == "msgpack":
        import gzip

        import msgpack

        raw = mesh_file.read_bytes()
        compressed = raw.startswith(b"\x1f\x8b")
        if compressed:
            from io import BytesIO

            with gzip.GzipFile(fileobj=BytesIO(raw)) as stream:
                prefix = stream.read(64)
        else:
            prefix = raw[:64]
        if prefix.lstrip().startswith(b"{"):
            return Response(
                content=msgpack.packb(decode_mesh_bytes(raw), use_bin_type=True),
                media_type="application/x-msgpack",
                headers=cache_headers,
            )
        media_type = "application/gzip" if compressed else "application/x-msgpack"
        return Response(content=raw, media_type=media_type, headers=cache_headers)

    return decode_mesh_bytes(mesh_file.read_bytes())


@router.get("/{world_name}/maps/{planet_id}/climate-monthly")
def get_climate_monthly(
    world_name: str,
    planet_id: str,
    request: Request,
    branch: str | None = None,
) -> Response:
    """Get the monthly climate data (Phase 4) as MessagePack.

    The file is written by ``export_climate_layers`` (already MessagePack), so
    this endpoint streams the raw bytes.
    """
    mgr = _get_map_manager(world_name, branch)
    monthly_file = mgr.find_map_artifact(planet_id, "climate_monthly_msgpack")
    if monthly_file is None:
        raise HTTPException(
            status_code=404,
            detail=f"No monthly climate data for '{planet_id}'. Run the climate engine first.",
        )

    return _file_response(request, monthly_file, "application/x-msgpack")


@lru_cache(maxsize=8)
def _td_source_cached(
    world_name: str, planet_id: str, branch: str | None, fingerprint: tuple[int, ...]
) -> bytes:
    """Packing the 200k-cell source takes seconds; reuse it until inputs change."""
    from ..map.td_world_source import terrain_source

    manager = _get_map_manager(world_name, branch)
    packet, _retained = terrain_source(manager, planet_id)
    return packet


@router.get("/{world_name}/maps/{planet_id}/td-source")
def get_td_source(world_name: str, planet_id: str, branch: str | None = None) -> Response:
    from ..map.export import find_mesh_file

    manager = _get_map_manager(world_name, branch)
    map_dir = manager._maps_dir(planet_id)
    if map_dir is None:
        raise HTTPException(status_code=404, detail=f"Planet not found: {planet_id}")
    from ..map.layout import PlanetLayout

    layout = PlanetLayout.for_planet(map_dir)
    inputs = [
        layout.read_path("truth_tif"),
        layout.read_path("truth_json"),
        layout.read_path("climate_monthly_npz"),
        # The display file is what load_climate_monthly validates against the
        # scientific companion; corrupting it must invalidate the cache too.
        layout.read_path("climate_monthly_msgpack"),
        find_mesh_file(map_dir),
    ]
    fingerprint = tuple(p.stat().st_mtime_ns if p is not None and p.exists() else 0 for p in inputs)
    try:
        packet = _td_source_cached(world_name, planet_id, branch, fingerprint)
    except (OSError, ValueError) as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    return Response(
        packet, media_type="application/x-msgpack", headers={"Cache-Control": "no-store"}
    )


@router.get("/{world_name}/maps/{planet_id}/td-native-elevation/{digest}")
def get_td_native_elevation(
    world_name: str, planet_id: str, digest: str, branch: str | None = None
) -> Response:
    from ..map.elevation_input import world_elevation_source
    from ..map.td_world_source import native_terrain_key, write_native_terrain

    manager = _get_map_manager(world_name, branch)
    try:
        retained = world_elevation_source(manager.world_dir, branch, planet_id)
        if retained is None or native_terrain_key(retained[0]) != digest:
            raise HTTPException(status_code=404, detail="Native TD source is unavailable")
        output = BytesIO()
        write_native_terrain(output, retained)
    except (OSError, ValueError) as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    return Response(
        output.getvalue(), media_type="application/gzip", headers={"Cache-Control": "no-store"}
    )


@router.get("/{world_name}/maps/{planet_id}/climate-yearly")
def get_climate_yearly(
    world_name: str,
    planet_id: str,
    request: Request,
    branch: str | None = None,
) -> Response:
    """Get the yearly climate descriptors (UCC-01) as MessagePack.

    The file is written by ``export_climate_layers`` (already MessagePack), so
    this endpoint streams the raw bytes.
    """
    mgr = _get_map_manager(world_name, branch)
    yearly_file = mgr.find_map_artifact(planet_id, "climate_yearly_msgpack")
    if yearly_file is None:
        raise HTTPException(
            status_code=404,
            detail=f"No yearly climate data for '{planet_id}'. Run the climate engine first.",
        )

    return _file_response(request, yearly_file, "application/x-msgpack")


# ---------------------------------------------------------------------------
# Write endpoints
# ---------------------------------------------------------------------------


@router.post("/{world_name}/maps/{planet_id}/elevation")
async def save_elevation(
    world_name: str,
    planet_id: str,
    file: UploadFile = File(...),
    branch: str | None = None,
) -> dict[str, Any]:
    """Upload a new elevation heightmap (16-bit PNG)."""
    mgr = _get_map_manager(world_name, branch)
    from ..map.elevation_codec import decode_elevation

    data = await file.read()
    elevation = decode_elevation(data)
    mgr.save_elevation(planet_id, elevation)

    # Sync Voronoi if it exists
    mgr.sync_voronoi_from_elevation(planet_id)

    return {
        "ok": True,
        "shape": list(elevation.shape),
        "range": [float(elevation.min()), float(elevation.max())],
    }


@router.post("/{world_name}/maps/{planet_id}/import-elevation")
async def import_elevation(
    world_name: str,
    planet_id: str,
    file: UploadFile = File(...),
    branch: str | None = None,
    notes: str | None = Form(None),
    mode: str | None = Form(None),
    min_m: float | None = Form(None),
    max_m: float | None = Form(None),
    sea_level: float | None = Form(None),
    sea_level_m: float | None = Form(None),
    curve: str | None = Form(None),
    gamma: float | None = Form(None),
    seafloor_m: float | None = Form(None),
) -> dict[str, Any]:
    """Import a heightmap from an external tool (PNG/TIFF/JPEG) under an explicit mapping to metres.

    The mapping is the import contract (``ElevationMapping``): ``range`` (the image carries
    the sea floor; ``min_m``/``max_m`` at its ends), ``threshold`` (a land-only map; ``sea_level``
    as a fraction of full scale, ``max_m`` at white, ``curve``/``gamma``, and the assumed
    ``seafloor_m`` for every sea cell) or ``metres`` (a float TIFF already in metres).  With no
    mapping fields it is ``range`` over the map's own ``elevation_min_m``/``elevation_max_m``,
    which is what the endpoint has always implied.  Land and sea are decided on the source
    pixels, and the mapped heights are kept at the source resolution.

    The response reports the land fraction, the height of one grey level, whether the sea floor
    is an assumption and any warnings about the image. The original image and contract are
    retained in geological input; the next build samples them onto a CVT mesh for climate.
    """
    mgr = _get_map_manager(world_name, branch)
    _, mapping, _ = _import_target_and_mapping(
        mgr, branch, planet_id, _mapping_fields(
            mode, min_m, max_m, sea_level, sea_level_m, curve, gamma, seafloor_m
        )
    )  # fmt: skip
    data = await _read_global_heightmap(file)
    try:
        return install_heightmap(mgr, planet_id, data, file.filename or "", mapping, notes)
    except (OSError, ValueError, SyntaxError) as error:
        raise HTTPException(status_code=400, detail=str(error)) from error


# ---------------------------------------------------------------------------
# Elevation import: shared mapping resolution and the read-only preview
# ---------------------------------------------------------------------------


def _mapping_fields(
    mode: str | None,
    min_m: float | None,
    max_m: float | None,
    sea_level: float | None,
    sea_level_m: float | None,
    curve: str | None,
    gamma: float | None,
    seafloor_m: float | None,
) -> dict[str, Any]:
    """The mapping fields a request actually sent."""
    return {
        k: v
        for k, v in {
            "mode": mode, "min_m": min_m, "max_m": max_m, "sea_level": sea_level,
            "sea_level_m": sea_level_m, "curve": curve, "gamma": gamma, "seafloor_m": seafloor_m,
        }.items()
        if v is not None
    }  # fmt: skip


def _import_target_and_mapping(
    mgr: MapManager | None, branch: str | None, planet_id: str | None, fields: dict[str, Any]
) -> tuple[MapMetadata | None, ElevationMapping, str]:
    """Validate the import target and resolve the mapping the import will use.

    With no mapping fields, an existing map keeps its own scale (``range`` over its
    ``elevation_min_m``/``elevation_max_m``); without a map the contract defaults apply.
    Returns the target's map metadata, the mapping and where the mapping came from
    (``request``, ``map`` or ``contract``).
    """
    from ..map.elevation_input import validate_elevation_input_target
    from ..map.models import ElevationMapping

    meta = None
    if mgr is not None:
        try:
            validate_elevation_input_target(mgr.world_dir, branch)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e)) from e
        if planet_id is not None:
            meta = mgr.get_map_metadata(planet_id)
    source = "request" if fields else "contract"
    if not fields and meta is not None:
        fields = {
            "mode": "range",
            "min_m": meta.elevation_min_m,
            "max_m": meta.elevation_max_m,
            "sea_level_m": meta.sea_level_m,
        }
        source = "map"
    try:
        mapping = ElevationMapping.model_validate(fields)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    return meta, mapping, source


async def _read_global_heightmap(file: UploadFile) -> bytes:
    """Reject unsupported global uploads before decoding pixel arrays.

    Errors name the three accepted formats: PNG and TIFF (the precise routes) and
    JPEG (8-bit lossy, accepted for images shared through chat apps).
    """
    max_bytes = GLOBAL_HEIGHTMAP_MAX_MIB * 1024**2
    too_large = f"Global heightmap file exceeds {GLOBAL_HEIGHTMAP_MAX_MIB} MiB"
    if file.size is not None and file.size > max_bytes:
        raise HTTPException(status_code=413, detail=too_large)
    data = await file.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise HTTPException(status_code=413, detail=too_large)
    return data


def _run_metric_import(data: bytes, filename: str, mapping: ElevationMapping) -> MetricImport:
    """Decode and map an uploaded image without resampling (400 on bad input)."""
    from ..map.importer import import_heightmap_metres

    try:
        return import_heightmap_metres(data, mapping, filename=filename)
    except (OSError, ValueError, SyntaxError) as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


#: Width of the preview grid returned by the elevation preview.
PREVIEW_MAX_WIDTH = 720


@preview_router.post("/elevation-preview")
async def preview_elevation_import(
    file: UploadFile = File(...),
    world: str | None = None,
    planet_id: str | None = None,
    branch: str | None = None,
    mode: str | None = Form(None),
    min_m: float | None = Form(None),
    max_m: float | None = Form(None),
    sea_level: float | None = Form(None),
    sea_level_m: float | None = Form(None),
    curve: str | None = Form(None),
    gamma: float | None = Form(None),
    seafloor_m: float | None = Form(None),
) -> dict[str, Any]:
    """Preview an elevation import without writing anything.

    The image goes through the same decoding, mapping and per-class resampling as
    ``import-elevation``.  With ``world`` and ``planet_id`` the target is validated and the
    output takes that map's resolution and, when no mapping fields are sent, its scale; without
    them (a world that does not exist yet) the output keeps the source size and the contract
    defaults.  The response carries the import summary plus a display grid of at most
    ``PREVIEW_MAX_WIDTH`` pixels: heights in metres as little-endian float32 and the land mask
    as uint8, both base64 encoded, row-major from the north-west corner.
    """
    import base64

    import numpy as np

    from ..map.importer import land_area_fraction, preview_grid

    mgr = _get_map_manager(world, branch) if world else None
    _, mapping, mapping_source = _import_target_and_mapping(
        mgr, branch, planet_id if world else None, _mapping_fields(
            mode, min_m, max_m, sea_level, sea_level_m, curve, gamma, seafloor_m
        )
    )  # fmt: skip
    data = await _read_global_heightmap(file)
    try:
        validate_heightmap(data)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
    result = _run_metric_import(data, file.filename or "", mapping)
    grid, grid_land = preview_grid(result.metres, result.land, PREVIEW_MAX_WIDTH)
    metres_f32 = np.ascontiguousarray(grid, "<f4").tobytes()
    land_u8 = np.ascontiguousarray(grid_land, np.uint8).tobytes()
    return {
        "ok": True,
        "source_format": result.source_format,
        "source_resolution": [result.source_width, result.source_height],
        "output_resolution": list(result.metres.shape[::-1]),
        "resolution_from": "source",
        "was_resampled": result.was_resampled,
        "mapping": mapping.model_dump(),
        "mapping_source": mapping_source,
        "range_m": [float(result.metres.min()), float(result.metres.max())],
        "land_fraction": result.land_fraction,
        "land_area_fraction": land_area_fraction(result.land),
        "seafloor_assumed": result.seafloor_assumed,
        "level_step_m": result.level_step_m,
        "warnings": result.warnings,
        "diagnostics": result.diagnostics,
        "preview": {
            "width": int(grid.shape[1]),
            "height": int(grid.shape[0]),
            "metres_f32": base64.b64encode(metres_f32).decode(),
            "land_u8": base64.b64encode(land_u8).decode(),
        },
    }


@router.post("/{world_name}/maps/{planet_id}/voronoi")
def save_voronoi(
    world_name: str,
    planet_id: str,
    body: dict[str, Any],
    branch: str | None = None,
) -> dict[str, Any]:
    """Update the Voronoi network for a planet."""
    from ..map.models import VoronoiNetwork

    mgr = _get_map_manager(world_name, branch)
    network = VoronoiNetwork.model_validate(body)
    mgr.save_voronoi(planet_id, network)
    return {"ok": True, "num_cells": network.num_cells}


@router.post("/{world_name}/maps/{planet_id}/plates")
def save_plates(
    world_name: str,
    planet_id: str,
    body: list[dict[str, Any]],
    branch: str | None = None,
) -> dict[str, Any]:
    """Update tectonic plate definitions for a planet."""
    from ..map.models import TectonicPlate

    mgr = _get_map_manager(world_name, branch)
    plates = [TectonicPlate.model_validate(p) for p in body]
    mgr.save_plates(planet_id, plates)
    return {"ok": True, "num_plates": len(plates)}


@router.post("/{world_name}/maps/{planet_id}/generate")
def generate_map(
    world_name: str,
    planet_id: str,
    req: GenerateRequest | None = None,
    branch: str | None = None,
) -> dict[str, Any]:
    """Procedurally generate terrain using the CVT pipeline.

    Runs: CVT mesh -> plates -> boundaries -> terrain synthesis -> export.
    The climate stage is skipped (handled by other endpoints).
    """
    import logging

    logging.basicConfig(level=logging.WARNING)

    from ..map.pipeline_types import TerrainPipelineConfig
    from ..map.terrain_pipeline import run_terrain_pipeline

    params = req or GenerateRequest()

    # Resolve world seed if not provided
    if params.seed is None:
        try:
            config = _manager.load_world(world_name)
            effective_seed = config.seed.seed
        except Exception:
            effective_seed = 42
    else:
        effective_seed = params.seed

    cfg = TerrainPipelineConfig(
        seed=effective_seed,
        num_nodes=params.num_nodes,
        num_plates=params.num_plates,
        jitter_sigma=params.jitter_sigma,
        lloyd_iterations=params.lloyd_iterations,
        export_width=params.export_width,
        export_height=params.export_height,
    )

    # Determine output directory (input/maps/ for persistent storage)
    mgr = _get_map_manager(world_name, branch)
    output_dir = mgr._ensure_input_dir(planet_id)  # noqa: SLF001

    # Skip export stage in API mode (we save via manager instead)
    result = run_terrain_pipeline(
        cfg,
        output_dir,
        stages=["mesh", "plates", "boundaries", "terrain", "export"],
    )

    # Build response
    elev_range = [0.0, 0.0]
    if result.elevation_grid is not None:
        elev_range = [
            float(result.elevation_grid.min()),
            float(result.elevation_grid.max()),
        ]

    return {
        "ok": True,
        "planet_id": planet_id,
        "seed": effective_seed,
        "num_nodes": cfg.num_nodes,
        "num_plates": cfg.num_plates,
        "num_cells": result.mesh.num_cells if result.mesh else 0,
        "num_boundary_cells": len(result.boundary_cell_ids),
        "elevation_range_m": elev_range,
        "stages_completed": result.stages_completed,
        "elapsed_seconds": round(result.elapsed_seconds, 1),
    }


@router.delete("/{world_name}/maps/{planet_id}")
def delete_map(
    world_name: str,
    planet_id: str,
    branch: str | None = None,
) -> None:
    """Delete all map data for a planet."""
    import shutil

    mgr = _get_map_manager(world_name, branch)
    map_dir = mgr._map_input_dir(planet_id)  # noqa: SLF001
    if map_dir is not None:
        shutil.rmtree(map_dir)
    derived_dir = mgr._map_derived_dir(planet_id)  # noqa: SLF001
    if derived_dir is not None:
        shutil.rmtree(derived_dir)
