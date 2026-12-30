"""Frozen numerical sources of a terrain synthesis, with explicit stage units."""

from __future__ import annotations

import hashlib
import json
from typing import TYPE_CHECKING, Any, cast

import numpy as np

from .grid_columns import cell_column

if TYPE_CHECKING:
    from pathlib import Path

    from .models import SurfaceGrid
    from .ridge_surface import SeafloorInputs
    from .terrain_cache import TerrainCache


class TerrainSourceTrace(dict[str, np.ndarray]):
    """Opt in to upstream provenance and sparse, non-cell-aligned diagnostic tables.

    The ordinary mapping remains a v1 cell archive. Callers own ``tables`` separately:
    a profile row describes a (segment, receiving cell) pair, not a whole mesh field.
    """

    def __init__(self) -> None:
        super().__init__()
        self.tables: dict[str, np.ndarray] = {}

    def restore_stage(self, cache: TerrainCache, stage: str, fingerprint: str) -> bool:
        key = f"{stage}_trace_v1"
        if not cache.has_valid(key, fingerprint):
            return False
        data = cache.load(key)
        if data is None:
            return False
        fields, tables = data
        for name, values in fields.items():
            capture_source_field(self, name, values)
        for name, values in tables.items():
            capture_source_field(self.tables, name, values)
        return True

    def save_stage(self, cache: TerrainCache, stage: str, fingerprint: str) -> None:
        prefix = stage + "."
        fields = {key: value for key, value in self.items() if key.startswith(prefix)}
        tables = {key: value for key, value in self.tables.items() if key.startswith(prefix)}
        cache.save(f"{stage}_trace_v1", (fields, tables), fingerprint)


_FIELD_BASIS = {
    "terrane_id": (
        "explicit continental material source in mesh order; empty on oceanic crust, "
        "independent of emergence, craton classification and plate membership"
    ),
    "terrane_core_origin_mask": (
        "original core membership of the entire source terrane before reworking; "
        "false for peripheral terranes and oceanic crust, not a crustal age"
    ),
    "terrane_reworked_mask": (
        "reworked part of an existing continental terrane, independent of its original "
        "core membership; implies neither new crust nor uplift"
    ),
    "craton_core_mask": (
        "effective core classification used by terrain synthesis, not material provenance"
    ),
    "land_crust_mask": (
        "effective orogen source eligibility after terrain-stage crust preparation: "
        "crust_type differs from oceanic; source-stage crust and surface land are distinct"
    ),
    "shelf_continental_crust_mask": (
        "actual continental crust at shelf-stage input after terrain geography and "
        "crust relabelling; independent of elevation land/ocean and earlier tectonic labels"
    ),
    "cell_area_km2": (
        "actual area of each source CVT cell; native finite-volume measure tied to xyz"
    ),
    "combined_elevation_m": (
        "combined base, boundary, mountain, trench, catalogue and noise surface before "
        "the initial sea-level calibration"
    ),
    "after_initial_sea_level_m": (
        "actual surface after the initial uniform sea-level shift; subsequent native "
        "terrain stages consume this datum"
    ),
    "orogen_cap_m": (
        "active mountain owner's mean-elevation cap above the sea-level reference; "
        "infinity where no active profile owns the cell"
    ),
    "orogen_mesoscale_relief_m": (
        "zero-mean mesoscale relief added after the cap on orogen-supported land cells: "
        "observation-fit amplitude per km of orogen relief times a band-passed seeded field"
    ),
    "interior_lowland_clamped_mask": (
        "actual interior lowland floor activation supplied to deposition fill"
    ),
    "final_forearc_surface_m": (
        "original forearc bound shifted by the actual initial sea-level calibration "
        "and configured sea-level offset, as consumed after the coastal stage"
    ),
    "after_final_sea_level_m": (
        "actual surface after the final uniform sea-level trim; overlay texture and "
        "author elevation constraints are applied subsequently"
    ),
    "shelf_coast_drowned_width_m": (
        "geometric reach of coast-connected submerged continental cells, including their "
        "projected footprint radius; source-mesh precision, without a thinned-crust class"
    ),
    "shelf_coast_type_width_m": (
        "observational approximation: Harris et al. (2014) global means of 88 km for "
        "passive margins and 31 km for active margins; local widths remain unresolved"
    ),
    "shelf_coast_type_active_mask": (
        "current coast-source classifier: within boundary influence and either positive "
        "convergence or tangential fraction above 0.5; propagated by shelf_coast_cell_id"
    ),
    "shelf_coast_width_m": (
        "effective receiver width after island, drowned-margin and slope limits; "
        "shelf_coast_cell_id below zero marks unavailable coast sources"
    ),
}


def validate_terrane_provenance(
    cell_count: int,
    terrane_id: np.ndarray | None,
    core_origin: np.ndarray | None,
    reworked: np.ndarray | None,
) -> None:
    """Check the paired material attributes without imposing a terrain classification."""
    if core_origin is None and reworked is None:
        return
    if terrane_id is None or core_origin is None or reworked is None:
        raise ValueError("Terrane provenance requires terrane_id and both material masks")
    if terrane_id.shape != (cell_count,) or terrane_id.dtype.kind != "U":
        raise ValueError("terrane_id must have one string per mesh cell")
    if any(mask.shape != (cell_count,) or mask.dtype != bool for mask in (core_origin, reworked)):
        raise ValueError("Terrane provenance masks must have one boolean per mesh cell")
    continental = terrane_id != ""
    if np.any((core_origin | reworked) & ~continental):
        raise ValueError("Terrane provenance cannot mark oceanic crust")
    core_ids = np.unique(terrane_id[core_origin])
    peripheral_ids = np.unique(terrane_id[continental & ~core_origin])
    if not all(source.strip() for source in (*core_ids, *peripheral_ids)):
        raise ValueError("Terrane provenance requires nonblank terrane_id values")
    if np.intersect1d(core_ids, peripheral_ids, assume_unique=True).size:
        raise ValueError("A terrane_id cannot have conflicting core origins")


def _check_source_provenance(fields: dict[str, np.ndarray], cell_count: int) -> None:
    validate_terrane_provenance(
        cell_count,
        fields.get("terrane_id"),
        fields.get("terrane_core_origin_mask"),
        fields.get("terrane_reworked_mask"),
    )


def capture_source_field(
    fields: dict[str, np.ndarray] | None, name: str, value: np.ndarray
) -> None:
    """Copy an opt-in source value at its actual stage, independently of later mutation."""
    if fields is not None:
        stored = np.array(value, copy=True)
        stored.setflags(write=False)
        fields[name] = stored


def material_source_fields(mesh: SurfaceGrid, surface: SeafloorInputs) -> TerrainSourceTrace:
    """Keep the same compact native sources on a fresh synthesis and on a cache hit."""
    fields = TerrainSourceTrace()
    capture_source_field(fields, "xyz", mesh.cell_xyz)
    capture_source_field(fields, "cell_area_km2", cell_column(mesh.cells, "area_km2"))
    capture_source_field(fields, "crust_base_m", surface.base_m)
    capture_source_field(fields, "before_shelf_m", surface.floor_m)
    capture_source_field(fields, "shelf_platform_mask", surface.platform)
    if surface.native_orogen_m is not None:
        capture_source_field(fields, "active_orogen_m", surface.native_orogen_m)
    if surface.faults is not None:
        capture_source_field(fields, "native_fault_m", surface.faults.native_m)
    if surface.subduction is not None:
        capture_source_field(fields, "native_subduction_m", surface.subduction.native_m)
        capture_source_field(fields, "trench_axis_offset_m", surface.subduction.axis_offset_m)
        capture_source_field(fields, "arc_edifice_m", surface.subduction.edifice_m)
        if surface.subduction.hotspot_m is not None:
            capture_source_field(fields, "hotspot_edifice_m", surface.subduction.hotspot_m)
    return fields


def save_terrain_source_fields(
    path: Path,
    fields: dict[str, np.ndarray],
    *,
    radius_km: float,
    source: dict[str, Any],
) -> None:
    """Save an opt-in NPZ source archive and its checksummed schema sidecar."""
    if not np.isfinite(radius_km) or radius_km <= 0:
        raise ValueError("source radius must be finite and positive")
    if path.suffix != ".npz":
        raise ValueError("terrain source archive must use the .npz suffix")
    if "xyz" not in fields or fields["xyz"].ndim != 2 or fields["xyz"].shape[1] != 3:
        raise ValueError("source archive needs its source-mesh coordinates")
    n = len(fields["xyz"])
    if n == 0:
        raise ValueError("source mesh must contain coordinates")
    if not np.allclose(np.linalg.norm(fields["xyz"], axis=1), 1, rtol=0, atol=1e-7):
        raise ValueError("source coordinates must be unit vectors")
    _check_source_provenance(fields, n)
    descriptions = {}
    for name, value in fields.items():
        if (
            not name
            or "/" in name
            or "\\" in name
            or value.ndim < 1
            or value.shape[0] != n
            or value.dtype.hasobject
        ):
            raise ValueError("source fields must be named non-object arrays on the source mesh")
        units = "m"
        if name == "xyz":
            units = "unit vector; y north"
        elif name.endswith("_km2"):
            units = "km²"
        elif name.endswith("_mask"):
            units = "boolean"
        elif name.endswith("plate_id"):
            units = "stable plate id"
        elif name.endswith("_km"):
            units = "km"
        elif name.endswith("_myr"):
            units = "Myr"
        elif name.endswith("_cm_yr"):
            units = "cm/yr"
        elif name.endswith(("_id", "_type")) and not name.endswith("_cell_id"):
            units = "identifier"
        elif name.endswith("_cell_id"):
            units = "source cell index; -1 is unavailable"
        elif name.endswith(("_fraction", "_score", "_factor")):
            units = "dimensionless"
        descriptions[name] = {
            "shape": list(value.shape),
            "dtype": str(value.dtype),
            "units": units,
            "missing": "NaN is unavailable; infinity is an unbounded surface"
            if value.dtype.kind == "f"
            else None,
        }
        if name in _FIELD_BASIS:
            descriptions[name]["basis"] = _FIELD_BASIS[name]
    path.parent.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(path, allow_pickle=False, **cast("Any", fields))
    with path.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    metadata = {
        "format": "terrain-source-fields-v1",
        "sha256": digest,
        "radius_km": radius_km,
        "cell_count": n,
        "nominal_spacing_km": float(np.sqrt(4 * np.pi * radius_km**2 / n)),
        "source": source,
        "fields": descriptions,
        "scope": "original geological-stage sources; source-mesh precision",
    }
    path.with_suffix(".json").write_text(
        json.dumps(metadata, ensure_ascii=False, indent=1), encoding="utf-8"
    )


def load_terrain_source_fields(
    path: Path, *, expected_terrain_fingerprint: str | None = None
) -> tuple[dict[str, np.ndarray], dict[str, Any]]:
    """Read a verified source archive with immutable arrays and its stage provenance."""
    meta = json.loads(path.with_suffix(".json").read_text(encoding="utf-8"))
    with path.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    if meta.get("format") != "terrain-source-fields-v1" or meta.get("sha256") != digest:
        raise ValueError("terrain source archive format or checksum mismatch")
    if (
        expected_terrain_fingerprint is not None
        and meta.get("source", {}).get("terrain_fingerprint") != expected_terrain_fingerprint
    ):
        raise ValueError("terrain source archive belongs to a different terrain fingerprint")
    with np.load(path, allow_pickle=False) as archive:
        if set(archive.files) != set(meta["fields"]):
            raise ValueError("terrain source archive field list mismatch")
        fields = {name: archive[name] for name in archive.files}
    for name, value in fields.items():
        desc = meta["fields"][name]
        if list(value.shape) != desc["shape"] or str(value.dtype) != desc["dtype"]:
            raise ValueError("terrain source archive field shape or dtype mismatch")
        value.setflags(write=False)
    if "xyz" not in fields or fields["xyz"].shape != (meta.get("cell_count"), 3):
        raise ValueError("terrain source archive coordinate count mismatch")
    _check_source_provenance(fields, len(fields["xyz"]))
    return fields, meta
