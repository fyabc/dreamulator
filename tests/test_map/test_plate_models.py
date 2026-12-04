"""Model manifest and loading."""

from __future__ import annotations

import hashlib

import numpy as np
import pytest

from dreamulator.map.plate_inference.features import FEATURE_NAMES
from dreamulator.map.plate_inference.models import (
    choose_variant,
    load_manifest,
    load_model_set,
    package_model_dir,
    predict_boundary_field,
)
from dreamulator.map.plate_inference.types import CellFeatures


def test_manifest_checksums_match_files() -> None:
    manifest = load_manifest()
    root = package_model_dir()
    for info in manifest["variants"].values():
        path = root / info["file"]
        assert path.stat().st_size == info["bytes"]
        assert hashlib.sha256(path.read_bytes()).hexdigest() == info["sha256"]
    assert tuple(manifest["features"]) == FEATURE_NAMES


def test_choose_variant_invalid_mode() -> None:
    with pytest.raises(ValueError):
        choose_variant(
            "sideways",  # type: ignore[arg-type]
            seafloor_assumed=False,
            land_fraction=0.5,
            ocean_depth_std_m=1000,
        )


def test_model_set_predicts_a_bounded_field() -> None:
    models = load_model_set("full")
    assert {"coastal", "inland", "ocean"} <= set(models.models)
    n = 16
    matrix = np.zeros((n, len(FEATURE_NAMES)), dtype=np.float32)
    matrix[:, 0] = np.linspace(-5000.0, 3000.0, n)
    land = np.arange(n) >= 8
    features = CellFeatures(
        matrix_land=matrix,
        matrix_ocean=matrix,
        land=land,
        coastal=land,
        inland=np.zeros(n, dtype=bool),
        ocean=~land,
        backfilled=False,
    )
    field = predict_boundary_field(features, models)
    assert field.shape == (n,)
    assert np.isfinite(field).all()
    assert field.min() >= 0.0 and field.max() <= 1.0
