"""Declarative registry of authored world parameters.

Each registry entry separates three concepts that are easy to conflate:

- ``group``: the UI grouping (astronomy, climate, geology, ...);
- ``storage``: the single authored location of the value;
- ``consumers``: engine layers whose output or metadata reads the value.

The registry is the shared contract for the parameter lab, validation and the
per-layer input projections described in
``docs/design/proposals/frontend/parameter-ownership.md``.  It is a checked-in JSON file
so the frontend can import the same data without a second copy.

Creation-only entries expose authored values without changing how existing
worlds are projected or which fields the parameter lab can edit.
"""

from __future__ import annotations

import json
import math
from collections.abc import Mapping
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

# Pydantic resolves Layer at class-creation time, so this import is runtime.
from dreamulator.models.layers import Layer  # noqa: TC001

REGISTRY_FILENAME = "parameter_registry.json"
REGISTRY_PATH = Path(__file__).with_name(REGISTRY_FILENAME)


CO2_PARAMETER = "planet.co2_mole_fraction"


def carbon_budget(gases: Any) -> float | None:
    """Mole fraction available to CO2 and balancing N2 in a specified mixture."""
    if not isinstance(gases, Mapping) or "N2" not in gases:
        return None
    other = sum(float(v) for k, v in gases.items() if k not in ("CO2", "N2"))
    return round(1.0 - other, 15) if 0 <= other <= 1 else None


def gas_updates(values: dict[str, float]) -> dict[str, float]:
    """Read composition changes as a batch so the result is independent of field order."""
    return {
        str(spec.storage.path[-1]): values[spec.id]
        for spec in load_registry().parameters
        if spec.id in values and spec.storage.path[-2] == "composition"
    }


def balanced_mixture(gases: Any, values: dict[str, float]) -> dict[str, float]:
    updates = gas_updates(values)
    if not updates:
        return {}
    if not isinstance(gases, Mapping) or not gases:
        raise ValueError("Missing atmospheric composition")
    combined = {**gases, **updates}
    remaining = round(1 - sum(v for k, v in combined.items() if k != "N2"), 15)
    if remaining < -1e-12 or ("N2" not in combined and abs(remaining) > 1e-12):
        raise ValueError("Atmospheric composition exceeds the available balance")
    if "N2" in combined:
        updates["N2"] = max(0.0, remaining)
    return updates


class StorageSpec(BaseModel):
    """The single authored location of a parameter."""

    model_config = ConfigDict(extra="forbid")

    file: str = Field(description="Input file relative to the world root")
    path: list[str | int] = Field(
        description="YAML path inside the file; '*' iterates a list of mappings"
    )

    @field_validator("file")
    @classmethod
    def _check_file(cls, value: str) -> str:
        path = Path(value)
        if path.is_absolute() or ".." in path.parts:
            raise ValueError("storage file must stay inside the world directory")
        return value

    @field_validator("path")
    @classmethod
    def _check_path(cls, value: list[str | int]) -> list[str | int]:
        if not value:
            raise ValueError("storage path must not be empty")
        return value


class RangeSpec(BaseModel):
    """Numeric bounds shown by the editor and checked before saving."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    minimum: float | None = None
    maximum: float | None = None
    exclusive_minimum: float | None = Field(default=None, alias="exclusiveMinimum")

    @model_validator(mode="after")
    def _check_bounds(self) -> RangeSpec:
        if self.minimum is None and self.maximum is None and self.exclusive_minimum is None:
            raise ValueError("range needs at least one bound")
        if self.minimum is not None and self.maximum is not None and self.minimum > self.maximum:
            raise ValueError("minimum must not exceed maximum")
        return self


class ParameterSpec(BaseModel):
    """One editable parameter."""

    model_config = ConfigDict(extra="forbid")

    id: str = Field(description="Stable identifier, e.g. planet.axial_tilt_deg")
    group: Layer = Field(description="UI grouping layer")
    storage: StorageSpec
    type: Literal["number", "enum", "boolean"] = "number"
    unit: str | None = None
    range: RangeSpec | None = None
    consumers: list[Layer] = Field(min_length=1)
    projection_since: int = Field(default=1, ge=1)
    note: str | None = None

    @field_validator("consumers")
    @classmethod
    def _check_consumers(cls, value: list[Layer]) -> list[Layer]:
        if len(value) != len(set(value)):
            raise ValueError("consumers must be unique")
        return value

    @field_validator("id")
    @classmethod
    def _check_id(cls, value: str) -> str:
        if not value or value != value.strip():
            raise ValueError("parameter id must be a non-empty trimmed string")
        return value


def validate_parameter_value(spec: ParameterSpec, value: float) -> None:
    if not isinstance(value, int | float) or isinstance(value, bool) or not math.isfinite(value):
        raise ValueError(f"{spec.id} must be a number")
    bounds = spec.range
    if bounds is None:
        return
    if bounds.minimum is not None and value < bounds.minimum:
        raise ValueError(f"{spec.id} must be >= {bounds.minimum}")
    if bounds.maximum is not None and value > bounds.maximum:
        raise ValueError(f"{spec.id} must be <= {bounds.maximum}")
    if bounds.exclusive_minimum is not None and value <= bounds.exclusive_minimum:
        raise ValueError(f"{spec.id} must be > {bounds.exclusive_minimum}")


class EpsSurfaceSpec(ParameterSpec):
    """Browser EPS boundary conditions, independent of the fast model projection."""

    default: float


class ParameterRegistry(BaseModel):
    """The whole registry document."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    schema_version: int = Field(alias="schema", ge=1)
    parameters: list[ParameterSpec]
    eps_surface: list[EpsSurfaceSpec] = Field(default_factory=list)
    creation_only: list[ParameterSpec] = Field(default_factory=list)

    @model_validator(mode="after")
    def _check_unique_ids(self) -> ParameterRegistry:
        specs = self.parameters + self.creation_only + self.eps_surface
        ids = [parameter.id for parameter in specs]
        if any(spec.projection_since > self.schema_version for spec in self.parameters):
            raise ValueError("A parameter cannot belong to a future projection schema")
        if len(ids) != len(set(ids)):
            raise ValueError("parameter ids must be unique")
        return self


@lru_cache(maxsize=4)
def load_registry(path: Path | None = None) -> ParameterRegistry:
    """Load and validate the registry.

    Args:
        path: Optional registry path; defaults to the packaged JSON file.
    """
    source = path or REGISTRY_PATH
    data = json.loads(source.read_text(encoding="utf-8"))
    return ParameterRegistry.model_validate(data)


def registry_by_id(registry: ParameterRegistry | None = None) -> dict[str, ParameterSpec]:
    """Index the registry by parameter id."""
    document = registry or load_registry()
    return {parameter.id: parameter for parameter in document.parameters}


def consumers_of(parameter_id: str, registry: ParameterRegistry | None = None) -> frozenset[Layer]:
    """Return the engine layers that read a parameter."""
    parameter = registry_by_id(registry).get(parameter_id)
    if parameter is None:
        raise KeyError(f"Unknown parameter id: {parameter_id}")
    return frozenset(parameter.consumers)


def parameters_for_group(
    group: Layer, registry: ParameterRegistry | None = None
) -> tuple[ParameterSpec, ...]:
    """Return the parameters grouped under one UI layer, in registry order."""
    document = registry or load_registry()
    return tuple(parameter for parameter in document.parameters if parameter.group is group)


def storage_values(document: Any, path: list[str | int]) -> list[Any]:
    """Collect every value matching a storage path.

    ``"*"`` iterates a list of mappings; integer segments index lists.  Missing
    branches are skipped, so the caller can decide whether an empty result is
    valid for its context.
    """
    current: list[Any] = [document]
    for segment in path:
        next_values: list[Any] = []
        for value in current:
            if segment == "*":
                if isinstance(value, list):
                    next_values.extend(value)
            elif isinstance(segment, int):
                if isinstance(value, list) and -len(value) <= segment < len(value):
                    next_values.append(value[segment])
            elif isinstance(value, dict) and segment in value:
                next_values.append(value[segment])
        current = next_values
        if not current:
            break
    return current
