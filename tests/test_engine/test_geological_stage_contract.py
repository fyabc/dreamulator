"""Geological engine exposes the shared terrain stage contract."""

from __future__ import annotations

from typing import TYPE_CHECKING

from dreamulator.engine.geological import GeologicalEngine
from dreamulator.models.layers import Layer

if TYPE_CHECKING:
    from pathlib import Path


def _make_engine(world: Path) -> GeologicalEngine:
    return GeologicalEngine(
        world,
        seed=42,
        layer_input_dirs={
            Layer.ASTRONOMY.value: world / "layers" / "astronomy" / "input",
            Layer.GEOLOGICAL.value: world / "layers" / "geological" / "input",
        },
        layer_derived_dirs={},
        layer_output_dir=world / "layers" / "geological" / "derived",
        maps_output_dir=world / "maps",
    )


def test_geological_engine_rejects_climate_stage(tmp_path: Path) -> None:
    result = _make_engine(tmp_path / "world").run({"stages": "mesh,climate"})

    assert result.success is False
    assert result.warnings == [
        "Climate is a separate build layer. Run dreamulator build WORLD --only climate."
    ]
