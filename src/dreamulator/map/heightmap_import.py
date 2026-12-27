"""Install one global heightmap using the same decoder and provenance for CLI and HTTP."""

from __future__ import annotations

from io import BytesIO
from typing import TYPE_CHECKING, Any

from PIL import Image

from .elevation_input import save_elevation_source
from .importer import import_heightmap_metres, land_area_fraction
from .models import ElevationImportProvenance

if TYPE_CHECKING:
    from .manager import MapManager
    from .models import ElevationMapping, RasterLayerMeta, VectorLayerMeta

GLOBAL_HEIGHTMAP_MAX_WIDTH = 4096
GLOBAL_HEIGHTMAP_MAX_HEIGHT = GLOBAL_HEIGHTMAP_MAX_WIDTH // 2
GLOBAL_HEIGHTMAP_MAX_MIB = 64


def validate_heightmap(data: bytes) -> None:
    if len(data) > GLOBAL_HEIGHTMAP_MAX_MIB * 1024**2:
        raise ValueError(f"Global heightmap file exceeds {GLOBAL_HEIGHTMAP_MAX_MIB} MiB")
    dimension_limit = (
        f"Global heightmap dimensions exceed "
        f"{GLOBAL_HEIGHTMAP_MAX_WIDTH}x{GLOBAL_HEIGHTMAP_MAX_HEIGHT}"
    )
    try:
        with Image.open(BytesIO(data), formats=["PNG", "TIFF", "JPEG"]) as image:
            width, height = image.size
    except Image.DecompressionBombError as e:
        raise ValueError(dimension_limit) from e
    except (OSError, ValueError, SyntaxError) as e:
        raise ValueError("Cannot read a PNG, TIFF or JPEG heightmap") from e
    if width > GLOBAL_HEIGHTMAP_MAX_WIDTH or height > GLOBAL_HEIGHTMAP_MAX_HEIGHT:
        raise ValueError(dimension_limit)
    if width != 2 * height:
        raise ValueError(f"Global heightmap must be 2:1 (received {width}x{height})")


def install_heightmap(
    mgr: MapManager,
    planet_id: str,
    data: bytes,
    filename: str,
    mapping: ElevationMapping,
    notes: str | None = None,
) -> dict[str, Any]:
    """Save source pixels and their physical interpretation, without building the mesh."""
    validate_heightmap(data)
    result = import_heightmap_metres(data, mapping, filename=filename)
    provenance = ElevationImportProvenance(
        source_format=result.source_format,
        source_filename=filename,
        source_resolution=[result.source_width, result.source_height],
        output_resolution=list(result.metres.shape[::-1]),
        was_resampled=result.was_resampled,
        mapping=mapping,
        range_m=[float(result.metres.min()), float(result.metres.max())],
        land_fraction=result.land_fraction,
        seafloor_assumed=result.seafloor_assumed,
        level_step_m=result.level_step_m,
        notes=notes,
    )
    save_elevation_source(mgr.world_dir, mgr.branch, planet_id, data, provenance)
    lo, hi = mgr.save_elevation_metres(planet_id, result.metres)
    # The declared sea level is part of the display contract as well as the water mask.
    updated_meta = mgr.get_map_metadata(planet_id)
    assert updated_meta is not None
    updated_meta.width, updated_meta.height = result.metres.shape[::-1]
    updated_meta.sea_level_m = 0.0 if mapping.mode == "threshold" else mapping.sea_level_m
    updated_meta.elevation_import = provenance
    mgr.save_map_metadata(planet_id, updated_meta)

    # Update layer registry and mark downstream layers as stale
    registry = mgr.update_registry_on_elevation_change(planet_id)
    metas: dict[str, RasterLayerMeta | VectorLayerMeta] = {
        **registry.raster_layers,
        **registry.vector_layers,
    }
    stale_layers = [name for name, meta in metas.items() if meta.stale]

    return {
        "ok": True,
        "source_format": result.source_format,
        "source_resolution": [result.source_width, result.source_height],
        "output_resolution": list(result.metres.shape[::-1]),
        "was_resampled": result.was_resampled,
        "mapping": mapping.model_dump(),
        "range_m": [float(result.metres.min()), float(result.metres.max())],
        "stored_scale_m": [lo, hi],
        "land_fraction": result.land_fraction,
        "land_area_fraction": land_area_fraction(result.land),
        "seafloor_assumed": result.seafloor_assumed,
        "level_step_m": result.level_step_m,
        "warnings": result.warnings,
        "diagnostics": result.diagnostics,
        "stale_layers": stale_layers,
    }
