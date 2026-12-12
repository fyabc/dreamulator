"""Legacy EPS archives can be validated on the same formal elevation raster."""

from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np
import pytest
import yaml

from dreamulator.gcm.eps_raster import FormalEpsRaster
from dreamulator.map.elevation_codec import encode_elevation

if TYPE_CHECKING:
    from pathlib import Path


@pytest.mark.parametrize(("resolution", "nlon"), [(21, 64), (42, 128)])
def test_unversioned_raster_boundary_uses_formal_overlay_and_strict_match(
    tmp_path: Path, resolution: int, nlon: int
) -> None:
    world = tmp_path / "world"
    root = world / "maps/planet"
    root.mkdir(parents=True)
    # The branch supplies a map overlay. Its heightmap is inherited.
    branch = world / "branches/climate/maps/planet"
    branch.mkdir(parents=True)
    meta = {
        "planet_id": "planet",
        "width": 32,
        "height": 16,
        "elevation_min_m": -1000,
        "elevation_max_m": 3000,
        "sea_level_m": 250,
    }
    (root / "map.yaml").write_text(yaml.safe_dump({**meta, "sea_level_m": 0}), encoding="utf-8")
    (branch / "map.yaml").write_text(yaml.safe_dump(meta), encoding="utf-8")
    path = root / "elevation.png"
    png = encode_elevation(np.full((16, 32), 0.625))
    path.write_bytes(png)
    raster = FormalEpsRaster.resolve(world, "planet", "climate")
    assert raster.path == path
    version = raster.version(png)
    assert version["sea_level_m"] == 250

    nlat = nlon // 2
    mu, _ = np.polynomial.legendre.leggauss(nlat)
    lat = np.degrees(np.arcsin(mu[::-1])).tolist()
    points = nlat * nlon
    for pixel in (int(0.625 * 65535) / 65535, (int(0.625 * 65535) >> 8) / 255):
        elevation = (float(np.float32(pixel)) * 4000) - 1250
        assert raster.matches_boundary(
            png, lat, resolution, nlon, [elevation] * points, [1] * points
        )
        assert not raster.matches_boundary(
            png, lat, resolution, nlon, [elevation + 1] * points, [1] * points
        )
        assert not raster.matches_boundary(
            png, lat, resolution, nlon, [elevation] * points, [0] + [1] * (points - 1)
        )
