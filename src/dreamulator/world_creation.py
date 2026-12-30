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
MIN_BUILD_CELLS: int = _rules["grid"]["min"]
MAX_BUILD_CELLS: int = _rules["grid"]["max"]
MATERIAL_FACES: dict[str, int] = _rules["grid"]["materialFaces"]
MATERIAL_CELLS = {quality: 6 * face**2 for quality, face in MATERIAL_FACES.items()}
MAX_LOCAL_CELLS = max(MAX_BUILD_CELLS, *MATERIAL_CELLS.values())
MAX_TRIAL_CELLS = MAX_LOCAL_CELLS
GRID_PRESETS: dict[str, int] = _rules["grid"]["presets"]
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
        if self.num_cells is not None and self.quality is not None:
            raise ValueError("Choose either a grid preset or a custom cell count")
        return self

    def resolve_cells(self, default: int, *, material: bool = False) -> int:
        if material:
            if self.num_cells is not None:
                if self.num_cells not in MATERIAL_CELLS.values():
                    raise ValueError(
                        "Material requires a preset. Use --quality draft, standard or fine."
                    )
                return self.num_cells
            return MATERIAL_CELLS[self.quality or "standard"]
        if self.quality == "fine":
            raise ValueError("Fine quality requires native Material terrain")
        if self.quality is not None:
            return GRID_PRESETS[self.quality]
        return default if self.num_cells is None else self.num_cells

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
