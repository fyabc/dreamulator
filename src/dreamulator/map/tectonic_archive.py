"""Portable, pickle-free source geometry for geological maps and terrain consumers."""

from __future__ import annotations

import hashlib
import json
from typing import TYPE_CHECKING

import numpy as np

from .tectonic_contacts import ContactKind, PolarityBasis

if TYPE_CHECKING:
    from .layout import PlanetLayout
    from .orogen_surface import MountainSources
    from .pipeline_types import TerrainPipelineConfig
    from .ridge_relays import RidgeRelays
    from .tectonic_contacts import ContactRegister
    from .tectonic_initialization import InitialTectonics

ARCHIVE_VERSION = 3


def save_tectonics(
    layout: PlanetLayout,
    config: TerrainPipelineConfig,
    state: InitialTectonics,
    contacts: ContactRegister,
    ridges: RidgeRelays,
    mountains: MountainSources | None = None,
    fold_fields: dict[str, np.ndarray] | None = None,
    truth_sha256: str | None = None,
    *,
    cell_grid: str = "simulation-cvt",
) -> str:
    """Preserve the native plate and material surfaces independently of CVT resolution."""
    atlas = state.atlas
    sources = atlas.sources
    fields = {
        "plate_id": np.array([f"plate_{code:03d}" for code in range(len(state.omega_rad_yr))]),
        "omega_rad_yr": state.omega_rad_yr,
        "plate_vertices_xyz": state.outlines.vertices,
        "plate_triangles": state.outlines.triangles,
        "plate_owner": state.outlines.plate,
        "source_id": np.array(["", *sources.names]),
        "source_group": np.r_[-1, sources.groups],
        "source_core": np.r_[False, sources.is_core],
        "source_area_fraction": np.r_[1 - sources.seeds.shares.sum(), sources.seeds.shares],
        "material_vertices_xyz": atlas.mesh.vertices,
        "material_triangles": atlas.mesh.triangles,
        "material_source": atlas.source,
        "material_rotation": atlas.rotation,
        "cell_plate": state.codes,
        "cell_source": state.owner,
        "cell_reworked": state.reworked,
    }
    for prefix, group in (
        ("joint", atlas.joints),
        ("margin", atlas.margin),
        ("seed", sources.seeds),
        ("contact", contacts),
        ("ridge", ridges),
    ):
        fields.update({f"{prefix}_{name}": value for name, value in vars(group).items()})
    if mountains is not None:
        fields.update({f"mountain_{name}": value for name, value in vars(mountains).items()})
    if fold_fields:
        fields.update(fold_fields)
    path = layout.path("tectonics_npz", for_write=True)
    np.savez_compressed(path, **fields)
    with path.open("rb") as handle:
        digest = hashlib.file_digest(handle, "sha256").hexdigest()
    metadata = {
        "version": ARCHIVE_VERSION,
        "cell_grid": cell_grid,
        "planet_id": layout.planet_id,
        "seed": config.seed,
        "radius_km": config.radius_km,
        "sha256": digest,
        "truth_sha256": truth_sha256,
        "coordinates": "Unit XYZ with north along Y. Longitude is atan2(Z, X).",
        "raster": {
            "height": config.truth_height,
            "width": config.truth_width,
            "projection": "equirectangular",
            "pixel": "Row-major from the north-west corner; multiple intervals can share a pixel.",
        },
        "plates": "Plate codes index plate_id, including plates without a CVT cell.",
        "sources": "Source zero is ocean. Seed arrays omit ocean and use zero-based seed indices.",
        "placement": (
            "Apply joint rotations, then margin rotations, then material_rotation to columns. "
            "Local angle is angles * max(0, 1 - squared_chord_distance / sizes**2)**2."
        ),
        "contact_orientation": "Positive closing means convergence; normal points to side two.",
        "probe_labels": ["ocean", "core", "reworked", "peripheral"],
        "arc_offset_km": config.island_arc_center_offset_km,
        "arc_source": "First contiguous continental body at the arc offset; zero if not reached.",
        "upper_side": "Index 0 or 1 in the directed plate pair, or -1 outside convergence.",
        "polarity_basis": [reason.name.lower() for reason in PolarityBasis],
        "polarity_prior": "Area, speed, crust and arc host are quick-mode priors, not history.",
        "arc_xyz": "Unit vector on the upper plate, zero if contact_arc_reachable is false.",
        "contact_kinds": [kind.name.lower() for kind in ContactKind],
        "ridge_relays": {
            "origin": "Synthetic quick-mode initial geometry, not an inferred motion history.",
            "count": len(ridges.arcs_xyz),
            "chains": int(ridges.edge_chain.max()) + 1,
            "transform_length_km": float(ridges.length_km[:, 1].sum()),
            "replacement": (
                "Edges with equal nonnegative ridge_edge_relay form a single replacement. "
                "Its three directed circular arcs are a ridge, transform and ridge. "
                "The middle arc rotates around the relative Euler pole."
            ),
        },
        "length_km": {
            kind.name.lower(): float(contacts.length_km[contacts.kind == kind].sum())
            for kind in ContactKind
        },
    }
    if mountains is not None:
        metadata["mountains"] = {
            "sections": len(mountains.first),
            "origin": "Quick-mode convergence with available pair-specific history and escape.",
            "duration_prior_myr": config.initial_boundary_age_my,
            "contact_range": "Each mountain_first is inclusive; mountain_stop is exclusive.",
            "normal": "Unit tangent toward upper plate; signed toe distance starts at contact.",
            "relief_strength": config.orogen_relief_strength,
            "relief_localization": config.orogen_relief_localization,
        }
    if fold_fields:
        metadata["folds"] = {
            "count": len(fold_fields["fold_xyz"]),
            "geometry": "fold_xyz holds the two unit XYZ endpoints of each selected fold front.",
            "plates": (
                "fold_plates indexes plate_id in lower, upper order; fold_collision is boolean."
            ),
            "meaning": "Synthetic shortening fronts, not measured crests or drainage divides.",
        }
    layout.path("tectonics_json", for_write=True).write_text(
        json.dumps(metadata, indent=2) + "\n", encoding="utf-8"
    )
    return digest
