"""Creation rules shared with the browser. Existing worlds keep their original IDs."""

from __future__ import annotations

import json
import re
import secrets
from pathlib import Path
from typing import Annotated, Any, Literal, Self

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from dreamulator.models.settlement import NamingStyle as NamingStyle  # noqa: TC001

_rules: dict[str, Any] = json.loads(Path(__file__).with_suffix(".json").read_text(encoding="utf-8"))
DEFAULT_TEMPLATE: str = _rules["defaultTemplate"]
STARTER_TAG: str = _rules["starterTag"]
SEED_MIN: int = _rules["seedMin"]
SEED_MAX: int = _rules["seedMax"]
HEIGHTMAP_TAG: str = _rules["heightmapTag"]
MAX_CREATION_BYTES: int = _rules["maxSnapshotMiB"] * 1024**2
MIN_BUILD_CELLS: int = _rules["grid"]["min"]
GRID_FACES: dict[str, int] = _rules["grid"]["faces"]
TERRAIN_FACES: tuple[int, ...] = tuple(_rules["grid"]["terrainFaces"])
BROWSER_MAX_TERRAIN_FACE: int = _rules["grid"]["browserMaxTerrainFace"]
GRID_PRESETS = {quality: 6 * face**2 for quality, face in GRID_FACES.items()}
MAX_BUILD_CELLS = max(GRID_PRESETS.values())
MAX_LOCAL_CELLS = MAX_BUILD_CELLS
MAX_TRIAL_CELLS = MAX_BUILD_CELLS
HEIGHTMAP_CELLS = GRID_PRESETS[_rules["grid"]["heightmapDefault"]]
GridCells = Annotated[int, Field(ge=MIN_BUILD_CELLS, le=MAX_LOCAL_CELLS, strict=True)]
GridPreset = Literal["draft", "standard", "fine"]
PlateAlgorithm = Literal["cortial2019", "material"]


def validate_creation_id(name: str) -> str:
    if (
        len(name) > _rules["idMaxLength"]
        or not re.fullmatch(_rules["idPattern"], name)
        or name in _rules["reservedIds"]
    ):
        raise ValueError("Invalid new world ID")
    return name


class WorldCreateRequest(BaseModel):
    """Common input for CLI, API and template creation in Python."""

    model_config = ConfigDict(extra="forbid", strict=True)
    name: str = Field(max_length=_rules["idMaxLength"], pattern=_rules["idPattern"])
    template: str = Field(default=DEFAULT_TEMPLATE, min_length=1)
    title: str | None = Field(default=None, min_length=1, max_length=_rules["titleMaxLength"])
    seed: int | None = Field(default=None, ge=SEED_MIN, le=SEED_MAX)
    num_cells: GridCells | None = None
    truth_face_pixels: int | None = None
    quality: GridPreset | None = None
    naming: NamingStyle | None = None
    civilization_level: Literal[1, 2] | None = None

    plate_algorithm: PlateAlgorithm | None = None
    preset: str | None = Field(default=None, min_length=1)
    parameters: dict[str, Annotated[float, Field(allow_inf_nan=False)]] = Field(
        default_factory=dict
    )

    def settlement_options(self) -> dict[str, str | int]:
        result: dict[str, str | int] = {}
        if self.naming:
            result["naming"] = self.naming
        if self.civilization_level:
            result["grid_level"] = self.civilization_level
        return result

    @model_validator(mode="after")
    def check_grid(self) -> Self:
        if self.truth_face_pixels is not None and self.truth_face_pixels not in TERRAIN_FACES:
            raise ValueError(f"Expected a native terrain face size in {TERRAIN_FACES}")
        if self.num_cells is not None and self.quality is not None:
            raise ValueError("Choose either a grid preset or a custom cell count")
        return self

    def resolve_cells(self, default: int, *, material: bool = False) -> int:
        if material:
            if self.num_cells is not None:
                if self.num_cells not in GRID_PRESETS.values():
                    raise ValueError(
                        "Material requires a preset. Use --quality draft, standard or fine."
                    )
                return self.num_cells
            return GRID_PRESETS[self.quality or "standard"]
        from dreamulator.build_precision import simulation_face_size

        if self.quality is not None:
            return GRID_PRESETS[self.quality]
        return 6 * simulation_face_size(default if self.num_cells is None else self.num_cells) ** 2

    @field_validator("name")
    @classmethod
    def check_id(cls, name: str) -> str:
        return validate_creation_id(name)

    @field_validator("title", mode="before")
    @classmethod
    def trim_title(cls, value: object) -> object:
        return value.strip() if isinstance(value, str) else value

    def resolve_seed(self) -> int:
        if self.seed is not None:
            return self.seed
        return SEED_MIN + secrets.randbelow(SEED_MAX - SEED_MIN + 1)
