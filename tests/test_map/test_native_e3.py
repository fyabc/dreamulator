from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

from dreamulator.map import native_e3
from dreamulator.map.cube_grid import CubeGrid, Tile
from dreamulator.map.native_td import TDField


def test_e3_interior_is_independent_of_shift_and_tail() -> None:
    parent = np.random.default_rng(42).normal(600, 12, (86, 178))
    params = native_e3.load_weights()
    weights = np.full((len(parent), 3), 1 / 3)
    pitch = np.array([85.0, 93.0])
    full = native_e3.predict(parent, weights, pitch, params)
    margin = 3 * native_e3.HALO
    for left, width in ((2, 96), (6, 102), (18, 134)):
        right = left + width
        crop = native_e3.predict(parent[:, left:right], weights, pitch, params)
        expected = full[:, 3 * left + margin : 3 * right - margin]
        assert crop.dtype == np.float32
        np.testing.assert_array_equal(crop[:, margin:-margin], expected)


def test_e3_resume_pins_convolution_recipe(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    grid = CubeGrid.plan(160, 64)
    store = SimpleNamespace(grid=grid)

    def select(*generators: str):
        records = [{"generator": generator} for generator in generators]
        base = SimpleNamespace(manifest={"levels": [{"depth": 4, "td": records}]})
        return TDField.for_cube(store, "30m", None, tmp_path, base if records else None)

    current = select()
    assert current.identity["generator"] == "native-e3-multiscale-v2"
    assert select("native-e3-multiscale-v2").identity == current.identity
    legacy = select("native-e3-multiscale-v1")
    assert legacy.identity == {**current.identity, "generator": "native-e3-multiscale-v1"}
    with pytest.raises(ValueError, match="recipe"):
        select("native-e3-multiscale-v1", "native-e3-multiscale-v2")
    with pytest.raises(ValueError, match="recipe"):
        select("native-e3-multiscale-v3")

    modes = set()
    contract = native_e3._contract

    def observe(matrix, filters, *, legacy):
        modes.add(legacy)
        return contract(matrix, filters, legacy=legacy)

    monkeypatch.setattr(native_e3, "_contract", observe)
    terrain = SimpleNamespace(grid=grid, sample=lambda depth, ids: (ids % 101).astype(float))
    for field, expected in ((legacy, True), (current, False)):
        modes.clear()
        _, record = field.detail(terrain, Tile(4, 1, 1))
        assert modes == {expected}
        assert record["generator"] == field.identity["generator"]
