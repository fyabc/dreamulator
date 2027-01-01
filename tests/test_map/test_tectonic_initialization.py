"""Exercise the continuous template path through normal stages and their persistent products."""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import asdict, replace
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest
import yaml
from scipy.spatial import cKDTree

from dreamulator.engine.geological import GeologicalEngine
from dreamulator.map.fault_surface import FaultInputs, fault_bands, rift_opening, shear_response
from dreamulator.map.fold_fronts import (
    _profile_neighbours,
    _profiles,
    fold_exchange,
    joined_ends,
    shortening_fronts,
)
from dreamulator.map.geography import GeographyFeature, GeographySpec
from dreamulator.map.layout import PlanetLayout
from dreamulator.map.mountain_raster import (
    _front_endpoints,
    _pixel_index,
    _receipts,
    _separated_points,
)
from dreamulator.map.orogen_surface import mountain_sources
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.map.plate_generator import uses_material_plates
from dreamulator.map.ridge_relays import _relay
from dreamulator.map.ridge_surface import (
    SeafloorInputs,
    _exchange,
    _pixel_clock,
    _positions,
    _ridge_runs,
    _spread,
    join_gradients,
)
from dreamulator.map.subduction_polarity import SubductionPolarity
from dreamulator.map.subduction_surface import _arc_feed, arc_edifices, subduction_bands
from dreamulator.map.tectonic_archive import ARCHIVE_VERSION
from dreamulator.map.tectonic_contacts import (
    ContactKind,
    PolarityBasis,
    _arc_sources,
    _classify,
    _polarity,
)
from dreamulator.map.tectonic_initialization import (
    _CRUST_STREAM,
    _margin_preference,
    continental_cores,
    crust_sources,
    initialize_tectonics,
    offshore_sources,
)
from dreamulator.map.terrain_cache import CacheConfig, build_stage_fingerprint
from dreamulator.map.terrain_pipeline import run_terrain_pipeline
from dreamulator.map.terrain_source_export import load_terrain_source_fields
from dreamulator.map.terrain_truth import read_truth
from dreamulator.map.terrane import triangle_area_sr
from dreamulator.world_manager import WorldManager


def test_earthlike_terrain_documents_every_setting_and_matches_advanced_defaults():
    path = Path("data/templates/earthlike/layers/geological/input/terrain_config.yaml")
    text = path.read_text(encoding="utf-8")
    sample = yaml.safe_load(text)
    settings = TerrainPipelineConfig.from_yaml(path)
    assert sample["advanced"] == asdict(TerrainPipelineConfig().advanced)
    assert settings == TerrainPipelineConfig.from_dict(asdict(settings))
    assert settings == TerrainPipelineConfig.from_dict(
        {key: value for key, value in sample.items() if key != "advanced"}
    )
    lines = text.splitlines()
    for index, line in enumerate(lines):
        if re.match(r"^ +\w+: .+", line):
            assert re.match(r"^ +# .*?[\u4e00-\u9fff]", lines[index - 1]), line


@pytest.mark.parametrize(
    "data",
    [
        None,
        {"typo": 1},
        {"interior_scale_km": 0},
        {"plain_extent": -1},
        {"plain_roughness": 3.1},
        {"seamount_density": True},
        {"root_erosion_my": float("nan")},
        {"arc_offset_variation": 1.1},
        {"valleys_720m": []},
        {"valleys_720m": {"erosion_my": -1}},
        {"valleys_720m": {"retreat_my": "4"}},
        {"valleys_720m": {"typo": 1}},
    ],
)
def test_invalid_advanced_controls_fail_at_load(data):
    with pytest.raises(ValueError, match="advanced"):
        TerrainPipelineConfig.from_dict({"advanced": data})


def test_advanced_overrides_bind_only_the_required_upstream_stages():
    base = TerrainPipelineConfig(plate_algorithm="material", tectonic_mode="quick")
    for values, stage in (
        ({"continental_taper": 0}, "plates"),
        ({"arc_offset_variation": 0}, "boundaries"),
        ({"root_erosion_my": 1}, "truth"),
        ({"plain_extent": 0}, "truth"),
        ({"plain_roughness": 2}, "truth"),
        ({"valleys_720m": {"retreat_my": 2}}, "truth"),
    ):
        advanced = TerrainPipelineConfig.from_dict({"advanced": values}).advanced
        assert (
            TerrainPipelineConfig.from_planet_config({"terrain": {"advanced": values}}).advanced
            == advanced
        )
        changed = replace(base, advanced=advanced)
        assert build_stage_fingerprint(stage, base) != build_stage_fingerprint(stage, changed)
        if stage != "plates":
            assert build_stage_fingerprint("plates", base) == build_stage_fingerprint(
                "plates", changed
            )


@pytest.mark.parametrize("source", ["templates/earthlike", "worlds/demo"])
def test_earthlike_and_demo_default_to_material_plates(source):
    path = Path("data") / source / "layers/geological/input/terrain_config.yaml"
    config = TerrainPipelineConfig.from_yaml(path, world_seed=42)
    assert config.seed == 42 and uses_material_plates(config)
    assert config.effective_anchor_weight == 0.35
    fast = replace(config, plate_algorithm="cortial2019")
    assert fast.effective_anchor_weight == TerrainPipelineConfig().effective_anchor_weight == 0.6
    assert not uses_material_plates(fast)


@pytest.fixture
def material_input(tmp_path):
    world = WorldManager(tmp_path).create_world(
        "material-test", seed=0, template="earthlike", plate_algorithm="material"
    )
    return world / "layers/geological/input"


def test_earthlike_material_plates_independent_of_grid_and_truth(material_input):
    config = TerrainPipelineConfig.from_yaml(material_input / "terrain_config.yaml", world_seed=0)
    assert config.seed == 0 and uses_material_plates(config)
    assert config.crust_microcontinent_sampling["material_fraction"] == 0.06
    assert config.effective_anchor_weight == 0.35
    assert replace(config, tectonic_mode="evolving").effective_anchor_weight == 0.6
    assert uses_material_plates(replace(config, num_nodes=1000, truth_enabled=False))
    assert not uses_material_plates(replace(config, tectonic_mode="evolving"))
    assert not uses_material_plates(replace(config, plate_algorithm="cortial2019"))
    for field in ("orogen_relief_strength", "orogen_relief_localization"):
        edited = replace(config, **{field: 0.0})
        assert build_stage_fingerprint("boundaries", edited) == build_stage_fingerprint(
            "boundaries", config
        )
        assert build_stage_fingerprint("terrain", edited) != build_stage_fingerprint(
            "terrain", config
        )
    for field, value in (("tectonic_mode", "evolving"), ("radius_km", 6000), ("seed", 1)):
        edited = replace(config, **{field: value})
        assert build_stage_fingerprint("plates", edited) != build_stage_fingerprint(
            "plates", config
        )
    for field in ("truth_width", "truth_height", "island_arc_center_offset_km"):
        edited = replace(config, **{field: getattr(config, field) * 2})
        assert build_stage_fingerprint("plates", edited) == build_stage_fingerprint(
            "plates", config
        )
        assert build_stage_fingerprint("boundaries", edited) != build_stage_fingerprint(
            "boundaries", config
        )


def test_continental_budget_samples_radius_and_preserves_total_area():
    config = TerrainPipelineConfig(seed=73, continent_count=4, continent_size_variety=0.3)
    ordinary = continental_cores(config)
    rng = np.random.default_rng([config.seed, _CRUST_STREAM, 2])
    radii = np.exp(rng.uniform(-0.3, 0.3, 4))
    np.testing.assert_allclose(ordinary.shares / ordinary.shares[0], (radii / radii[0]) ** 2)
    assert ordinary.shares.sum() == pytest.approx(ordinary.target)


def test_group_taper_conserves_core_and_margin_budgets_without_turning_sources():
    config = TerrainPipelineConfig(seed=42, continent_count=4, plate_algorithm="material")
    cores = continental_cores(config)
    sources = crust_sources(config, cores, cores.shares)
    pieces, _ = offshore_sources(config, sources, cores.shares)
    assert pieces.graded(0) is pieces
    original = pieces.seeds.shares.copy()
    for strength in (1.0, 2.0):
        graded = pieces.graded(strength)
        assert np.all(graded.seeds.shares > 0)
        assert not np.allclose(graded.seeds.shares, original)
        np.testing.assert_array_equal(graded.seeds.axes, pieces.seeds.axes)
        np.testing.assert_array_equal(graded.seeds.centres, pieces.seeds.centres)
        np.testing.assert_array_equal(
            graded.seeds.shares[len(sources.names) :], original[len(sources.names) :]
        )
        for selected in (pieces.is_core, ~pieces.is_core):
            groups = pieces.groups[selected]
            np.testing.assert_allclose(
                np.bincount(groups, graded.seeds.shares[selected]),
                np.bincount(groups, original[selected]),
                rtol=1e-13,
            )
    np.testing.assert_array_equal(pieces.seeds.shares, original)


def test_detached_crust_has_one_budget_and_an_independent_seed_stream():
    config = TerrainPipelineConfig(seed=73, continent_count=4, plate_algorithm="material")
    cores = continental_cores(config)
    sources = crust_sources(config, cores, cores.shares)
    default_pieces, default_budgets = offshore_sources(config, sources, cores.shares)
    assert len(default_pieces.names) > len(sources.names)
    assert default_budgets[len(cores.shares) :].sum() == pytest.approx(0.06 * cores.target)
    for disabled in ({"material_fraction": 0.0}, {"count": {"min": 0, "max": 0}}):
        inactive = replace(config, crust_microcontinent_sampling=disabled)
        assert offshore_sources(inactive, sources, cores.shares)[0] is sources
    policy = {"count": {"min": 3, "max": 3}, "material_fraction": 0.06}
    custom = replace(config, crust_microcontinent_sampling=policy)
    assert build_stage_fingerprint("plates", config) != build_stage_fingerprint("plates", custom)
    pieces, budgets = offshore_sources(custom, sources, cores.shares)
    assert len(pieces.names) == len(sources.names) + 3
    assert budgets.sum() == pytest.approx(cores.target)
    assert budgets[-3:].sum() == pytest.approx(0.06 * cores.target)
    np.testing.assert_allclose(np.bincount(pieces.groups, weights=pieces.seeds.shares), budgets)
    np.testing.assert_array_equal(pieces.seeds.centres[:-3], sources.seeds.centres)
    np.testing.assert_array_equal(
        pieces.seeds.centres, offshore_sources(custom, sources, cores.shares)[0].seeds.centres
    )
    np.testing.assert_allclose(
        np.sum(pieces.seeds.axes * pieces.seeds.centres, axis=1), 0, atol=1e-12
    )
    with pytest.raises(ValueError, match="material_fraction"):
        offshore_sources(
            replace(config, crust_microcontinent_sampling={"material_fraction": 1}),
            sources,
            cores.shares,
        )


def test_concurrent_core_budgets_let_the_first_group_keep_ties(monkeypatch):
    from dreamulator.map import tectonic_initialization as initialization

    config = TerrainPipelineConfig(seed=31, continent_count=5)
    cores = continental_cores(config)

    def tied_fields(radius, points, rng, centre, *args, **kwargs):
        return points[:, 0], None

    monkeypatch.setattr(initialization, "_compound_nucleus_field", tied_fields)
    for workers in (1, 3):
        monkeypatch.setattr(
            initialization, "worker_budget", lambda *args, count=workers, **kwargs: count
        )
        actual = initialization.core_budgets(config, cores)
        np.testing.assert_array_equal(actual, [cores.target, 0, 0, 0, 0])


def test_material_anchor_defaults_follow_solver_and_cache_explicit_weights():
    config = TerrainPipelineConfig.from_dict(
        {"plates": {"plate_algorithm": "material", "tectonic_mode": "quick"}}
    )
    assert config.effective_anchor_weight == 0.35
    fingerprint = build_stage_fingerprint("plates", config)
    assert build_stage_fingerprint("plates", replace(config, anchor_weight=0.35)) == fingerprint
    for weight in (0.0, 0.6, 1.0):
        custom = replace(config, anchor_weight=weight)
        assert custom.effective_anchor_weight == weight
        assert build_stage_fingerprint("plates", custom) != fingerprint


def test_authored_material_anchors_keep_their_frame_and_measure_actual_areas():
    land = GeographyFeature(name="west", lon=0, lat=0, radius_deg=70)
    sea = GeographyFeature(name="east", lon=180, lat=0, radius_deg=70, strength=-1)
    spec = GeographySpec(features=[land, sea], land_fraction_target=0.32)
    config = TerrainPipelineConfig(
        seed=7,
        radius_km=1100,
        num_plates=9,
        continent_count=3,
        plate_algorithm="material",
        geography=spec,
        tectonic_mode="quick",
        anchor_weight=0.85,
    )
    assert uses_material_plates(config)
    points = np.array([[1.0, 0, 0], [-1.0, 0, 0]])
    first = initialize_tectonics(config, points)
    np.testing.assert_array_equal(first.owner > 0, [True, False])
    atlas = first.atlas
    assert not len(atlas.margin.angles) and not len(atlas.joints.angles)
    np.testing.assert_array_equal(atlas.rotation, np.eye(3))
    areas = triangle_area_sr(atlas.mesh.vertices[atlas.mesh.triangles]) / (4 * np.pi)
    shares = np.bincount(atlas.source, weights=areas, minlength=len(atlas.sources.names) + 1)
    np.testing.assert_allclose(shares[1:], atlas.sources.seeds.shares, atol=1e-12)
    assert shares[0] == pytest.approx(0.68)
    overlay = spec.model_copy(update={"overlays": [sea.model_copy(update={"lon": 0})]})
    other = initialize_tectonics(
        replace(
            config,
            num_nodes=900,
            geography=overlay,
            crust_microcontinent_sampling={"material_fraction": 0.06},
        ),
        np.eye(3),
    )
    np.testing.assert_array_equal(atlas.mesh.vertices, other.atlas.mesh.vertices)
    np.testing.assert_array_equal(atlas.source, other.atlas.source)
    np.testing.assert_array_equal(first.omega_rad_yr, other.omega_rad_yr)


def test_material_raster_cut_survives_flat_scores_and_cache_changes(tmp_path):
    config = TerrainPipelineConfig(
        seed=7,
        radius_km=1100,
        num_nodes=300,
        num_plates=9,
        continent_count=2,
        plate_algorithm="material",
        geography=GeographySpec(),
        tectonic_mode="quick",
        anchor_weight=1,
    )
    raster = np.ones((8, 16))
    raster[:, :8] = -1
    states = []
    for image in (raster, -raster):
        result = run_terrain_pipeline(
            config,
            tmp_path,
            stages=["mesh", "plates", "tectonics"],
            cache=CacheConfig(enabled=True),
            geography_raster=image,
        )
        state = result.initial_tectonics
        assert state is not None
        land = np.array([cell.crust_type == "continental" for cell in result.mesh.cells])
        np.testing.assert_array_equal(land, state.owner > 0)
        assert land.any()
        states.append(result.mesh.cell_xyz[land, 2].mean())
    assert states[0] > 0 and states[1] < 0


def test_material_margins_precede_sampling_and_conserve_each_source():
    config = TerrainPipelineConfig(
        seed=7,
        radius_km=1100,
        num_plates=9,
        continent_count=2,
        crust_nucleus_satellite_min=1,
        crust_nucleus_satellite_max=1,
        crust_nucleus_edge_warp=0.14,
        crust_nucleus_coast_meander=0.18,
    )
    sample = np.eye(3)
    first = initialize_tectonics(config, sample)
    overlay = GeographySpec(overlays=[GeographyFeature(name="bay", lat=0, radius_deg=9)])
    other = initialize_tectonics(
        replace(config, num_nodes=999, geography=overlay), np.vstack((sample, -sample))
    )
    np.testing.assert_array_equal(first.owner, other.owner[:3])
    np.testing.assert_array_equal(first.atlas.mesh.vertices, other.atlas.mesh.vertices)
    atlas = first.atlas
    areas = triangle_area_sr(atlas.mesh.vertices[atlas.mesh.triangles])
    np.testing.assert_allclose(
        np.bincount(atlas.source, weights=areas)[1:] / (4 * np.pi),
        atlas.sources.seeds.shares,
        atol=1e-9,
        rtol=0,
    )
    cores = continental_cores(config)
    sources = crust_sources(config, cores, cores.shares)
    vertices = first.outlines.vertices
    taper = sources.taper(vertices)
    np.testing.assert_array_equal(taper[:, sources.is_core], 0)
    assert taper.min() < 0 < taper.max()
    quiet = replace(config, crust_nucleus_edge_warp=0, crust_nucleus_coast_meander=0)
    assert _margin_preference(quiet, vertices, sources, cores.shares) is None
    unwarped = initialize_tectonics(quiet, sample)
    np.testing.assert_array_equal(first.outlines.vertices, unwarped.outlines.vertices)
    assert not np.array_equal(atlas.mesh.vertices, unwarped.atlas.mesh.vertices)
    preference = _margin_preference(config, vertices, sources, cores.shares)
    assert preference is not None and np.ptp(preference) > 0
    assert build_stage_fingerprint("plates", quiet) != build_stage_fingerprint("plates", config)


def test_material_cache_and_export_preserve_independent_ownership(tmp_path, monkeypatch):
    config = TerrainPipelineConfig(
        seed=7,
        radius_km=1100,
        num_nodes=300,
        num_plates=9,
        plate_algorithm="material",
        tectonic_mode="quick",
        continent_count=2,
        crust_nucleus_satellite_min=1,
        crust_nucleus_satellite_max=1,
        truth_enabled=False,
        truth_width=256,
        truth_height=128,
        export_width=128,
        export_height=64,
    )
    cache = CacheConfig(enabled=True)
    first = run_terrain_pipeline(config, tmp_path, cache=cache)
    material = first.initial_tectonics
    assert material is not None and first.contacts is not None
    assert len(first.plates) == config.num_plates
    assert np.array_equal(material.codes, material.atlas.plates_at(first.mesh.cell_xyz))
    assert np.array_equal(material.owner, material.atlas.sources_at(first.mesh.cell_xyz))
    assert np.array_equal(first.terrane_id != "", material.owner != 0)
    assert not ((material.core | material.reworked) & (material.owner == 0)).any()
    assert np.allclose(material.atlas.rotation.T @ material.atlas.rotation, np.eye(3))
    path = tmp_path / "geology" / "tectonics.npz"
    manifest = json.loads(path.with_suffix(".json").read_text(encoding="utf-8"))
    assert manifest["version"] == ARCHIVE_VERSION
    assert manifest["sha256"] == hashlib.sha256(path.read_bytes()).hexdigest()
    with np.load(path, allow_pickle=False) as data:
        areas = triangle_area_sr(data["material_vertices_xyz"][data["material_triangles"]])
        shares = np.bincount(data["material_source"], weights=areas) / (4 * np.pi)
        np.testing.assert_allclose(shares, data["source_area_fraction"], rtol=0, atol=1e-9)
        np.testing.assert_array_equal(data["source_id"][data["cell_source"]], first.terrane_id)
        np.testing.assert_array_equal(
            data["plate_id"][data["cell_plate"]], [cell.plate_id for cell in first.mesh.cells]
        )
        np.testing.assert_array_equal(data["contact_kind"], first.contacts.kind)
        covered = np.zeros(len(first.contacts.kind), dtype=int)
        for start, stop in zip(data["mountain_first"], data["mountain_stop"], strict=True):
            covered[start:stop] += 1
        np.testing.assert_array_equal(covered, first.contacts.kind <= ContactKind.CONTINENTAL_ARC)
        assert not data["mountain_peak_m"].any()
        upper = data["contact_upper_side"]
        np.testing.assert_array_equal(upper >= 0, first.contacts.kind <= ContactKind.ISLAND_ARC)
        valid = data["contact_arc_reachable"]
        centres = data["contact_arc_xyz"][valid]
        np.testing.assert_allclose(np.linalg.norm(centres, axis=1), 1)
        np.testing.assert_array_equal(
            material.atlas.plates_at(centres), first.contacts.sides[valid, upper[valid]]
        )
        assert not data["contact_arc_xyz"][~valid].any()
        edge = data["plate_vertices_xyz"][data["contact_edge_vertices"]]
        length = (
            2 * config.radius_km * np.arcsin(np.linalg.norm(edge[:, 0] - edge[:, 1], axis=1) / 2)
        )
        total = np.bincount(data["contact_parent_edge"], weights=data["contact_length_km"])
        np.testing.assert_allclose(total, length, atol=1e-8)

    def unexpected(*args, **kwargs):
        raise AssertionError("Cached initialization or contact registration was not restored")

    monkeypatch.setattr("dreamulator.map.terrain_pipeline.generate_plate_state", unexpected)
    monkeypatch.setattr("dreamulator.map.tectonic_contacts.register_contacts", unexpected)
    second = run_terrain_pipeline(config, tmp_path, cache=cache)
    assert manifest["sha256"] == hashlib.sha256(path.read_bytes()).hexdigest()
    np.testing.assert_array_equal(second.terrane_id, first.terrane_id)
    np.testing.assert_array_equal(second.contacts.kind, first.contacts.kind)
    np.testing.assert_array_equal(second.elevation_grid, first.elevation_grid)


def test_material_truth_keeps_fold_geometry_and_native_sources_across_replay(tmp_path):
    config = TerrainPipelineConfig(
        seed=7,
        radius_km=1100,
        num_nodes=300,
        num_plates=9,
        plate_algorithm="material",
        tectonic_mode="quick",
        initial_boundary_age_my=20,
        continent_count=2,
        truth_min_nodes=0,
        truth_width=256,
        truth_height=128,
        truth_block_px=128,
        export_width=128,
        export_height=64,
    )
    cache = CacheConfig(enabled=True)
    result = run_terrain_pipeline(config, tmp_path, cache=cache)
    truth = read_truth(tmp_path)
    geology = tmp_path / "geology"
    sources, manifest = load_terrain_source_fields(geology / "terrain_sources.npz")
    geometry = json.loads((geology / "tectonics.json").read_text(encoding="utf-8"))
    assert manifest["source"]["truth_sha256"] == truth.meta["sha256"] == geometry["truth_sha256"]
    assert manifest["source"]["tectonics_sha256"] == geometry["sha256"]
    for name in (
        "before_ice_m",
        "ice_m",
        "provisional_m",
        "writeback_m",
        "writeback_water_fraction",
    ):
        assert sources[name].shape == (result.mesh.num_cells,)
    with np.load(geology / "tectonics.npz", allow_pickle=False) as archive:
        count = truth.meta["mountain_surface"]["fold_fronts"]
        assert archive["fold_xyz"].shape == (count, 2, 3)
        assert archive["fold_plates"].shape == (count, 2)
        assert archive["fold_collision"].shape == (count,)
        np.testing.assert_allclose(np.linalg.norm(archive["fold_xyz"], axis=-1), 1)
    expected = {path: path.read_bytes() for path in geology.iterdir()}
    for path in expected:
        path.unlink()
    run_terrain_pipeline(config, tmp_path, cache=cache)
    for path, contents in expected.items():
        assert path.read_bytes() == contents, path.name


def test_fold_endpoints_invert_equal_area_frame_across_dateline():
    radius = 6371
    pole = np.array([-1, 0, 0])
    basis = np.array([[0, 0, 1], [0, 1, 0]])
    points = _positions(np.array([512 * 235, 512 * 235 - 1]), (256, 512))
    projected = (points @ basis.T) * (radius * np.sqrt(2 / (1 + points @ pole)))[:, None]
    restored = _front_endpoints(projected[None], pole, basis, radius)
    np.testing.assert_allclose(restored[0], points, atol=1e-14)


def test_material_build_does_not_skip_missing_geometry_or_truth(
    tmp_path, monkeypatch, material_input
):
    engine = GeologicalEngine(tmp_path, 1, layer_input_dirs={"geological": material_input})
    layout = PlanetLayout.for_planet(engine.maps_output_dir / engine._detect_planet_id())
    required = (
        "mesh_combined",
        "map_yaml",
        "plates_json",
        "continents_json",
        "orogen_contract_json",
        "island_catalog_json",
        "terrain_sources_json",
        "terrain_sources_npz",
        "exchange_png",
        "truth_json",
        "truth_cube",
        "tectonics_npz",
    )
    for name in required:
        layout.path(name, for_write=True).touch()

    def store_product(size, product):
        grid = {
            "id": f"eac-v1:face-row-column:{size}",
            "face_size": size,
            "num_cells": 6 * size**2,
        }
        data = {
            "planet_id": engine._detect_planet_id(),
            "simulation_grid": grid,
            "terrain_product": {"source": "material", **product},
        }
        layout.path("map_yaml").write_text(json.dumps(data), encoding="utf-8")

    cube = {"face_pixels": 2560, "sha256": "1" * 64}
    product = {"authority": "cube", "face_pixels": 2560, "cube_sha256": cube["sha256"]}
    store_product(160, product)
    layout.path("truth_json").write_text(json.dumps({"cube": cube}), encoding="utf-8")
    assert not engine.outputs_exist()
    manifest = layout.path("tectonics_json", for_write=True)
    for invalid in ("{", json.dumps({"version": ARCHIVE_VERSION - 1})):
        manifest.write_text(invalid, encoding="utf-8")
        assert not engine.outputs_exist()
    for grid in (None, "eac-v1:face-row-column:96", "eac-v1:face-row-column:160"):
        manifest.write_text(
            json.dumps({"version": ARCHIVE_VERSION, "cell_grid": grid}), encoding="utf-8"
        )
        assert engine.outputs_exist() == (grid == "eac-v1:face-row-column:160")
    for name in required:
        path = layout.path(name)
        contents = path.read_bytes()
        path.unlink()
        assert not engine.outputs_exist(), name
        path.write_bytes(contents)
    store_product(160, {**product, "cube_sha256": "2" * 64})
    assert not engine.outputs_exist()
    store_product(96, product)
    layout.path("truth_json").unlink()
    config, authored = engine._load_terrain_config()
    # Even the quick native preset needs the original six terrain faces.
    config.num_nodes = 55_296
    monkeypatch.setattr(engine, "_load_terrain_config", lambda: (config, authored))
    manifest.write_text(
        json.dumps({"version": ARCHIVE_VERSION, "cell_grid": "eac-v1:face-row-column:96"}),
        encoding="utf-8",
    )
    assert not engine.outputs_exist()
    config.truth_enabled = False
    assert not engine.outputs_exist()
    store_product(96, {"authority": "simulation"})
    assert engine.outputs_exist()


@pytest.mark.parametrize("count", [12, 4096])
def test_mountain_overlap_index_keeps_sorted_pixels_and_repeated_owners(count: int) -> None:
    ids = np.array([11, 3, 7, 4, 1, 11, 4, 0, 7, 11], dtype=np.int64)
    pixels, inverse = _pixel_index(ids, count)
    expected, owners = np.unique(ids, return_inverse=True)
    np.testing.assert_array_equal(pixels, expected)
    np.testing.assert_array_equal(inverse, owners)


def test_mountain_sections_stop_at_kind_changes_and_wrap_longitude():
    config = TerrainPipelineConfig(radius_km=6371, initial_boundary_age_my=20)
    shape = (512, 1024)
    endpoints = _positions(np.arange(240, 273, 8) * shape[1], shape)
    normal = np.cross(endpoints[0], endpoints[-1])
    contacts = SimpleNamespace(
        kind=np.array([0, 0, 1, 2]),
        parent_edge=np.zeros(4, int),
        upper_side=np.ones(4, int),
        sides=np.tile([0, 1], (4, 1)),
        arcs_xyz=np.stack([endpoints[:-1], endpoints[1:]], axis=1),
        toward_second_xyz=np.tile(normal / np.linalg.norm(normal), (4, 1)),
        length_km=np.full(4, config.radius_km * 8 * np.pi / shape[0]),
        closing_cm_yr=np.full(4, 5.0),
    )
    continent = SimpleNamespace(crust_type="continental", plate_id="plate_001")
    mesh = SimpleNamespace(cells=[continent], cell_xyz=endpoints[:1])
    contract = SimpleNamespace(segments=[])

    def solve():
        return mountain_sources(mesh, contacts, contract, config, np.zeros(1))

    sources = solve()
    np.testing.assert_array_equal(sources.first, [0, 2])
    np.testing.assert_array_equal(sources.stop, [2, 3])
    assert sources.toe_km[0] < 0 < sources.toe_km[1]
    assert np.all(sources.retained_km > 0)
    receipts = _receipts(sources, config.radius_km, shape)
    parallel = _receipts(sources, config.radius_km, shape, workers=2)
    for field in ("pixel", "section", "height_m", "side"):
        assert getattr(parallel, field).tobytes() == getattr(receipts, field).tobytes()
    assert np.all(np.diff(receipts.section) >= 0)
    columns = receipts.pixel[receipts.section == 0] % shape[1]
    assert 0 in columns and shape[1] - 1 in columns and shape[1] // 2 not in columns
    config.initial_boundary_age_my = 0
    assert not len(_receipts(solve(), config.radius_km, shape).pixel)
    contacts.kind[:] = ContactKind.RIDGE
    assert not len(solve().first)
    for field in ("orogen_relief_strength", "orogen_relief_localization"):
        for invalid in (True, -0.01, 1.01, float("nan")):
            setattr(config, field, invalid)
            with pytest.raises(ValueError, match="Orogen"):
                solve()
        setattr(config, field, 1.0)


def test_fold_candidates_check_all_points_in_adjacent_bins_in_draw_order():
    cover = np.array([[-1, 0], [0, 0], [1, 0], [2, 0]])
    order = np.array([1, 1, 0, 2, 3])
    points = np.array(
        [[0.0625, 0.0625], [0.9375, 0.9375], [-0.0625, 0.0625], [1.9375, 0.9375], [2, 0.9]]
    )
    expected = [True, True, False, True, False]
    plain = getattr(_separated_points, "py_func", _separated_points)
    for select in (plain, _separated_points):
        np.testing.assert_array_equal(select(cover, order, points, 1.0), expected)


@pytest.mark.parametrize("count", [16, 33, 1024, 2051])
def test_fold_neighbours_preserve_tree_order_at_disk_and_block_boundaries(count: int) -> None:
    points = np.random.default_rng(42).uniform(-10, 10, size=(count, 2))
    points[:4] = [[0, 0], [3, 4], [0, 0], [-5, 0]]
    tree = cKDTree(points)
    nearby = _profile_neighbours(tree)
    for centre in (np.zeros(2), points[-1], np.full(2, 25.0)):
        for radius in (0.0, 5.0, 100.0):
            expected = tree.query_ball_point(centre, radius, return_sorted=False)
            np.testing.assert_array_equal(nearby(centre, radius), expected)


def test_fold_profile_groups_keep_individual_lengths_and_contiguous_weights() -> None:
    lengths = np.array([10.01, 3.5, 10.22, 12.75, 10.99])
    joined = np.array([[0, 0], [1, 1], [1, 0], [0, 1], [0, 0]], dtype=bool)
    boundaries, weights = _profiles(lengths, joined, 1.0)
    for index, length in enumerate(lengths):
        expected = np.linspace(-length / 2, length / 2, int(np.ceil(length)) + 1)
        np.testing.assert_array_equal(boundaries[index], expected)
        _, single = _profiles(lengths[[index]], joined[[index]], 1.0)
        assert weights[index].flags.c_contiguous
        np.testing.assert_array_equal(weights[index], single[0])


def test_parallel_fold_profiles_accumulate_overlaps_in_serial_order(monkeypatch):
    count = 1031
    centres = np.column_stack((3.0 * np.arange(count), np.zeros(count)))
    vertices = (centres[:, None, :] + np.array([[-1.0, 0.0], [1.0, 0.0]])).reshape(-1, 2)
    edges = np.arange(2 * count).reshape(count, 2)
    inputs = dict(
        vertices=vertices,
        edges=edges,
        resistance=np.zeros(len(vertices)),
        query=centres + [0.125, 0.25],
        amount=np.linspace(1, 2, count),
        moment=np.tile([-1.0, 0.0], (count, 1)),
        facing=np.column_stack((np.zeros(count), np.linspace(-1, 1, count))),
        spacing_km=2.0,
        pitch_km=0.5,
    )
    serial = shortening_fronts(**inputs)
    parallel = shortening_fronts(**inputs, workers=3)
    monkeypatch.setattr("dreamulator.map.fold_fronts.sys", SimpleNamespace(platform="emscripten"))
    interpreted = shortening_fronts(**inputs)
    assert serial.selected.all() and np.all(serial.factor > 0)
    for field in ("selected", "pressure", "polarity", "factor"):
        assert getattr(serial, field).tobytes() == getattr(parallel, field).tobytes()
        assert getattr(serial, field).tobytes() == getattr(interpreted, field).tobytes()


def test_fold_exchange_is_bounded_and_joins_only_mutual_continuations():
    volume = np.array([2.0, 5.0, 4.0, 9.0])
    available = np.array([0.0, 0.7, 0.3, 1.0])
    score = np.arange(4.0)
    change = fold_exchange(volume, available, score, score[::-1])
    assert change.min() < 0 < change.max()
    assert np.all(abs(change) <= volume * available)
    assert change.sum() == pytest.approx(0.0, abs=1e-12)
    assert not fold_exchange(volume, available, score * 0, score).any()
    edges = np.array([[0, 1], [1, 2], [1, 3]])
    directions = np.array([[1, 0], [1, 0], [0.6, 0.8]])
    inputs = (edges, directions, np.ones(3, bool), np.ones(3))
    joined = joined_ends(*inputs, np.zeros(4))
    np.testing.assert_array_equal(joined, [[0, 1], [1, 0], [0, 0]])
    assert not joined_ends(*inputs, np.ones(4)).any()


def test_shear_only_opens_basins_in_transtension():
    config = TerrainPipelineConfig()
    assert shear_response(0, 0, config) == (0, 0)
    assert shear_response(0, 6, config) == (0, 0.5)
    assert shear_response(3, 5, config)[0] == 0
    assert shear_response(-3, 5, config)[0] < 0
    assert shear_response(-3, 5, config) == shear_response(-3, -5, config)


def test_fault_reconstruction_only_moves_exposed_bedrock():
    fields = {
        "detail_noise_m": np.zeros(3),
        "transform_factor": np.ones(3),
        "rift_profile_m": np.array([-1500.0, -200.0, -50.0]),
        "shear_basin_m": np.zeros(3),
        "rift_scale_m": np.ones(3),
        "after_hillslope_diffusion_m": np.array([-900.0, 60.0, 150.0]),
        "after_deposition_fill_m": np.array([100.0, 100.0, 150.0]),
    }
    faults = FaultInputs.capture(fields)
    nodes = np.tile(np.arange(3), (6, 1))
    weights = np.array([[1, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1], [0.5, 0, 0.5], [0, 0.5, 0.5]])
    residual = np.array([-200.0, 220.0, 70.0, -90.0, -30.0, 70.0])
    np.testing.assert_allclose(
        faults.surface_change(nodes, weights, residual), [0, 0, 30, -90, -15, 50]
    )
    bare = replace(faults, basin_fill_m=np.zeros(3))
    np.testing.assert_array_equal(bare.surface_change(nodes, weights, residual), residual)


def test_rift_maturity_preserves_each_disconnected_opening_and_stationary_intervals():
    config = TerrainPipelineConfig(seed=17, initial_boundary_age_my=20)
    vertices = _positions(np.arange(9) * 4, (128, 256))
    contacts = SimpleNamespace(
        kind=np.array([4, 4, 4, 5, 4, 4, 4, 4]),
        parent_edge=np.arange(8),
        edge_plates=np.array([[0, 1], [1, 0], [0, 1], [0, 1], [1, 0], [0, 1], [1, 2], [1, 2]]),
        length_km=np.arange(100.0, 108),
        arcs_xyz=np.stack([vertices[:-1], vertices[1:]], axis=1),
        closing_cm_yr=np.array([-3, -2, -4, -1, -2, -3, -2, 0]),
    )
    baseline = -contacts.closing_cm_yr * 200
    uniform = replace(config, advanced=replace(config.advanced, rift_opening_variation=0))
    np.testing.assert_array_equal(
        rift_opening(contacts, uniform), np.where(contacts.kind == 4, baseline, 0)
    )
    result = rift_opening(contacts, config)
    assert not np.array_equal(result[:3], baseline[:3])
    assert result[3] == result[7] == 0 and np.all(result >= 0)
    for reach in (slice(3), slice(4, 6), slice(6, 8)):
        length = contacts.length_km[reach]
        assert result[reach] @ length == pytest.approx(baseline[reach] @ length)
    np.testing.assert_array_equal(result, rift_opening(contacts, config))


def test_continuous_faults_match_point_samples_across_the_dateline():
    config = TerrainPipelineConfig(radius_km=1500, initial_boundary_age_my=2)
    shape = (128, 256)
    endpoints = _positions(np.array([52, 64, 76]) * 256, shape)
    arcs = endpoints[[[0, 1], [1, 2]]]
    normal = np.cross(endpoints[0], endpoints[-1])
    contacts = SimpleNamespace(
        parent_edge=np.array([0, 1]),
        edge_plates=np.array([[0, 1], [0, 1]]),
        kind=np.array([ContactKind.RIFT, ContactKind.TRANSFORM]),
        length_km=np.full(2, config.radius_km * 12 * np.pi / shape[0]),
        arcs_xyz=arcs,
        toward_second_xyz=np.tile(normal / np.linalg.norm(normal), (2, 1)),
        closing_cm_yr=np.array([-3, -2]),
        sliding_cm_yr=np.array([1, 3.5]),
        probe_labels=np.ones((2, 4, 2), dtype=int),
    )
    raster = fault_bands(contacts, config, shape=shape)
    pixel = np.arange(48, 83)[:, None] * 256 + np.array([0, 1, 255, 128])
    sites = _positions(pixel.ravel(), shape)
    sampled = fault_bands(contacts, config, sites=sites)
    for name in ("thinning", "shoulder_m", "basin_m", "shear"):
        values = getattr(raster, name)[pixel]
        np.testing.assert_allclose(values.ravel(), getattr(sampled, name), atol=1e-5, rtol=1e-6)
        assert np.any(values[:, 0]) and np.any(values[:, 2]) and not np.any(values[:, 3])
    config.initial_boundary_age_my = 0
    young = fault_bands(contacts, config, sites=sites)
    assert not young.thinning.any() and not young.shoulder_m.any()
    config.initial_boundary_age_my = 20
    contacts.kind[:] = ContactKind.RIFT
    contacts.arcs_xyz[1] = contacts.arcs_xyz[0]
    contacts.closing_cm_yr[:] = -3
    combined = fault_bands(contacts, config, sites=np.array([sites[40]]))
    opening = 3 * 10 * config.initial_boundary_age_my
    loss = opening / (2 * config.rift_thinning_width_km + opening)
    np.testing.assert_allclose(combined.thinning, loss)


def test_six_mechanisms_include_oblique_transform():
    speed = np.array([3, 3, 3, -3, -3, 2])
    slip = np.array([0, 0, 0, 0, 0, 10])
    land = np.array([[1, 1], [1, 0], [0, 0], [0, 0], [1, 1], [1, 0]], dtype=bool)
    np.testing.assert_array_equal(_classify(speed, slip, land), list(ContactKind))


def test_arc_reach_stops_at_a_strait_or_intervening_plate():
    class Transects:
        def plates_at(self, points):
            return np.where((points[:, 2] > 0.1) & (points[:, 2] < 0.2), 2, points[:, 2] > 0)

        def sources_at(self, points):
            distance = np.abs(points[:, 2])
            return np.where((distance < 0.1) | (distance > 0.2), 3, 0)

    reachable = np.zeros((1, 2), dtype=bool)
    result = _arc_sources(
        Transects(),
        np.array([[1, 0, 0]]),
        np.array([[0, 0, 1]]),
        np.array([[0, 1]]),
        np.array([True]),
        distance_rad=0.3,
        step_rad=0.025,
        reachable=reachable,
    )
    np.testing.assert_array_equal(result, [[0, 0]])
    assert not reachable.any()


def test_polarity_follows_plate_identity_and_respects_explicit_slab():
    inputs = dict(
        kind=np.array([2, 2, 1, 1, 0, 3]),
        sides=np.tile([[0, 1], [1, 0]], (3, 1)),
        land=np.array([[0, 0], [0, 0], [1, 0], [0, 0], [1, 1], [0, 0]], dtype=bool),
        arc_source=np.array([[0, 0], [0, 0], [0, 1], [0, 3], [0, 0], [0, 0]]),
        centres=np.tile([1, 0, 0], (6, 1)),
        length=np.ones(6),
        area=np.array([3, 4]),
        omega=np.array([[0, 0, 2], [0, 0, 1]]),
    )
    upper, basis = _polarity(**inputs, declarations=[])
    np.testing.assert_array_equal(upper, [1, 0, 0, 1, 1, -1])
    assert basis[2] == PolarityBasis.CRUST and basis[3] == PolarityBasis.ARC_HOST
    source = SubductionPolarity("slab", ("plate_001", "plate_000"), "plate_001")
    upper, basis = _polarity(**inputs, declarations=[source])
    np.testing.assert_array_equal(upper, [0, 1, 0, 1, 1, -1])
    np.testing.assert_array_equal(basis[:4], PolarityBasis.AUTHOR)
    config = TerrainPipelineConfig(plate_algorithm="material")
    changed = replace(config, subduction_polarities=[source])
    assert build_stage_fingerprint("boundaries", changed) != build_stage_fingerprint(
        "boundaries", config
    )


def test_arc_supply_preserves_length_per_directed_pair_and_excludes_inactive_segments():
    contacts = SimpleNamespace(
        sides=np.array([[0, 1], [1, 0], [0, 1], [1, 0], [0, 1]]),
        upper_side=np.array([0, 1, 1, 0, 0]),
        length_km=np.array([2.0, 5.0, 6.0, 3.0, 20.0]),
        closing_cm_yr=np.array([1.0, 4.0, 0.0, 0.0, 10.0]),
    )
    feed = _arc_feed(contacts, np.array([True, True, True, True, False]))
    assert feed[0] < 1 < feed[1]
    np.testing.assert_allclose(feed[:2] @ contacts.length_km[:2], 7.0)
    np.testing.assert_array_equal(feed[2:], [1.0, 1.0, 0.0])


def test_oceanic_front_is_directed_finite_and_has_one_magma_budget():
    config = TerrainPipelineConfig(radius_km=6371, initial_boundary_age_my=20, seed=12)
    radius = config.radius_km
    angles = np.linspace(-0.1, 0.1, 251)
    points = np.column_stack((np.cos(angles), np.sin(angles), np.zeros_like(angles)))
    normal = np.tile([0, 0, 1], (250, 1))
    offset = config.island_arc_center_offset_km / radius
    axis = points[:-1] * np.cos(offset) + normal * np.sin(offset)
    contacts = SimpleNamespace(
        kind=np.full(250, ContactKind.ISLAND_ARC),
        parent_edge=np.zeros(250, dtype=int),
        sides=np.tile([0, 1], (250, 1)),
        upper_side=np.ones(250, dtype=int),
        toward_second_xyz=normal,
        arc_reachable=np.ones(250, dtype=bool),
        arc_xyz=axis,
        closing_cm_yr=np.full(250, 4.0),
        length_km=np.diff(angles) * radius,
        arcs_xyz=np.stack([points[:-1], points[1:]], axis=1),
    )
    sites = np.array(
        [[1, 0, 0], [np.cos(offset), 0, np.sin(offset)], [np.cos(offset), 0, -np.sin(offset)]]
    )
    bands = subduction_bands(contacts, config, sites=sites)
    np.testing.assert_allclose(bands.trench_m[0], -2000, atol=0.1)
    assert bands.platform_m[1] > 1000 and bands.platform_m[2] == 0
    mesh = SimpleNamespace(
        cells=[SimpleNamespace(plate_id="plate_001", crust_type="oceanic")], cell_xyz=sites[1:2]
    )
    sparse = arc_edifices(mesh, contacts, config).volcanoes
    dense = arc_edifices(mesh, contacts, replace(config, island_arc_density=3)).volcanoes
    assert len(dense) > len(sparse) > 0
    np.testing.assert_allclose(
        sum(vent.volume_km3 for vent in sparse), sum(vent.volume_km3 for vent in dense)
    )
    shape = (256, 512)
    pixels = np.arange(63 * 512, 66 * 512)
    sampled = subduction_bands(contacts, config, sites=_positions(pixels, shape))
    raster = subduction_bands(contacts, config, shape=shape)
    np.testing.assert_allclose(raster.trench_m[pixels], sampled.trench_m, atol=1e-9, rtol=0)
    np.testing.assert_allclose(raster.platform_m[pixels], sampled.platform_m, atol=1e-9, rtol=0)
    contacts.arc_reachable[:] = False
    assert not arc_edifices(mesh, contacts, config).volcanoes
    blocked = subduction_bands(contacts, config, sites=sites)
    assert not blocked.platform_m.any()
    np.testing.assert_allclose(blocked.trench_m, bands.trench_m)


def test_ridge_relay_preserves_the_opening_and_slides_along_the_transform():
    from dreamulator.map.circle_contact import circle_contact
    from dreamulator.map.opening_strip import opening_strip

    longitude = np.array([0.0, 0.08, 0.10])
    latitude = np.array([-0.12, 0.0, 0.13])
    points = np.column_stack(
        (
            np.cos(longitude) * np.cos(latitude),
            np.sin(longitude) * np.cos(latitude),
            np.sin(latitude),
        )
    )
    pole = np.array([0.0, 0.0, 1.0])
    arcs, axes = _relay(points, pole, 6371, 10)
    omega = pole * 1e-8
    reference = np.stack((points[:-1], points[1:]), axis=1)
    patch = opening_strip(reference, arcs[[0, 2]], omega, years=1, radius_km=6371)
    assert abs(patch.signed_shift_km2) < 1e-6
    contact = circle_contact(arcs, axes, np.tile(omega, (3, 1)), radius_km=6371)
    assert contact.flux.opening_km2_myr[1] < 1e-6
    assert abs(contact.flux.sliding_cm_yr[1]) > 0
    assert np.all(contact.flux.opening_km2_myr[[0, 2]] > 0)


def test_spreading_age_uses_half_rate_and_wraps_at_the_dateline():
    shape = (180, 360)
    age = np.full(shape, np.inf)
    chain = np.full(shape, -1)
    arc = np.array([[-np.cos(0.15), sign * np.sin(0.15), 0] for sign in (-1, 1)])
    _spread(arc, np.array([0, 1e-8, 0]), 7, 6371, 200, age, chain)
    np.testing.assert_allclose(age[90, [0, -1]], np.radians(0.5) * 2e2)
    assert (chain[90, [0, -1]] == 7).all()
    assert np.isinf(age[30]).all()


def test_spreading_does_not_extend_across_coasts_or_reversals_on_one_edge():
    parents = np.array([0, 0, 0, 0, 0, 1, 1, 1])
    kind = np.full(len(parents), ContactKind.RIDGE)
    kind[[0, 3, 7]] = [ContactKind.RIFT, ContactKind.ISLAND_ARC, ContactKind.TRANSFORM]
    np.testing.assert_array_equal(_ridge_runs(parents, kind), [[1, 2], [4, 4], [5, 6]])
    assert _ridge_runs(parents, np.zeros_like(kind)).shape == (0, 2)


def test_ridge_clock_integrates_young_and_saturated_pixels_under_subdivision():
    center, east, north = np.random.default_rng(7).uniform(-5, 5, size=(3, 1000))
    parts = [
        _pixel_clock(center + first * east / 2 + second * north / 2, east / 2, north / 2, 3)
        for first in (-1, 1)
        for second in (-1, 1)
    ]
    np.testing.assert_allclose(
        _pixel_clock(center, east, north, 3), np.mean(parts, axis=0), atol=1e-12
    )


def test_lateral_cooling_conserves_area_across_dateline_and_respects_gaps():
    shape = (180, 360)
    pixel = np.array([0, 1, 15, 359, 360])
    age = np.array([2.0, 0, 12, 5, 7])
    floor = np.array([-3200.0, -2600, -4100, -3600, -3900])
    area = np.sin((pixel // shape[1] + 0.5) * np.pi / shape[0])
    cooled = _exchange(pixel, shape, 6371, age, floor)
    assert cooled[0] < floor[0] and cooled[3] > floor[3]
    np.testing.assert_allclose(cooled[1:3], floor[1:3])
    np.testing.assert_allclose(area @ cooled, area @ floor, rtol=1e-12)


def test_gradient_join_has_no_chain_steps_or_longitude_seam():
    shape = (136, 272)
    chain = np.zeros(shape, dtype=int)
    chain[:, 60:130] = 1
    source = np.where(chain == 1, 800, -500).astype(float)
    np.testing.assert_array_equal(join_gradients(source, chain, 6371, 50), 0)
    source[120:132, -4:] += 350
    change = join_gradients(source, chain, 6371, 50)
    shifted = join_gradients(np.roll(source, 30, axis=1), np.roll(chain, 30, axis=1), 6371, 50)
    np.testing.assert_allclose(shifted, np.roll(change, 30, axis=1), atol=1e-10)
    area = np.sin((np.arange(shape[0]) + 0.5) * np.pi / shape[0])
    assert abs(area @ change.sum(axis=1)) < 1e-8
    assert change[126, -1] > 0 > change[126, 0]


def test_shelf_response_respects_platform_slope_and_free_seafloor():
    floor = np.full(3, -4000.0)
    limit = np.array([-100.0, -4100.0, -np.inf])
    model = SeafloorInputs(floor, floor, limit, np.array([True, False, False]))
    nodes = np.tile(np.arange(3), (3, 1))
    np.testing.assert_allclose(model.response(nodes, np.eye(3), np.full(3, -400)), [0, -100, -400])
