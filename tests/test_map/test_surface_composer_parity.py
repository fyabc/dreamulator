"""Parity between the server satellite reflectance formula and the TS composer.

The browser composer (`frontend/src/viewers/map/surfaceComposer.ts`) and the
server reference (`display_raster.satellite_surface_colour`) must agree pixel for
pixel up to float32/float64 rounding (at most one 8-bit step per channel).
"""

from __future__ import annotations

import numpy as np
import pytest

from dreamulator.map import palettes
from dreamulator.map.display_raster import satellite_surface_colour
from dreamulator.map.node_runtime import node_ts_runtime
from dreamulator.map.surface_core import biome_rgb_ref, compose_surface_ref

pytestmark = pytest.mark.skipif(node_ts_runtime() is None, reason="Node >= 22.18 required")

_W, _H = 48, 24
_ICE_BLEND = 0.90


def _fixture(seed: int, with_climate: bool) -> tuple[dict[str, object], np.ndarray]:
    rng = np.random.default_rng(seed)
    base = rng.uniform(-6000.0, 5000.0, (_H, _W))
    final = base + rng.uniform(-300.0, 300.0, (_H, _W))
    land_mask = rng.random((_H, _W)) > 0.3
    lake = rng.random((_H, _W)) > 0.9
    ice = rng.uniform(0.0, 120.0, (_H, _W))
    biome = rng.uniform(0.0, 1.0, (_H, _W, 3)) if with_climate else None
    params: dict[str, object] = {
        "width": _W,
        "height": _H,
        "finalM": final.astype(np.float32).ravel().tolist(),
        "baseM": base.astype(np.float32).ravel().tolist(),
        "landMask": land_mask.astype(np.uint8).ravel().tolist(),
        "lake": lake.astype(np.uint8).ravel().tolist(),
        "iceM": ice.astype(np.float32).ravel().tolist(),
        "biomeRgb": biome.astype(np.float32).ravel().tolist() if biome is not None else None,
        "seaLevelM": 0.0,
        "iceBlend": _ICE_BLEND,
    }
    reference = satellite_surface_colour(base, final, land_mask, lake, ice, biome, 0.0, _ICE_BLEND)
    expected = np.clip(np.round(reference * 255.0), 0, 255).astype(np.uint8)
    return params, expected


@pytest.mark.parametrize("with_climate", [True, False])
def test_composer_matches_server_formula(with_climate: bool) -> None:
    params, expected = _fixture(11, with_climate)
    rgba = np.asarray(compose_surface_ref(params), dtype=np.int16).reshape(_H, _W, 4)
    diff = np.abs(rgba[..., :3] - expected.astype(np.int16))
    assert int(diff.max()) <= 1, f"max channel diff {int(diff.max())}"
    assert (rgba[..., 3] == 255).all()


def test_biome_reflectance_lookup_matches_server() -> None:
    tables = {
        "reflectance": palettes.satellite_reflectance(),
        "whittaker": palettes.whittaker_colors(),
    }
    reflectance = palettes.satellite_reflectance()
    names = [*reflectance, "tropical_rainforest", "unknown_biome_xyz"]
    names = list(dict.fromkeys(names))
    got = biome_rgb_ref(names, tables)
    whittaker = palettes.whittaker_colors()
    for name, triple in zip(names, got, strict=True):
        if name in reflectance:
            want = reflectance[name]
        elif name in whittaker:
            n = int(whittaker[name][1:], 16)
            want = (((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255)
        else:
            want = (0.44, 0.40, 0.32)
        assert tuple(triple) == pytest.approx(want, abs=1e-12), name
