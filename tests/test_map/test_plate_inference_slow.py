"""Slow Earth acceptance test for plate inference (deselected by default)."""

from __future__ import annotations

from pathlib import Path

import pytest

from dreamulator.map.models import ElevationMapping

pytestmark = pytest.mark.slow
EARTH = Path("data/worlds/earth/maps/planet_earth")


@pytest.mark.skipif(not (EARTH / "elevation.png").exists(), reason="Earth data not available")
def test_earth_full_and_backfill(tmp_path: Path) -> None:
    from dreamulator.map.plate_inference import (
        SegmentationParams,
        infer_plates_from_heightmap,
        write_artifacts,
    )

    data = (EARTH / "elevation.png").read_bytes()
    mapping = ElevationMapping(
        mode="range",
        min_m=-10765.70718582069,
        max_m=7487.436824468134,
        sea_level_m=0.0,
    )
    full = infer_plates_from_heightmap(
        data,
        filename="elevation.png",
        mapping=mapping,
        ocean_mode="full",
        mesh_path=EARTH / "cvt_mesh.msgpack.gz",
        params=SegmentationParams(),
    )
    assert 35 <= len(full.plates) <= 60
    assert full.source.land_fraction > 0.0
    assert full.boundary.any()
    write_artifacts(full, tmp_path / "full")

    backfill = infer_plates_from_heightmap(
        data,
        filename="elevation.png",
        mapping=mapping,
        ocean_mode="backfill",
        mesh_path=EARTH / "cvt_mesh.msgpack.gz",
        params=SegmentationParams(),
    )
    assert 25 <= len(backfill.plates) <= 60
    assert backfill.variant == "backfill"
    write_artifacts(backfill, tmp_path / "backfill")
