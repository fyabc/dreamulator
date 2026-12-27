"""Plan the raster products of a geological build without allocating them."""

from __future__ import annotations

from typing import TYPE_CHECKING, Literal

from pydantic import BaseModel

if TYPE_CHECKING:
    from dreamulator.map.pipeline_types import TerrainPipelineConfig


class TerrainPrecision(BaseModel):
    mode: Literal["generated", "imported", "fixed"]
    exchange_width: int
    exchange_height: int
    truth_width: int
    truth_height: int
    truth_min_cells: int | None
    exchange_error: str | None = None
    truth_error: str | None = None

    def local_output(self, cells: int) -> str:
        if self.mode == "imported":
            return "original heightmap resolution"
        if self.mode == "fixed":
            return "existing terrain"
        if self.truth_min_cells is not None and cells >= self.truth_min_cells:
            return f"{self.truth_width}x{self.truth_height} global elevation"
        return f"{self.exchange_width}x{self.exchange_height} exchange raster only"

    def validate_grid(self, cells: int, *, allow_truth: bool = True) -> None:
        if self.exchange_error:
            raise ValueError(self.exchange_error)
        if (
            allow_truth
            and self.truth_min_cells is not None
            and cells >= self.truth_min_cells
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
