"""Cross-runtime and merge replay checks for the geology trial."""

from dataclasses import replace
from pathlib import Path
from zipfile import ZipFile

import numpy as np
import pytest
from PIL import Image

from dreamulator.map.cvt_mesh import generate_cvt_mesh
from dreamulator.map.export import save_cvt_mesh
from dreamulator.map.pipeline_types import TerrainPipelineConfig
from dreamulator.map.plate_inference.browser import PlateTrial
from dreamulator.map.plate_inference.mesh import (
    _from_cvt_mesh,
    generate_plate_mesh,
    load_plate_mesh,
)
from dreamulator.map.plate_inference.models import load_model_set
from dreamulator.map.plate_inference.segmentation import replay_segmentation, segment_plates
from dreamulator.map.plate_inference.trees import _predict_numpy, predict_tree_model
from dreamulator.map.plate_inference.types import SegmentationParams


@pytest.mark.parametrize("variant", ["full", "backfill"])
def test_portable_tree_matches_native(variant: str) -> None:
    for model in load_model_set(variant).models.values():
        # Exercise the representable values immediately around a split too.
        x = np.random.default_rng(42).normal(size=(96, model.n_features)).astype("f4")
        nodes = model.tree_offsets[:32]
        for i, node in enumerate(nodes):
            if model.is_leaf[node]:
                continue
            cut = np.float32(model.threshold[node])
            x[3 * i : 3 * i + 3, model.feature[node]] = [
                np.nextafter(cut, np.float32(-np.inf)),
                cut,
                np.nextafter(cut, np.float32(np.inf)),
            ]
        np.testing.assert_array_equal(
            _predict_numpy(model, x).astype("f4"), predict_tree_model(model, x).astype("f4")
        )


def test_column_mesh_preserves_geometry_and_radius(tmp_path: Path) -> None:
    model = generate_cvt_mesh(
        TerrainPipelineConfig(num_nodes=320, radius_km=3200.0, lloyd_iterations=1)
    )
    path = tmp_path / "cvt_mesh.msgpack.gz"
    save_cvt_mesh(path, model)
    mesh = load_plate_mesh(path)
    original = _from_cvt_mesh(model, source="test", fingerprint="")
    for name in ("xyz", "lon", "lat", "area_km2", "offsets", "neighbors"):
        np.testing.assert_array_equal(getattr(mesh, name), getattr(original, name))
    assert mesh.radius_km == pytest.approx(3200.0)
    scaled = replace(mesh, area_km2=mesh.area_km2 * 4)
    np.testing.assert_allclose(scaled.distances_km, mesh.distances_km * 2)


def test_replay_matches_fresh_runs_and_does_not_mutate_recommendation() -> None:
    mesh = generate_plate_mesh(600, lloyd_iterations=1)
    field = np.random.default_rng(17).uniform(size=mesh.num_cells).astype("f4")
    params = SegmentationParams(init_regions=36, stop_confidence=0.49, smooth_passes=1)
    result = segment_plates(field, mesh, params, keep_history=True)
    h = result.history
    assert h is not None
    original = result.labels.copy()
    for threshold in (0.0, 0.49, 1.01, 0.49):
        fresh = segment_plates(field, mesh, replace(params, stop_confidence=threshold))
        assert fresh.history is None
        assert np.unique(h.preview(fresh.stop_k)).size == fresh.stop_k
        replay = replay_segmentation(mesh, params, h, fresh.stop_k)
        np.testing.assert_array_equal(replay.labels, fresh.labels)
        np.testing.assert_array_equal(replay.boundary, fresh.boundary)
        np.testing.assert_array_equal(replay.merge_confidences, fresh.merge_confidences)
    np.testing.assert_array_equal(result.labels, original)
    for bad in (h.minimum - 1, h.seed_count + 1):
        with pytest.raises(ValueError, match="outside merge history"):
            h.preview(bad)


def test_browser_bundle_separates_weights(tmp_path: Path) -> None:
    from scripts.release.browser_solver import export_browser_solver

    export_browser_solver(Path(__file__).resolve().parents[2], tmp_path)
    with ZipFile(tmp_path / "climate_solver.zip") as archive:
        assert "dreamulator/map/plate_inference/browser.py" in archive.namelist()
        assert not any(name.endswith(".npz") for name in archive.namelist())
        manifest = archive.read("dreamulator/map/plate_inference/model_data/manifest.json")
    model_dir = tmp_path / "models"
    model_dir.mkdir()
    (model_dir / "manifest.json").write_bytes(manifest)
    for variant in ("full", "backfill"):
        model = load_model_set(variant)
        name = model.manifest_path.name
        (model_dir / name).write_bytes((tmp_path / name).read_bytes())
        assert load_model_set(variant, model_dir=model_dir).variant == variant


def test_trial_requires_land_relief_and_chooses_estimated_ocean(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("dreamulator.map.plate_inference.browser.FEATURE_SIZE", (128, 64))
    pixels = np.zeros((64, 128), dtype=np.uint8)
    pixels[:, :64] = 255
    mapping = '{"mode": "range", "min_m": -200, "max_m": 1200}'
    Image.fromarray(pixels).save(tmp_path / "elevation.png")
    with pytest.raises(ValueError, match="insufficient land relief"):
        PlateTrial(tmp_path, mapping, "auto")
    pixels[:, 40:64] = 160
    Image.fromarray(pixels).save(tmp_path / "elevation.png")
    assert PlateTrial(tmp_path, mapping, "auto").variant == "backfill"
    assert PlateTrial(tmp_path, mapping, "full").variant == "full"
