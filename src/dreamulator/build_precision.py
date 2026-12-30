"""Plan the raster products of a geological build without allocating them."""

from __future__ import annotations

from typing import TYPE_CHECKING, Literal

from pydantic import BaseModel

if TYPE_CHECKING:
    from dreamulator.map.pipeline_types import TerrainPipelineConfig


def material_profile(config: TerrainPipelineConfig, *, direct: bool = False) -> bool:
    """A browser may use the same Material profile without materializing its terrain root."""
    if (not direct and not config.truth_enabled) or config.elevation_source != "generated":
        return False
    if config.plate_algorithm != "material" or config.terrain_algorithm != "cortial2019_asymmetric":
        return False
    from dreamulator.map.plate_generator import uses_material_plates
    from dreamulator.map.terrain_truth import native_face_pixels

    return (
        uses_material_plates(config)
        and native_face_pixels(config.truth_width, config.truth_height) is not None
    )


def simulation_face_size(nodes: int) -> int:
    """Convert a requested budget to a face edge. Stored grids always carry their own ID."""
    from math import sqrt

    if nodes <= 0:
        raise ValueError("Grid size must be positive")
    from dreamulator.world_creation import GRID_FACES, LEGACY_BUDGETS, MIN_BUILD_CELLS

    for name, old in LEGACY_BUDGETS.items():
        if nodes == old:
            return GRID_FACES[name]
    # Opposite hemispheres share an edge in the conservative climate remap.
    return 2 * max(3 if nodes >= MIN_BUILD_CELLS else 1, int(sqrt(nodes / 24) + 0.5))


def material_face_size(nodes: int) -> int:
    """Resolve configured presets only. Never infer the geometry of a stored mesh."""
    from dreamulator.world_creation import GRID_FACES, GRID_PRESETS, LEGACY_BUDGETS

    for name, count in GRID_PRESETS.items():
        if nodes == count:
            return GRID_FACES[name]
    # Pre-cube template budgets are translated at build time without changing the source.
    return GRID_FACES["draft" if nodes <= LEGACY_BUDGETS["draft"] else "standard"]


class TerrainPrecision(BaseModel):
    mode: Literal["generated", "imported", "fixed"]
    exchange_width: int
    exchange_height: int
    truth_width: int
    truth_height: int
    truth_min_cells: int | None
    material_face_pixels: int | None = None
    exchange_error: str | None = None
    truth_error: str | None = None

    def local_output(self, cells: int) -> str:
        if self.mode == "imported":
            return "original heightmap resolution"
        if self.mode == "fixed":
            return "existing terrain"
        if self.material_face_pixels:
            return (
                f"Cube {material_face_size(cells)} simulation, "
                f"{self.material_face_pixels} px per terrain face"
            )
        if self.truth_min_cells is not None and cells >= self.truth_min_cells:
            return f"{self.truth_width}x{self.truth_height} global elevation"
        return f"{self.exchange_width}x{self.exchange_height} exchange raster only"

    def validate_grid(self, cells: int, *, allow_truth: bool = True) -> None:
        if self.material_face_pixels and allow_truth:
            from dreamulator.world_creation import GRID_PRESETS

            if cells not in GRID_PRESETS.values():
                raise ValueError("Choose a native Material grid preset")
        if self.exchange_error:
            raise ValueError(self.exchange_error)
        if (
            allow_truth
            and self.truth_min_cells is not None
            and (self.material_face_pixels is not None or cells >= self.truth_min_cells)
            and self.truth_error
        ):
            raise ValueError(self.truth_error)


def terrain_precision(
    config: TerrainPipelineConfig, *, imported: bool = False, browser: bool = False
) -> TerrainPrecision:
    result = TerrainPrecision(
        mode="imported"
        if imported
        else "fixed"
        if config.elevation_source == "imported"
        else "generated",
        exchange_width=config.export_width,
        exchange_height=config.export_height,
        truth_width=config.truth_width,
        truth_height=config.truth_height,
        truth_min_cells=None,
    )
    if result.mode != "generated":
        return result
    if (
        type(config.export_height) is not int
        or type(config.export_width) is not int
        or config.export_height <= 0
        or config.export_width != config.export_height * 2
    ):
        result.exchange_error = "Exchange dimensions must be positive and 2:1"
    if config.truth_enabled and not browser:
        from dreamulator.map.display_raster import DisplayConfig

        if type(config.truth_min_nodes) is not int or config.truth_min_nodes < 0:
            raise ValueError("The terrain truth threshold must be a nonnegative integer")
        result.truth_min_cells = config.truth_min_nodes
        if material_profile(config):
            from dreamulator.map.terrain_truth import native_face_pixels

            result.material_face_pixels = native_face_pixels(
                config.truth_width, config.truth_height
            )
        try:
            if any(
                type(value) is not int
                for value in (config.truth_width, config.truth_height, config.truth_block_px)
            ):
                raise ValueError("Truth dimensions and block size must be integers")
            DisplayConfig(
                width=config.truth_width, height=config.truth_height, block_px=config.truth_block_px
            ).validate()
        except ValueError as error:
            result.truth_error = f"Invalid terrain truth: {error}"
    return result
