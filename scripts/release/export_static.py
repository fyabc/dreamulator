"""Export world data as static JSON for GitHub Pages deployment.

Reads all worlds from data/worlds/ and exports their data as JSON files
to frontend/public/data/ for static site hosting.

Build jobs are process-local execution state and are not exported. The static
client rejects startBuildJob and getBuildJob instead of requesting stale job files.
Engine step timings and counters are part of the same non-exported snapshots.
Each world and branch ships a build-plan snapshot so the static site can show
the same layer strip as the local app, read-only and without build actions.
The two expensive per-planet encodes, the CVT mesh and the TD packet, are reused
from the previous export while their inputs and the encoder are unchanged; the
inputs are recorded in ``maps/<planet>/.mesh-export.json`` (see MESH_EXPORT_RECORD).
Local region packs, numeric elevations, and recorded TD conditions are not exported.
The browser extracts static regional heightmaps from the published global PNGs.
Published worlds also ship their scientific TD inputs, independently of local results.
Local refinement plans, job settings, and the compute device require the local
runtime and are not exported. The browser sets parameters and runs WebGPU independently.
Full world snapshots include private inputs and local build outputs. This exporter
publishes no snapshot archives, and the static client exposes no download URL.
The static heightmap creation workflow keeps new worlds and climate experiments in
the browser. Its private creation artifacts are not published by this exporter.

Usage:
    python scripts/release/export_static.py
    python scripts/release/export_static.py --output frontend/public/data
    python scripts/release/export_static.py --worlds earth demo
"""

from __future__ import annotations

import argparse
import contextlib
import json
import shutil
import sys
from pathlib import Path
from typing import Any

import msgpack
import yaml

# Ensure dreamulator package is importable when running as a script
_SCRIPT_DIR = Path(__file__).resolve().parent


def _ensure_importable() -> None:
    """Add src/ and this script's dir to sys.path (for dreamulator / local_branches)."""
    root = _SCRIPT_DIR.parents[1]  # repo root (script lives in scripts/release/)
    src = root / "src"
    for p in (str(src), str(_SCRIPT_DIR)):
        if p not in sys.path:
            sys.path.insert(0, p)


_ensure_importable()

from browser_solver import export_browser_solver as _export_browser_solver  # noqa: E402
from browser_solver import export_sky_solver as _export_sky_solver  # noqa: E402
from local_branches import local_only_branches  # noqa: E402

from dreamulator import doc_render  # noqa: E402
from dreamulator.civmap.manager import CivMapManager  # noqa: E402
from dreamulator.climate_overview import climate_overview  # noqa: E402
from dreamulator.climate_trial import (  # noqa: E402
    BROWSER_TRIAL_MAX_CELLS,
    TrialUnavailableError,
    browser_trial_manifest,
    resolve_trial_source,
)
from dreamulator.engine.galaxy_physics import world_galaxy_neighborhood  # noqa: E402
from dreamulator.engine.sky_background import enrich_sky_background  # noqa: E402
from dreamulator.io.loader import load_world  # noqa: E402
from dreamulator.life_overview import life_overview  # noqa: E402
from dreamulator.map.export import (  # noqa: E402
    FIELDS_FILENAME,
    GEOMETRY_FILENAME,
    MESH_FILENAME,
    decode_mesh_payload,
)
from dreamulator.map.koppen_product import (  # noqa: E402
    OBSERVED_KOPPEN_FILE,
    resolve_koppen_product,
)
from dreamulator.map.manager import MapManager  # noqa: E402
from dreamulator.map.mesh_columns import CUBE_FORMAT, MESH_FORMAT, column_surface  # noqa: E402
from dreamulator.map.models import map_metadata_result, sanitize_nonfinite  # noqa: E402
from dreamulator.map.pipeline_types import TerrainPipelineConfig  # noqa: E402
from dreamulator.map.plate_display import display_plates  # noqa: E402
from dreamulator.map.plate_io import encode_plates, read_plate_records  # noqa: E402
from dreamulator.map.td_world_source import (  # noqa: E402
    TerrainInputs,
    terrain_inputs,
    terrain_packet,
)
from dreamulator.models.planet import Planet  # noqa: E402
from dreamulator.parameter_lab import (  # noqa: E402
    CLIMATE_PARAMETER_FIELDS,
    read_climate_lab,
    read_lab,
)
from dreamulator.planet_catalog import geological_planets  # noqa: E402
from dreamulator.resolver import LayerResolver  # noqa: E402
from dreamulator.world_layer_status import compute_build_plan  # noqa: E402
from dreamulator.world_manager import WorldManager, _templates_dir  # noqa: E402
from dreamulator.world_parameters import (  # noqa: E402
    MAX_BUILD_CELLS,
    MIN_BUILD_CELLS,
    WorldParameters,
    read_world_parameters,
)


def find_project_root() -> Path:
    """Find the project root (contains pyproject.toml)."""
    current = Path(__file__).resolve().parent
    while current != current.parent:
        if (current / "pyproject.toml").exists():
            return current
        current = current.parent
    raise RuntimeError("Could not find project root (no pyproject.toml found)")


def load_yaml(path: Path) -> dict | list | None:
    """Load a YAML file, returning None if it doesn't exist."""
    if not path.exists():
        return None
    with path.open("r", encoding="utf-8") as f:
        return yaml.safe_load(f)


_KM_PER_EARTH_RADIUS = 6371.0


def _normalize_body(body: dict, orbit_lookup: dict) -> dict:
    """Normalize an OrbitingBody to PlanetData-compatible format for frontend."""
    orbit = orbit_lookup.get(body.get("id", ""), {})
    normalized = {
        "id": body.get("id"),
        "name": body.get("name"),
        "planet_type": body.get("body_type", "natural_satellite"),
        "mass": body.get("mass_earth", 0),
        "radius": body.get("radius_km", 0) / _KM_PER_EARTH_RADIUS,
        "orbits": orbit.get("parent_id", ""),
    }
    for key in ("rotation_period_days", "axial_tilt_deg", "albedo"):
        if key in body and body[key] is not None:
            normalized[key] = body[key]
    if "surface" in body:
        normalized["surface"] = body["surface"]
    if "description" in body:
        normalized["description"] = body["description"]
    return normalized


def _export_dir_documents(directory: Path, render_context: dict | None) -> list[dict] | None:
    """Export .md files from a directory, rendering template bodies.

    Returns a list of document metadata dicts with frontmatter, filename,
    and full (rendered) content. Returns None if no documents found.
    The ``rendered`` flag is False when the body has placeholders but no
    render context was available (see ``dreamulator.doc_render``).
    """
    if not directory.exists():
        return None
    # Personal Markdown is shared through project backups only, never published as templates.
    from dreamulator.setting_files import is_personal

    md_files = sorted(fp for fp in directory.glob("*.md") if not is_personal(fp))
    if not md_files:
        return None

    documents = []
    for fp in md_files:
        with fp.open("r", encoding="utf-8") as f:
            content = f.read()
        fm, body = doc_render.parse_frontmatter(content)
        if fm.get("template") is False:
            rendered = False
        else:
            body, rendered = doc_render.render_body(body, render_context)
        documents.append(
            {
                "filename": fp.name,
                "title": fm.get("title", fp.stem),
                "type": fm.get("type", ""),
                "period": fm.get("period", ""),
                "tags": fm.get("tags", []),
                "status": str(fm.get("status", "") or ""),
                "date": str(fm.get("date", "") or ""),
                "frontmatter": fm,
                "content": body,
                "rendered": rendered,
            }
        )
    return documents


def _local_only_branches(root: Path, world_dir: Path) -> set[str]:
    """Gitignored local-only branches (see ``local_branches``), with a log line."""
    ignored = local_only_branches(root, world_dir)
    if ignored:
        print(f"    (skipping local-only branches: {', '.join(sorted(ignored))})")
    return ignored


def _export_layer_documents(
    resolver: LayerResolver, layer: str, render_context: dict | None
) -> list[dict] | None:
    """Export .md files from any layer's input directory.

    Returns a list of document metadata dicts with frontmatter, filename,
    and full content. Returns None if no documents found.
    """
    md_files = resolver.list_input_files(layer, "*.md")
    if not md_files:
        return None
    return _export_dir_documents(md_files[0].parent, render_context)


def _static_world_parameters(settings: WorldParameters) -> WorldParameters:
    """Keep read-only reasons while marking writable worlds as published read-only."""
    updates: dict[str, Any] = {}
    if settings.read_only is None:
        updates.update(read_only="published", revision=None)
    planet = settings.planet
    if planet is not None and planet.read_only is None:
        updates["planet"] = planet.model_copy(update={"read_only": "published", "revision": None})
    return settings.model_copy(update=updates) if updates else settings


def _export_layer_data(world_dir: Path, branch: str | None = None) -> dict:
    """Export layer data for a world or branch using the resolver.

    Handles _inherit: true merge for input files.
    The complete resolved system catalog is exported, including its optional reference epoch.
    """
    resolver = LayerResolver(world_dir, branch)
    result: dict = {}

    try:
        config = load_world(world_dir)
        settings = read_world_parameters(
            resolver,
            config.seed.seed,
            reference=branch is None and (config.reference_anchor or world_dir.name == "earth"),
            allow_mtime=False,
        )
        settings = _static_world_parameters(settings)
    except (FileNotFoundError, ValueError, yaml.YAMLError):
        settings = WorldParameters(reuses_mesh=False, read_only="published")
    public_settings = settings.model_dump()
    if settings.planet is not None:
        labs = {
            target.id: read_lab(
                world_dir, branch, target.id, read_only=True, read_only_reason="published"
            )
            for target in settings.planets
        }
        public_settings["labs"] = labs
        with contextlib.suppress(ValueError, yaml.YAMLError):
            public_settings["climate_lab"] = read_climate_lab(
                world_dir, branch, settings.planet.id, read_only=True, read_only_reason="published"
            )
        lab = labs.get(settings.planet.id) or read_lab(
            world_dir, branch, settings.planet.id, read_only=True
        )
        public_settings["planet"]["composition"] = lab["composition"]
        public_settings["planet"]["registered"] = {
            item["id"]: item["value"] for item in lab["parameters"] if item["value"] is not None
        }
    result["world-parameters"] = public_settings

    # Build plan snapshot: the static site renders the same read-only layer
    # strip as the local app from this file; build actions stay local-only.
    with contextlib.suppress(FileNotFoundError, ValueError, yaml.YAMLError):
        result["build-plan"] = compute_build_plan(world_dir, branch, published=True).model_dump(
            exclude={"climate_build"}
        )

    # Render context for markdown documents (entity-addressed fact context:
    # system_catalog.yaml + per-layer summaries); loaded once per world/branch
    # and passed to each document exporter.
    render_context = doc_render.load_render_context(world_dir, branch)

    # 1. Stellar system (input + derived merged)
    # The stellar editor reads authored constraints here. Keep computed fields nested.
    stellar_input = resolver.load_layer_yaml("astronomy", "stellar.yaml")
    if stellar_input and isinstance(stellar_input, dict):
        stellar = dict(stellar_input)

        # Merge derived star data if available
        derived_dir = resolver.get_derived_dir("astronomy")
        if derived_dir is not None:
            stellar_derived = load_yaml(derived_dir / "stellar_derived.yaml")
            if stellar_derived and "stars" in stellar_derived:
                derived_by_id = {s["id"]: s for s in stellar_derived["stars"] if "id" in s}
                if "stars" in stellar:
                    for star in stellar["stars"]:
                        star_id = star.get("id")
                        if star_id and star_id in derived_by_id:
                            star["derived"] = derived_by_id[star_id]

        from dreamulator.stellar_parameters import orbit_bodies

        planets_data = resolver.load_layer_yaml("geological", "planets.yaml")
        stellar["orbit_bodies"] = orbit_bodies(stellar, planets_data)
        result["stellar"] = stellar

        # Normalize bodies (moons, asteroids) to planet-compatible format
        bodies = stellar.get("bodies", [])
        if bodies:
            from dreamulator.models.stellar import overlay_planet_physicals

            if isinstance(planets_data, dict) and isinstance(planets_data.get("planets"), list):
                overlay_planet_physicals(bodies, planets_data["planets"])
            orbit_lookup = {o["body_id"]: o for o in stellar.get("orbits", []) if "body_id" in o}
            stellar["bodies"] = [_normalize_body(b, orbit_lookup) for b in bodies]

    # 2. Habitable zones (derived only — no inheritance)
    derived_dir = resolver.get_derived_dir("astronomy")
    if derived_dir is not None:
        hz_data = load_yaml(derived_dir / "habitable_zones.yaml")
        if hz_data:
            result["habitable_zones"] = hz_data

        # System catalog (merged stellar.yaml + planets.yaml, derived)
        catalog = load_yaml(derived_dir / "system_catalog.yaml")
        if catalog:
            if branch:
                from dreamulator.engine.physical_inputs import overlay_catalog_atmosphere

                planets = resolver.find_input_file("geological", "planets.yaml")
                if planets:
                    overlay_catalog_atmosphere(catalog, planets)
            result["system_catalog"] = catalog
            background = load_yaml(derived_dir / "sky_background.yaml")
            if isinstance(background, dict):
                try:
                    world_cfg = load_world(world_dir)
                except (FileNotFoundError, ValueError, yaml.YAMLError):
                    world_cfg = None
                if world_cfg is not None:
                    from dreamulator.build_origin import astronomy_seed

                    background = enrich_sky_background(
                        background,
                        seed=astronomy_seed(derived_dir, world_cfg.seed.seed),
                        world_name=world_dir.name,
                    )
            result["sky_background"] = background
            civilization = resolver.get_derived_dir("civilization")
            culture = (
                load_yaml(civilization / "sky_culture.yaml") if civilization is not None else None
            )
            if culture is None and world_dir.name == "earth":
                from dreamulator.engine.galaxy_physics import load_earth_constellations

                culture = load_earth_constellations()
            result["sky_culture"] = culture

    # Galaxy context and local stellar neighborhood, shared with the API.
    try:
        result["galaxy_neighborhood"] = world_galaxy_neighborhood(
            world_dir, branch=branch
        ).model_dump(mode="json")
    except (FileNotFoundError, ValueError, yaml.YAMLError):
        result["galaxy_neighborhood"] = None

    # 3. Planets (authored geological planets + map-bearing catalog bodies)
    planets = geological_planets(world_dir, branch)
    if planets:
        result["planets"] = planets

    result["climate_summary"] = climate_overview(world_dir, branch)
    result["life_summary"] = life_overview(world_dir, branch)

    # Match the API's null response when a layer has no authored settings.
    for layer in ("climate", "ecology"):
        layer_input = resolver.load_layer_yaml(layer, f"{layer}.yaml")
        result[layer] = layer_input if isinstance(layer_input, dict) else None

    # 6. CivMap territory data (countries, snapshots, assignments)
    civ_territory = resolver.load_layer_yaml("civilization", "civ_territory.yaml")
    if civ_territory:
        # The frontend decides from civ_territory.json itself; a separate flag file had no
        # reader and was written once per world.
        result["civ_territory"] = civ_territory

    # 7. Derived settlements (G4 phase 1A).  Kept as its own static file so
    # the already-large world.json does not carry every settlement record.
    civilization = resolver.find_derived_dir("civilization")
    settlements_path = civilization / "settlements.json" if civilization is not None else None
    if settlements_path is not None and settlements_path.is_file():
        try:
            with settlements_path.open("r", encoding="utf-8") as handle:
                settlements = json.load(handle)
                from dreamulator.engine.civilization_water import with_water_status

                result["settlements"] = with_water_status(settlements, world_dir, branch)
        except (OSError, ValueError):
            pass

    for kind in ("roads", "districts", "shipping"):
        result[kind] = None
        path = civilization / f"{kind}.json" if civilization else None
        key = ((result.get("settlements") or {}).get("grid") or {}).get("network_key")
        if key and path and path.is_file():
            product = json.loads(path.read_text(encoding="utf-8"))
            if product and product.get("key") == key:
                result[kind] = product

    # The overview tabs request each index even when the world has no documents.
    for layer in ("astronomy", "geological", "climate", "ecology", "civilization"):
        documents = _export_layer_documents(resolver, layer, render_context)
        result[f"{layer}_documents"] = documents or []

    # 9. Design notes (non-layer, from design-notes/ directory)
    dn_dir = world_dir / "design-notes"
    if branch:
        branch_dn = world_dir / "branches" / branch / "design-notes"
        if branch_dn.exists():
            dn_dir = branch_dn
    result["design-notes_documents"] = _export_dir_documents(dn_dir, render_context) or []

    return result


def _export_browser_trial(
    world_dir: Path,
    planet: str,
    branch: str | None,
    output: Path,
    displayed_mesh: Path | None,
    displayed_cells: int | None,
) -> None:
    from tempfile import TemporaryDirectory

    from dreamulator.map.elevation_input import legacy_elevation_image, sample_legacy_land_elevation
    from dreamulator.map.export import (
        MESH_FILENAME,
        load_cvt_mesh,
        load_surface_grid,
        read_cvt_mesh_cell_count,
        save_surface_grid,
    )

    manifest: dict[str, object] = {"version": 1}
    try:
        source = resolve_trial_source(world_dir, planet, branch)
        manifest["climateInput"] = source.physical_input().model_dump(by_alias=True)
        manifest["worldParameters"] = source.world_parameters().model_dump(mode="json")
        same_mesh = source.mesh_path == displayed_mesh and displayed_cells is not None
        cells = displayed_cells if same_mesh else read_cvt_mesh_cell_count(source.mesh_path)
        if cells is None:
            cells = load_cvt_mesh(source.mesh_path)["num_cells"]
        if cells > BROWSER_TRIAL_MAX_CELLS:
            raise TrialUnavailableError("browser_grid_limit")
        prepared = None
        if terrain := legacy_elevation_image(source.mesh_path):
            from dreamulator.map.models import CVTMesh

            trial_mesh = load_surface_grid(source.mesh_path)
            if isinstance(trial_mesh, CVTMesh) and trial_mesh.land_mean_elevation_m is None:
                sample_legacy_land_elevation(trial_mesh, terrain)
                prepared = trial_mesh
        mesh_name = MESH_FILENAME if same_mesh and prepared is None else "climate_trial_mesh.bin"
        ready = json.dumps(
            browser_trial_manifest(source, cells=cells, mesh=mesh_name),
            allow_nan=False,
            separators=(",", ":"),
        )
        if prepared is not None:
            # Keep published geometry and fields independent of the trial's solver mesh.
            with TemporaryDirectory() as temp:
                packed = Path(temp) / MESH_FILENAME
                save_surface_grid(packed, prepared)
                shutil.copyfile(packed, output / mesh_name)
        elif not same_mesh:
            shutil.copyfile(source.mesh_path, output / mesh_name)
    except TrialUnavailableError as error:
        ready = json.dumps({**manifest, "reason": str(error)})
    except (OSError, TypeError, ValueError, KeyError) as error:
        scope = f"{world_dir.name}/{branch}/{planet}"
        print(f"\n  WARNING: Browser trial unavailable for {scope}: {error}")
        ready = json.dumps({**manifest, "reason": "build_inputs"})
    (output / "climate_trial.json").write_text(ready, encoding="utf-8")


def _same_bytes(path_a: Path, path_b: Path) -> bool:
    """True when both files exist and hold identical bytes."""
    try:
        if path_a.stat().st_size != path_b.stat().st_size:
            return False
        return path_a.read_bytes() == path_b.read_bytes()
    except OSError:
        return False


def _write_map_copy(src: Path, dest: Path, root_dest: Path | None) -> bool:
    """Copy a map file, omitting it when it duplicates the root world's copy.

    Branch map directories only carry files that differ from the root world:
    an identical copy is pure weight against the 1 GB Pages limit.  The
    omitted paths are listed in the branch's ``maps/shared.json`` so the
    static client reads the root file directly instead of provoking a 404.
    ``root_dest`` is None for root exports and for callers with no root
    output to compare against.  Returns whether the file was omitted.
    """
    dest.parent.mkdir(parents=True, exist_ok=True)
    if root_dest is not None and _same_bytes(src, root_dest):
        dest.unlink(missing_ok=True)
        return True
    dest.write_bytes(src.read_bytes())
    return False


def _write_map_bytes(data: bytes, dest: Path, root_dest: Path | None) -> bool:
    """Write generated map bytes unless they equal the root world's copy.

    Returns whether the file was omitted (see :func:`_write_map_copy`).  An
    unchanged destination is left untouched so its identity stays stable
    across exports (branch dedup verdicts are recorded against it).
    """
    dest.parent.mkdir(parents=True, exist_ok=True)
    if root_dest is not None and root_dest.is_file() and root_dest.read_bytes() == data:
        dest.unlink(missing_ok=True)
        return True
    if not (dest.is_file() and dest.read_bytes() == data):
        dest.write_bytes(data)
    return False


def _export_water_windows(directory: Path, windows: dict[str, bytes]) -> None:
    """Keep the last index readable until every replacement cut has been written."""
    from tempfile import TemporaryDirectory

    index = directory / "index.json"
    if not windows:
        index.unlink(missing_ok=True)
    else:
        payload = windows["windows/index.json"]
        catalog = json.loads(payload)
        for revision, record in catalog.get("windows", {}).items():
            if "rejection" in record or "pair" in record or "requested_tier" in record:
                body = windows[f"windows/{revision}.json"]
                snapshot = json.loads(body)
                if "bytes" in record and (
                    record["bytes"] != len(body)
                    or record.get("tiles") != sorted(snapshot["tiles"])
                    or catalog.get("grid_id") != snapshot["grid"].get("grid_id")
                ):
                    raise ValueError("Mismatched window index")
                if snapshot.get("schema") == "terrain-water-cube-v1":
                    from dreamulator.map.water_snapshot import WaterSnapshot

                    WaterSnapshot(
                        windows[f"windows/{revision}.json"],
                        revision=revision,
                        parent=catalog["parent"],
                    ).registered_view()
                    if any(
                        snapshot.get(key) != record.get(key)
                        for key in ("water_mode", "strict_verified")
                    ):
                        raise ValueError("Mismatched terrain water mode")
                if snapshot.get("pair") != record.get("pair") or snapshot.get("tier") != record.get(
                    "tier"
                ):
                    raise ValueError("Mismatched terrain and water pair")
                if "rejection" in record and (
                    snapshot.get("rejection") != record["rejection"]
                    or snapshot.get("fallback") != "joint_water_rejected"
                ):
                    raise ValueError("Mismatched terrain and water rejection")
                if any(
                    snapshot.get(key) != record.get(key) for key in ("fallback", "requested_tier")
                ):
                    raise ValueError("Mismatched terrain and water fallback")
        directory.mkdir(parents=True, exist_ok=True)
        with TemporaryDirectory(dir=directory) as temporary:
            for asset, data in windows.items():
                if asset != "windows/index.json":
                    _write_map_bytes(data, directory / Path(asset).name, None)
            if not index.is_file() or index.read_bytes() != payload:
                staged = Path(temporary) / index.name
                staged.write_bytes(payload)
                staged.replace(index)
    for old in directory.glob("*.json"):
        if f"windows/{old.name}" not in windows:
            old.unlink()


def _drop_duplicate(dest: Path, root_dest: Path | None) -> bool:
    """Remove *dest* when it equals the root world's file; return whether it did."""
    if root_dest is not None and _same_bytes(dest, root_dest):
        dest.unlink()
        return True
    return False


# Per-planet sidecar next to the exported mesh files. It records the inputs
# of the expensive encodes (the CVT mesh, the TD packet) so an unchanged
# source is not encoded again on the next export, and which branch files were
# dropped as identical to root together with the identity of root's copy.
MESH_EXPORT_RECORD = ".mesh-export.json"


def _file_identity(path: Path | None) -> str | None:
    """Size and mtime of a file, to recognise a rewrite across runs; None if absent."""
    if path is None:
        return None
    try:
        stat = path.stat()
    except OSError:
        return None
    return f"{stat.st_size}:{stat.st_mtime_ns}"


def _module_digest(*modules: Any) -> str:
    """Digest of the source files that implement an encode.

    Part of every fingerprint: a change to the encoder re-encodes every world
    on the next export without a manual version bump.
    """
    import hashlib

    digest = hashlib.sha256()
    for module in modules:
        if module.__file__ is None:
            raise RuntimeError(f"{module.__name__} has no source file to fingerprint")
        digest.update(Path(module.__file__).read_bytes())
    return digest.hexdigest()[:16]


def _read_export_record(planet_out: Path) -> dict[str, Any]:
    """The planet's export record; empty when absent or unreadable."""
    try:
        record = json.loads((planet_out / MESH_EXPORT_RECORD).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return record if isinstance(record, dict) else {}


def _write_export_record(planet_out: Path, record: dict[str, Any]) -> None:
    """Persist the record, removing the file when nothing worth caching is left."""
    path = planet_out / MESH_EXPORT_RECORD
    if record:
        path.write_text(json.dumps(record), encoding="utf-8")
    else:
        path.unlink(missing_ok=True)


def _still_shared(identity: object, root_copy: Path | None) -> str | None:
    """The identity when a file dropped as identical to root is still so.

    A branch file dropped by an earlier export may be reused only while root
    still carries the very file it was dropped for; a rebuilt root gives the
    branch its own copy back.
    """
    if isinstance(identity, str) and identity == _file_identity(root_copy):
        return identity
    return None


def _mesh_export_fingerprint(mesh_src: Path) -> str:
    """Identity of the source and the encoder used for static mesh export."""
    import dreamulator.map.export as mesh_export
    import dreamulator.map.mesh_columns as mesh_columns
    import dreamulator.map.models as mesh_models
    from dreamulator.map.cube_grid import GEOMETRY_DIGEST

    encoder = _module_digest(mesh_export, mesh_columns, mesh_models)
    return f"{_file_identity(mesh_src)}:{encoder}:{GEOMETRY_DIGEST}"


def _td_fingerprint(inputs: TerrainInputs) -> str:
    """Identity of everything the TD packet depends on: monthly climate, mesh,
    the retained elevation key and the encoder."""
    import dreamulator.map.export as mesh_export
    import dreamulator.map.mesh_columns as mesh_columns
    import dreamulator.map.models as mesh_models
    import dreamulator.map.region_inputs as region_inputs
    import dreamulator.map.td_world_source as td_source
    from dreamulator.map.layout import PlanetLayout

    layout = PlanetLayout.for_planet(inputs.map_dir)
    monthly_path = layout.read_path("climate_monthly_msgpack")
    monthly = _file_identity(monthly_path) if monthly_path is not None else None
    scientific_path = layout.read_path("climate_monthly_npz")
    truth_path = layout.read_path("truth_json")
    encoder = _module_digest(td_source, region_inputs, mesh_export, mesh_columns, mesh_models)
    return (
        f"{monthly}|{_file_identity(inputs.mesh_path)}|{inputs.native_key}|"
        f"{inputs.truth_hash}|{_file_identity(truth_path) if truth_path else None}|"
        f"{_file_identity(scientific_path) if scientific_path else None}|{encoder}"
    )


def _reusable_mesh_cells(record: dict[str, Any], fingerprint: str, planet_out: Path) -> int | None:
    """Return the cell count of a matching, already exported archive."""
    cells = record.get("num_cells")
    if (
        record.get("fingerprint") == fingerprint
        and isinstance(cells, int)
        and (planet_out / MESH_FILENAME).is_file()
    ):
        return cells
    return None


def _reusable_td_packet(
    record: dict[str, Any], fingerprint: str, planet_out: Path, root_planet_out: Path | None
) -> bytes | str | None:
    """The TD packet an earlier export wrote, ``"shared"`` when it was dropped
    as identical to root and still is, or None when it must be computed again."""
    section = record.get("td")
    if not isinstance(section, dict) or section.get("fingerprint") != fingerprint:
        return None
    path = planet_out / "td-source.msgpack"
    if path.is_file():
        return path.read_bytes()  # The dedup re-decides against root's current bytes.
    root_copy = root_planet_out / "td-source.msgpack" if root_planet_out is not None else None
    return "shared" if _still_shared(section.get("root_shared"), root_copy) else None


def _monthly_fields(path: Path | None) -> list[str] | None:
    """Read field names without allocating the per-cell climate arrays."""
    if path is None:
        return []
    fields: list[str] = []
    try:
        with path.open("rb") as stream:
            reader = msgpack.Unpacker(stream, raw=False)
            for _ in range(reader.read_map_header()):
                key = reader.unpack()
                if isinstance(key, str) and key.endswith("_monthly"):
                    fields.append(key)
                reader.skip()
    except (ValueError, msgpack.UnpackException):
        # If we cannot index a legacy payload, let its normal decoder decide.
        return None
    return sorted(fields)


SURFACE_FILENAME = "explore-surface.msgpack.gz"
SURFACE_COLUMNS = (
    "id",
    "x",
    "y",
    "z",
    "elevation",
    "water_class",
    "is_lake",
    "ice_thickness_m",
    "biome",
    "temperature_C",
    "precipitation_mm",
)


def _export_explore_surface(
    planet_out: Path, root: Path | None, count: int | None, elevation: Path | None
) -> dict[str, Any] | None:
    """Extract lossless display columns from the published mesh, even for incremental builds."""
    import gzip
    import hashlib

    import msgpack

    dest = planet_out / SURFACE_FILENAME
    if count and elevation:
        source = decode_mesh_payload((planet_out / MESH_FILENAME).read_bytes())
        columns = source.get("columns", {})
        if source.get("format") in (MESH_FORMAT, CUBE_FORMAT) and all(
            k in columns for k in SURFACE_COLUMNS
        ):
            projected = {
                "format": "explore-surface-v1",
                **({"grid": source["grid"]} if source["format"] == CUBE_FORMAT else {}),
                "num_cells": count,
                "columns": {k: columns[k] for k in SURFACE_COLUMNS},
            }
            packed = gzip.compress(
                msgpack.packb(projected, use_bin_type=True), compresslevel=5, mtime=0
            )
            _write_map_bytes(packed, dest, root / SURFACE_FILENAME if root else None)
            return {
                "bytes": len(packed),
                "sha256": hashlib.sha256(packed).hexdigest(),
                "elevation_bytes": elevation.stat().st_size,
            }
    dest.unlink(missing_ok=True)
    return None


def _export_elevation_preview(
    source: Path | None, planet_out: Path, root_planet_out: Path | None
) -> bool:
    """Publish a display-only overview, inheriting identical branch images."""
    from dreamulator.map.elevation_codec import elevation_preview

    name = "elevation-preview.png"
    dest = planet_out / name
    if source is not None:
        try:
            payload = elevation_preview(source)
        except OSError:
            # Some installations have only an LFS pointer for the exchange PNG.
            print(f"  WARNING: cannot preview {source}")
        else:
            shared = _write_map_bytes(
                payload, dest, root_planet_out / name if root_planet_out else None
            )
            return shared or dest.is_file()
    dest.unlink(missing_ok=True)
    return False


def _export_region_assets(
    manager: MapManager,
    planet: str,
    directory: Path,
    *,
    release: bool,
    pins: dict[str, tuple[str, str, str]],
    settlements: dict | None = None,
    meta: dict | None = None,
) -> bool:
    """Install complete binary sheets (including optional sparse lake levels) before the index.

    Release bundles and locally rendered sheets use the same message format. Copy the
    packet intact so the map and browser save exporter see matching masks and water levels.
    """
    from featured_windows import DIRECTORY, products, read_bundle

    from dreamulator.map.published_terrain import overview_revision, published_windows
    from dreamulator.map.region_sheet import region_overview

    scope = manager.world_dir
    if manager.branch:
        scope = scope / "branches" / manager.branch
    source = scope / "maps" / planet
    written: set[str] = set()
    if release or ((source / DIRECTORY).is_dir() and not (source / "refinement").exists()):
        windows, files = read_bundle(source, pins)
        # The full refinement store is intentionally absent in release archives.
        # A verified overview also identifies the parent when no windows were selected.
        if settlements and settlements.get("planet", {}).get("id") == planet:
            from dreamulator.engine.civilization_water import with_water_revision

            parent = (
                json.loads(windows["windows/index.json"])["parent"]
                if windows
                else next((Path(k).stem for k in files if k.startswith("overview/")), None)
            )
            if parent or release:
                checked = dict(settlements)
                checked.pop("water_update_available", None)
                if with_water_revision(checked, parent).get("water_update_available"):
                    raise ValueError(f"Stale settlement hydrology in release: {source}")
                settlements.pop("water_update_available", None)
        for name, path in files.items():
            _write_map_copy(path, directory / name, None)
            written.add(name)
    else:
        windows = published_windows(manager, planet)
        for key, payload in windows.items():
            if key == "windows/index.json":
                continue
            digest = Path(key).stem
            for name, body in products(
                manager, planet, digest, payload, json.loads(payload), written
            ):
                _write_map_bytes(body, directory / name, None)
        if parent := overview_revision(source):
            name = f"overview/{parent}.msgpack"
            if name not in written:
                _write_map_bytes(region_overview(manager, planet, parent), directory / name, None)
                written.add(name)
    if meta is not None:
        revisions = [Path(key).stem for key in written if key.startswith("overview/")]
        if len(revisions) > 1:
            raise ValueError("Inconsistent global hydrology versions")
        if revisions:
            meta["water_overview"] = revisions[0]
    _export_water_windows(directory / "windows", windows)
    for folder in ("ground", "overview", "sheets", "flights"):
        for path in (directory / folder).glob("*.msgpack"):
            if f"{folder}/{path.name}" not in written:
                path.unlink()
    return bool(windows)


def _export_map_data(
    world_dir: Path,
    maps_out_dir: Path,
    branch: str | None = None,
    root_maps_out: Path | None = None,
    has_settlements: bool = False,
    has_network: bool = False,
    has_shipping: bool = False,
    has_naming_regions: bool = False,
    release: bool = False,
    settlements: dict | None = None,
) -> list[str]:
    """Export map data for a world or branch.

    Since v0.10.0, map data lives in a top-level ``maps/{planet_id}/``
    directory: ``{world}/maps/`` for root worlds and
    ``{world}/branches/{branch}/maps/`` for branches. Copies each planet's
    data (elevation PNG, map.yaml → meta.json, cvt_mesh, plates, features)
    to the static output directory.

    MapManager supplies the same complete, branch-first planet list as the API.
    Each branch export includes inherited planets and fills missing overlay
    files from ancestors; files whose bytes equal the root export are omitted so
    the branch directory only carries real differences.  The static client
    resolves a missing branch file by falling back to the root path, which
    serves the identical bytes.  ``cvt_mesh.msgpack.gz``, the observed Köppen
    raster and the browser-trial files always stay in the branch directory:
    the browser climate trial loads its mesh straight from that directory.

    Args:
        world_dir: Path to the world root directory.
        maps_out_dir: Output directory for map data.
        branch: Branch name (None for root world).
        root_maps_out: Root world's export directory, used to detect
            duplicates.  None disables deduplication.
        has_naming_regions: Whether settlement naming has regional coverage.
        has_settlements: Whether this world or branch exports any settlement records.

    Returns:
        List of planet IDs that have map data.
    """
    from dreamulator.map.published_terrain import (
        PYRAMID_DIRECTORY,
        published_terrain,
    )
    from dreamulator.map.td_world_source import native_terrain_key, write_native_terrain
    from dreamulator.map.terrain_preview import published_preview

    manager = MapManager(world_dir, branch)
    planets_with_maps = manager.list_planets_with_maps()
    pins = {}
    if release:
        from featured_windows import city_pins

        pins = city_pins(world_dir / "branches" / branch if branch else world_dir)
        if pins.keys() - set(planets_with_maps):
            raise ValueError("Missing map for a featured city")
    # Branch files omitted because they equal the root copy, as
    # ``<planet>/<filename>``.  Written to maps/shared.json so the static
    # client fetches the root file directly (no 404 round trip).
    shared_files: list[str] = []

    for planet_id in planets_with_maps:
        planet_dir = manager._map_input_dir(planet_id)
        if planet_dir is None:
            continue

        planet_out = maps_out_dir / planet_id
        planet_out.mkdir(parents=True, exist_ok=True)
        root_planet_out = (
            root_maps_out / planet_id if branch is not None and root_maps_out is not None else None
        )
        # Inputs of this planet's expensive encodes; rewritten at the end of
        # the iteration (see MESH_EXPORT_RECORD).
        record = _read_export_record(planet_out)

        sources = manager.map_overlay_dirs(planet_id)
        if planet_dir not in sources:
            sources.append(planet_dir)
        koppen, observed_raster = resolve_koppen_product(sources)
        raster_out = planet_out / OBSERVED_KOPPEN_FILE
        if observed_raster is None:
            raster_out.unlink(missing_ok=True)
        else:
            shutil.copyfile(observed_raster, raster_out)

        def _inherit(
            key: str,
            _sources: list[Path] = sources,
            _planet: str = planet_id,
        ) -> Path | None:
            """Resolve the effective map artifact by logical key."""
            from dreamulator.map.layout import PlanetLayout

            for directory in _sources:
                path = PlanetLayout.for_planet(directory, _planet).read_path(key)
                if path is not None:
                    return path
            return None

        # Copy elevation PNG (binary), with root inheritance for overlays.
        elevation_src = _inherit("exchange_png")
        if elevation_src is not None and _write_map_copy(
            elevation_src,
            planet_out / "elevation.png",
            root_planet_out / "elevation.png" if root_planet_out is not None else None,
        ):
            shared_files.append(f"{planet_id}/elevation.png")

        # Elevation truth for the browser: a 16-bit PNG rendition of
        # terrain/truth.tif, written next to it when missing.  The viewer reads
        # it only while the terrain source is the truth.
        from dreamulator.map.terrain_truth import ensure_truth_png

        truth_png: Path | None = None
        for directory in sources:
            truth_png = ensure_truth_png(directory)
            if truth_png is not None:
                break
        truth_out = planet_out / "truth.png"
        if truth_png is None:
            truth_out.unlink(missing_ok=True)
        elif _write_map_copy(
            truth_png,
            truth_out,
            root_planet_out / "truth.png" if root_planet_out is not None else None,
        ):
            shared_files.append(f"{planet_id}/truth.png")

        # The satellite picture is composed in the browser from truth.png and
        # the mesh biomes; no server display product is exported. Drop any stale
        # display directory left by earlier exports so it cannot ship.
        shutil.rmtree(planet_out / "display", ignore_errors=True)
        if root_planet_out is not None:
            shutil.rmtree(root_planet_out / "display", ignore_errors=True)

        # Copy monthly climate MessagePack (Phase 4 monthly display), if present.
        monthly_msgpack = _inherit("climate_monthly_msgpack")
        if monthly_msgpack is not None and _write_map_copy(
            monthly_msgpack,
            planet_out / "climate_monthly.msgpack",
            root_planet_out / "climate_monthly.msgpack" if root_planet_out is not None else None,
        ):
            shared_files.append(f"{planet_id}/climate_monthly.msgpack")

        # terrain_packet carries grid geometry for EAC and point positions for CVT.
        # Keep the packet opaque here, including when sharing a branch's root copy.
        td_out = planet_out / "td-source.msgpack"
        td_root_out = root_planet_out / "td-source.msgpack" if root_planet_out is not None else None
        # "shared" when an earlier export dropped the packet as identical to
        # root and root's copy is unchanged: nothing to write, only to declare.
        td_shared = False
        try:
            inputs = terrain_inputs(manager, planet_id)
            if inputs is None:
                td_packet, retained = msgpack.packb(None), None
                record.pop("td", None)
            else:
                retained = inputs.retained
                fingerprint = _td_fingerprint(inputs)
                cached = _reusable_td_packet(record, fingerprint, planet_out, root_planet_out)
                td_shared = cached == "shared"
                if cached is None:
                    td_packet = terrain_packet(inputs.map_dir, inputs.mesh_path, inputs.native_key)
                elif not td_shared:
                    td_packet = cached  # The earlier packet; the dedup re-decides below.
                else:
                    td_packet = b""  # Nothing to write, only the shared declaration below.
                record["td"] = {"fingerprint": fingerprint, "root_shared": None}
            if retained is not None:
                world_out = maps_out_dir.parents[2] if branch else maps_out_dir.parent
                native_name = f"{native_terrain_key(retained[0])}.bin.gz"
                native_file = world_out / "td-elevation" / native_name
                if not native_file.is_file():
                    native_file.parent.mkdir(parents=True, exist_ok=True)
                    temp = native_file.with_suffix(".tmp")
                    try:
                        with temp.open("wb") as stream:
                            write_native_terrain(stream, retained)
                        temp.replace(native_file)
                    finally:
                        temp.unlink(missing_ok=True)
        except (OSError, ValueError) as error:
            scope = f"{world_dir.name}/{branch}/{planet_id}"
            print(f"\n  WARNING: TD inputs unavailable for {scope}: {error}")
            td_out.unlink(missing_ok=True)
            record.pop("td", None)
        else:
            # ``or`` keeps the short circuit: a still-shared packet is not written.
            if td_shared or _write_map_bytes(td_packet, td_out, td_root_out):
                shared_files.append(f"{planet_id}/td-source.msgpack")
            if "td" in record:
                # Absent means identical to root (dropped now or by an earlier
                # export); remember root's copy so the verdict can be rechecked.
                record["td"]["root_shared"] = (
                    _file_identity(td_root_out) if not td_out.exists() else None
                )

        # Copy yearly climate descriptors (UCC-01), if present.
        yearly_msgpack = manager.find_map_artifact(planet_id, "climate_yearly_msgpack")
        if yearly_msgpack is None:
            (planet_out / "climate_yearly.msgpack").unlink(missing_ok=True)
        if yearly_msgpack is not None and _write_map_copy(
            yearly_msgpack,
            planet_out / "climate_yearly.msgpack",
            root_planet_out / "climate_yearly.msgpack" if root_planet_out is not None else None,
        ):
            shared_files.append(f"{planet_id}/climate_yearly.msgpack")

        # Export map metadata (map.yaml → meta.json) + result-contract metadata
        # (format_version + time convention, CONTRACT-01).
        mesh_src = _inherit("mesh_combined")
        # Publish the same mesh archive the API serves. An older source
        # is read through the engine's decoder and written in the current format.
        from dreamulator.map.export import save_surface_grid

        displayed_cells = None
        for filename in (GEOMETRY_FILENAME, FIELDS_FILENAME):
            (planet_out / filename).unlink(missing_ok=True)
        if mesh_src is not None:
            fingerprint = _mesh_export_fingerprint(mesh_src)
            cells = _reusable_mesh_cells(record, fingerprint, planet_out)
            if cells is None:
                target = planet_out / MESH_FILENAME
                try:
                    payload = decode_mesh_payload(mesh_src.read_bytes())
                    cells = int(payload["num_cells"])
                    if payload.get("format") == CUBE_FORMAT:
                        column_surface(payload)
                    if payload.get("format") in (MESH_FORMAT, CUBE_FORMAT):
                        shutil.copy2(mesh_src, target)
                    else:
                        save_surface_grid(target, payload)
                except Exception:
                    target.unlink(missing_ok=True)
                    print(f"\n  WARNING: {mesh_src} is not a loadable mesh (possible LFS pointer)")
                    cells = None
            displayed_cells = cells
            record.pop("shared", None)
            if cells is None:
                for key in ("fingerprint", "num_cells"):
                    record.pop(key, None)
            else:
                record.update(fingerprint=fingerprint, num_cells=cells)
        map_yaml = _inherit("map_yaml")
        if map_yaml is not None:
            meta = load_yaml(map_yaml)
            if meta:
                meta = map_metadata_result(meta, has_mesh=mesh_src is not None)
                if (meta.get("terrain_product") or {}).get("authority") == "simulation" and (
                    mesh_src is None or not meta.get("simulation_grid")
                ):
                    raise ValueError(f"Missing terrain simulation grid for {planet_id}")
                if settlements and settlements.get("planet", {}).get("id") == planet_id:
                    grid_id = (meta.get("simulation_grid") or {}).get("id")
                    if (settlements.get("inputs") or {}).get("grid_id") != grid_id:
                        raise ValueError(
                            f"Settlement grid mismatch for {planet_id}. Rebuild civilization."
                        )
                meta["koppen"] = koppen
                from dreamulator.map.cube_display import display_source, encode_cube
                from dreamulator.map.terrain_truth import read_cube_codes

                if display := display_source(sources, meta):
                    spec = display.source
                    codes = read_cube_codes(display.directory, display.meta)
                    for size in sorted({spec["preview"], spec["size"]}):
                        filename = f"cube-{spec['revision']}-{size}.bin"
                        inherited = root_planet_out / filename if root_planet_out else None
                        if _write_map_bytes(
                            encode_cube(codes, size), planet_out / filename, inherited
                        ):
                            shared_files.append(f"{planet_id}/{filename}")
                    meta["cube_terrain"] = spec
                    del codes
                if _export_elevation_preview(elevation_src, planet_out, root_planet_out):
                    meta["elevation_preview"] = True
                    if not (planet_out / "elevation-preview.png").exists():
                        shared_files.append(f"{planet_id}/elevation-preview.png")
                surface = _export_explore_surface(
                    planet_out, root_planet_out, displayed_cells, elevation_src
                )
                if surface:
                    meta["explore_surface"] = surface
                    if not (planet_out / SURFACE_FILENAME).exists():
                        shared_files.append(f"{planet_id}/{SURFACE_FILENAME}")
                # Hash the actual exported bytes, including converted legacy meshes.
                if release:
                    import hashlib

                    hashes = {}
                    for name, asset in (
                        ("truth.png", truth_png),
                        (MESH_FILENAME, planet_out / MESH_FILENAME if displayed_cells else None),
                    ):
                        if asset is not None:
                            with asset.open("rb") as stream:
                                hashes[name] = hashlib.file_digest(stream, "sha256").hexdigest()
                    meta["asset_sha256"] = hashes
                meta["static_layers"] = {
                    "monthly_fields": _monthly_fields(monthly_msgpack),
                    "yearly": yearly_msgpack is not None,
                    "settlements": has_settlements,
                    "network": has_network,
                    "shipping": has_shipping,
                    "naming_regions": has_naming_regions,
                }
                from dreamulator.media.cloud_atlas import atlas_metadata, atlas_path

                if mesh_src is not None:
                    atlas = atlas_path(mesh_src, float(meta.get("radius_km") or 6371))
                    if atlas.is_file():
                        _write_map_bytes(atlas.read_bytes(), planet_out / "cloud-atlas.png", None)
                        meta["cloud_atlas"] = atlas_metadata()
                terrain_dir = planet_out / PYRAMID_DIRECTORY
                terrain = None if release else published_terrain(manager, planet_id)
                if terrain is not None:
                    for asset in terrain.assets:
                        _write_map_copy(terrain.root / asset, terrain_dir / asset, None)
                    _write_map_bytes(terrain.manifest, terrain_dir / "native.json", None)
                    meta["native_refinement"] = terrain.metadata
                else:
                    (terrain_dir / "native.json").unlink(missing_ok=True)
                    shutil.rmtree(terrain_dir / "assets", ignore_errors=True)
                if _export_region_assets(
                    manager,
                    planet_id,
                    terrain_dir,
                    release=release,
                    pins=pins.pop(planet_id, {}),
                    settlements=settlements,
                    meta=meta,
                ):
                    meta["region_sheets"] = True
                    meta["flight_sheets"] = True
                shutil.rmtree(terrain_dir / "preview", ignore_errors=True)
                if not release:
                    for asset, path in published_preview(manager, planet_id).items():
                        _write_map_copy(path, terrain_dir / asset, None)
                for empty in (terrain_dir / "windows", terrain_dir):
                    if empty.is_dir() and not any(empty.iterdir()):
                        empty.rmdir()
                if _write_map_bytes(
                    json.dumps(meta, ensure_ascii=False, separators=(",", ":"), default=str).encode(
                        "utf-8"
                    ),
                    planet_out / "meta.json",
                    root_planet_out / "meta.json" if root_planet_out is not None else None,
                ):
                    shared_files.append(f"{planet_id}/meta.json")

        _export_browser_trial(world_dir, planet_id, branch, planet_out, mesh_src, displayed_cells)
        _write_export_record(planet_out, record)

        # Only the root supplies an empty default. A branch may inherit a real
        # catalog, or explicitly override it with an empty heightmap catalog.
        plates = _inherit("plates_json")
        if plates is not None or branch is None:
            rows = read_plate_records(plates) if plates is not None else []
            payload = encode_plates(display_plates(rows, plates))
            if _write_map_bytes(
                payload,
                planet_out / "plates.json",
                root_planet_out / "plates.json" if root_planet_out is not None else None,
            ):
                shared_files.append(f"{planet_id}/plates.json")

        for directory in sources:
            src_path = directory / "voronoi.json"
            if not src_path.is_file():
                continue
            try:
                data = sanitize_nonfinite(json.loads(src_path.read_text(encoding="utf-8")))
            except (json.JSONDecodeError, UnicodeDecodeError):
                print(
                    f"\n  WARNING: {src_path} is not valid JSON (possible LFS pointer) — skipping"
                )
                break
            if _write_map_bytes(
                json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8"),
                planet_out / "voronoi.json",
                root_planet_out / "voronoi.json" if root_planet_out is not None else None,
            ):
                shared_files.append(f"{planet_id}/voronoi.json")
            break

    # Write maps index (always, even when empty — the frontend's branch→root
    # fallback requests this path and a missing file is pure 404 noise)
    maps_out_dir.mkdir(parents=True, exist_ok=True)
    if pins:
        raise ValueError(f"Missing map metadata for featured cities: {sorted(pins)}")
    with maps_out_dir.joinpath("maps.json").open("w", encoding="utf-8") as f:
        json.dump(planets_with_maps, f, ensure_ascii=False)

    # Only branches deduplicate; root has nothing to point at.
    if branch is not None:
        with maps_out_dir.joinpath("shared.json").open("w", encoding="utf-8") as f:
            json.dump(sorted(shared_files), f, ensure_ascii=False)

    return planets_with_maps


def _civ_territory_default() -> dict[str, object]:
    return {
        "countries": [],
        "snapshots": [],
        "active_snapshot": None,
        "assignments": {},
    }


def _write_branch_defaults(branch_out_dir: Path, branch_data: dict) -> None:
    """Write empty placeholder JSON files for data a branch doesn't have.

    Prevents 404 console noise when the frontend queries for optional data
    (civ_territory, settlements, maps) on branches that don't have it.
    """
    defaults = {
        "civ_territory": _civ_territory_default(),
        "settlements": None,
        "galaxy_neighborhood": None,
    }
    for key, default_value in defaults.items():
        if key not in branch_data:
            out_file = branch_out_dir / f"{key}.json"
            if not out_file.exists():
                with out_file.open("w", encoding="utf-8") as f:
                    json.dump(default_value, f, ensure_ascii=False)

    # maps/maps.json (inside maps/ subdirectory)
    maps_json = branch_out_dir / "maps" / "maps.json"
    if not maps_json.exists():
        maps_json.parent.mkdir(parents=True, exist_ok=True)
        with maps_json.open("w", encoding="utf-8") as f:
            json.dump([], f)


def _export_cities(
    world_dir: Path, out_dir: Path, branch: str | None = None, settlements: dict | None = None
) -> None:
    """Export generated city plans and their compact catalog for static reads."""
    from dreamulator.city.catalog import apply_settlement_names, city_catalog_from_derived_dir

    resolver = LayerResolver(world_dir, branch)
    derived_dir = resolver.find_derived_dir("civilization")
    out_dir.mkdir(parents=True, exist_ok=True)
    catalog = city_catalog_from_derived_dir(derived_dir)
    apply_settlement_names(catalog, settlements)
    with (out_dir / "cities.json").open("w", encoding="utf-8") as f:
        json.dump(catalog, f, ensure_ascii=False, separators=(",", ":"))
    cities_out = out_dir / "cities"
    source_dir = derived_dir / "cities" if derived_dir is not None else None
    if source_dir is None or not source_dir.is_dir():
        shutil.rmtree(cities_out, ignore_errors=True)
        return
    cities_out.mkdir(parents=True, exist_ok=True)
    keep = {f"{entry['settlement_key']}.json" for entry in catalog["cities"]}
    for stale in cities_out.glob("*.json"):
        if stale.name not in keep:
            stale.unlink(missing_ok=True)
    for name in sorted(keep):
        shutil.copyfile(source_dir / name, cities_out / name)


def _export_civmap_reference(
    world_dir: Path,
    world_out_dir: Path,
) -> None:
    """Export shared reference boundaries from the same location as the live API."""
    manager = CivMapManager(world_dir)
    ref_dir = manager.reference_dir()
    levels = manager.list_available_levels()
    civmap_out = world_out_dir / "civmap"
    civmap_out.mkdir(parents=True, exist_ok=True)

    # The civilization tab also checks the level index for worlds without boundaries.
    meta: dict = {}
    if ref_dir is not None and levels:
        for level in levels:
            shutil.copyfile(ref_dir / f"{level}.geojson", civmap_out / f"{level}.geojson")
        meta_src = ref_dir / "metadata.json"
        if meta_src.exists():
            with meta_src.open("r", encoding="utf-8") as f:
                meta = json.load(f)
    level_metadata = meta.get("levels", {})
    meta["levels"] = {level: level_metadata.get(level, {}) for level in levels}
    with civmap_out.joinpath("metadata.json").open("w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False, separators=(",", ":"))

    # Generate and export country→province mapping from ADM1
    if "adm1" in levels:
        mapping = manager.get_country_province_mapping()
        with civmap_out.joinpath("mapping.json").open("w", encoding="utf-8") as f:
            json.dump(mapping, f, ensure_ascii=False)


def export_world(world_dir: Path, skip_branches: set[str] | None = None) -> dict:
    """Export all data for a single world (root, no branch).

    Saved local climate trials are private world data. The public static export
    excludes them; the full world snapshot preserves them.

    Returns a dict with keys:
      - world: world.yaml contents
      - branches: list of branch metadata (excluding ``skip_branches``)
      - stellar, habitable_zones, planets, climate, ecology, civilizations (from _export_layer_data)
    """
    result: dict = {}
    skip = skip_branches or set()

    # 1. World config (world.yaml) — keep the same layer summary fields as the live API.
    world_data = load_yaml(world_dir / "world.yaml")
    if world_data is None:
        print(f"  WARNING: {world_dir.name}/world.yaml not found, skipping")
        return result
    layers = world_data.get("layers")
    if isinstance(layers, dict) and layers:
        from dreamulator.world_layer_status import enrich_layer_summaries

        seed = (world_data.get("seed") or {}).get("seed")
        world_data["layers"] = enrich_layer_summaries(
            world_dir, layers, seed=seed if isinstance(seed, int) else None, snapshot=True
        )
    result["world"] = world_data

    # 2. Only publish the live catalog. Never export private branch-history blobs or manifests.
    branches: list[dict] = []
    branches_dir = world_dir / "branches"
    if branches_dir.exists():
        for branch_dir in sorted(branches_dir.iterdir()):
            if branch_dir.is_symlink() or branch_dir.is_junction():
                continue
            if not branch_dir.is_dir() or branch_dir.name in skip:
                continue
            branch_yaml = branch_dir / "branch.yaml"
            if branch_yaml.exists():
                branch_data = load_yaml(branch_yaml)
                if branch_data:
                    branches.append(branch_data)
    result["branches"] = branches

    # 3. Layer data (root world, no branch)
    result.update(_export_layer_data(world_dir, branch=None))

    return result


def _upgrade_reports(world: Path, branch: str | None = None) -> dict:
    """Publish comparisons without exporting private input files or allowing writes."""
    from dreamulator.world_manager import WorldManager, _templates_dir
    from dreamulator.world_upgrade import inspect_inputs

    reports = {}
    for info in WorldManager.list_templates(starters_only=True):
        report = inspect_inputs(world, _templates_dir() / info.id, branch)
        # Disk capacity, authored document counts and branch inventories are local only.
        report.pop("migration", None)
        report.pop("terrain_reuse", None)
        reports[info.id] = {**report, "options": []}
    return reports


def _export_starter_templates(output_dir: Path) -> None:
    """Export the same template metadata used to validate creation JSON in either UI.

    Project copies read private storage directly. Published worlds remain read-only.
    """
    templates = {}
    for info in WorldManager.list_templates(starters_only=True):
        info.precision.validate_grid(info.num_nodes, allow_truth=False)
        source = _templates_dir() / info.id
        root = yaml.safe_load((source / "world.yaml").read_text(encoding="utf-8"))
        inputs = {
            path.relative_to(source).as_posix(): path.read_text(encoding="utf-8")
            for path in sorted(source.glob("layers/*/input/*.yaml"))
        }
        if info.parameter_defaults and "layers/geological/input/planets.yaml" not in inputs:
            raise ValueError(f"Missing starter planet inputs for {info.id}")
        templates[info.id] = {"info": info.model_dump(), "root": root, "inputs": inputs}
    (output_dir / "starter-templates.json").write_text(
        json.dumps(templates, ensure_ascii=False), encoding="utf-8"
    )
    (output_dir / "world-grid-defaults.json").write_text(
        json.dumps(
            {
                "climate_fields": CLIMATE_PARAMETER_FIELDS,
                "num_cells": TerrainPipelineConfig().num_nodes,
                "min_cells": MIN_BUILD_CELLS,
                "max_cells": MAX_BUILD_CELLS,
                "planet": {
                    key: Planet.model_fields[key].default
                    for key in ("rotation_period_days", "albedo")
                },
            }
        ),
        encoding="utf-8",
    )


def _write_worlds_index(output_dir: Path, source_names: set[str]) -> tuple[list[str], list[str]]:
    """Write ``worlds.json``; return the indexed names and the stale outputs.

    A partial ``--worlds`` export must keep the other already-exported worlds
    reachable, so the index lists every output directory that holds a
    ``world.json`` — but only for worlds that still exist in the source: a
    deleted world drops out even while its old output lingers.  Stale output
    directories are reported, never removed here.
    """
    worlds_dir = output_dir / "worlds"
    present = sorted(
        entry.name
        for entry in worlds_dir.iterdir()
        if entry.is_dir() and not entry.name.startswith(".") and (entry / "world.json").is_file()
    )
    names = [name for name in present if name in source_names]
    with (output_dir / "worlds.json").open("w", encoding="utf-8") as f:
        json.dump(names, f, ensure_ascii=False)
    return names, [name for name in present if name not in source_names]


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Export static world data and browser climate inputs, but not local results."
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=None,
        help="Output directory (default: frontend/public/data)",
    )
    parser.add_argument(
        "--worlds",
        nargs="*",
        default=None,
        help="Specific worlds to export (default: all)",
    )
    parser.add_argument(
        "--release",
        action="store_true",
        help="Use only packaged featured windows and require every city pin to resolve.",
    )
    args = parser.parse_args()

    import os

    root = find_project_root()
    env_dir = os.environ.get("DREAMULATOR_DATA_DIR")
    worlds_dir = Path(env_dir).resolve() if env_dir else root / "data" / "worlds"
    output_dir = args.output or (root / "frontend" / "public" / "data")

    if not worlds_dir.exists():
        print(f"ERROR: worlds directory not found at {worlds_dir}", file=sys.stderr)
        sys.exit(1)

    # Create output directory
    output_dir.mkdir(parents=True, exist_ok=True)
    _export_starter_templates(output_dir)
    _export_browser_solver(root, output_dir)
    _export_sky_solver(root, output_dir)

    # Discover worlds
    all_worlds = sorted(
        d.name for d in worlds_dir.iterdir() if d.is_dir() and not d.name.startswith(".")
    )
    source_names = set(all_worlds)

    if args.worlds:
        # Filter to requested worlds
        selected = set(args.worlds)
        unknown = selected - set(all_worlds)
        if unknown:
            print(f"WARNING: unknown worlds: {unknown}", file=sys.stderr)
        all_worlds = [w for w in all_worlds if w in selected]

    if not all_worlds:
        print("No worlds to export.")
        sys.exit(0)

    print(f"Exporting {len(all_worlds)} world(s) to {output_dir}/")

    # Export each world
    for world_name in all_worlds:
        world_dir = worlds_dir / world_name
        print(f"  {world_name}...", end=" ", flush=True)

        local_only = _local_only_branches(root, world_dir)
        data = export_world(world_dir, skip_branches=local_only)
        if not data:
            print("SKIPPED (no world.yaml)")
            continue

        # Write each data type as a separate JSON file
        world_out_dir = output_dir / "worlds" / world_name
        world_out_dir.mkdir(parents=True, exist_ok=True)

        # Publish actual grid sizes in map metadata. The live build-grid preview
        # is not exported because a static site cannot start a build.
        maps_out_dir = world_out_dir / "maps"
        # Climate adopted in the API app is part of the normal map products.
        map_planets = _export_map_data(
            world_dir,
            maps_out_dir,
            release=args.release,
            settlements=data.get("settlements"),
            has_shipping=bool((data.get("shipping") or {}).get("routes")),
            has_network=bool(data.get("roads") and data.get("districts")),
            has_naming_regions=bool(
                ((data.get("settlements") or {}).get("naming") or {}).get("regions")
            ),
            has_settlements=bool((data.get("settlements") or {}).get("settlements")),
        )

        data["upgrade"] = _upgrade_reports(world_dir)
        for key, value in data.items():
            out_file = world_out_dir / f"{key}.json"
            with out_file.open("w", encoding="utf-8") as f:
                json.dump(value, f, ensure_ascii=False, separators=(",", ":"), default=str)
        if "settlements" not in data:
            # Match branches and the API: worlds without a civilization build
            # answer null instead of causing a 404 fetch on global map pages.
            with (world_out_dir / "settlements.json").open("w", encoding="utf-8") as f:
                json.dump(None, f)
        if "civ_territory" not in data:
            # Match branch defaults: static clients always fetch this optional
            # file, so publish an empty territory instead of a missing file.
            with (world_out_dir / "civ_territory.json").open("w", encoding="utf-8") as f:
                json.dump(_civ_territory_default(), f, ensure_ascii=False)
        _export_cities(world_dir, world_out_dir, branch=None, settlements=data.get("settlements"))

        # Export CivMap reference data (GeoJSON + mapping)
        _export_civmap_reference(world_dir, world_out_dir)

        # Export per-branch data (with _inherit: true merge)
        branch_count = 0
        branches_dir = world_dir / "branches"
        if branches_dir.exists():
            for branch_dir in sorted(branches_dir.iterdir()):
                if branch_dir.is_symlink() or branch_dir.is_junction():
                    continue
                if not (branch_dir / "branch.yaml").is_file():
                    continue
                branch_name = branch_dir.name
                if branch_name in local_only:
                    continue
                branch_data = _export_layer_data(world_dir, branch=branch_name)
                branch_data["upgrade"] = _upgrade_reports(world_dir, branch_name)
                branch_out_dir = world_out_dir / "branches" / branch_name
                # Always create branch dir with empty placeholders
                # to avoid 404 console noise in static mode
                branch_out_dir.mkdir(parents=True, exist_ok=True)
                # Export branch-specific map data
                branch_maps_out = branch_out_dir / "maps"
                branch_map_planets = _export_map_data(
                    world_dir,
                    branch_maps_out,
                    release=args.release,
                    settlements=branch_data.get("settlements"),
                    branch=branch_name,
                    root_maps_out=maps_out_dir,
                    has_shipping=bool((branch_data.get("shipping") or {}).get("routes")),
                    has_network=bool(branch_data.get("roads") and branch_data.get("districts")),
                    has_naming_regions=bool(
                        ((branch_data.get("settlements") or {}).get("naming") or {}).get("regions")
                    ),
                    has_settlements=bool((branch_data.get("settlements") or {}).get("settlements")),
                )
                for key, value in branch_data.items():
                    out_file = branch_out_dir / f"{key}.json"
                    with out_file.open("w", encoding="utf-8") as f:
                        json.dump(value, f, ensure_ascii=False, separators=(",", ":"), default=str)
                # Write empty defaults for missing data
                _write_branch_defaults(branch_out_dir, branch_data)
                _export_cities(
                    world_dir,
                    branch_out_dir,
                    branch=branch_name,
                    settlements=branch_data.get("settlements"),
                )
                if branch_data or branch_map_planets:
                    branch_count += 1

        print(
            f"OK ({len(data)} files, {len(map_planets)} map(s), {branch_count} branch(es))",
            flush=True,
        )

    # Write worlds index
    index_file = output_dir / "worlds.json"
    indexed, stale = _write_worlds_index(output_dir, source_names)

    print(f"\nDone! Worlds index: {index_file}")
    print(f"Total: {len(all_worlds)} world(s) exported, {len(indexed)} world(s) indexed.")
    for name in stale:
        stale_dir = output_dir / "worlds" / name
        print(f"WARNING: stale output for a deleted world, not indexed: {stale_dir}")


if __name__ == "__main__":
    main()
