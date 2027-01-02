"""Shared registry and portable requests for whole-planet colour layers."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

from pydantic import BaseModel, ConfigDict, Field

CATALOG: dict[str, Any] = json.loads(
    Path(__file__).with_name("layer_export.json").read_text(encoding="utf-8")
)
LAYERS: dict[str, dict[str, Any]] = CATALOG["layers"]
CLI_LAYERS = {key for key, spec in LAYERS.items() if "cli" in spec}
DIFF_LAYERS = {key for key in CLI_LAYERS if LAYERS[key]["cli"]["render"] == "compare-mesh"}


class LayerChoice(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    id: str
    render: str
    month: int | None


class LayerRequest(BaseModel):
    """A recipe carries no local paths. The invoking command chooses all files."""

    model_config = ConfigDict(strict=True, extra="forbid", allow_inf_nan=False)
    version: str = Field(alias="schema")
    world: str
    planet: str
    branch: str | None
    projection: str
    registration: str
    width: int = Field(gt=0)
    height: int = Field(gt=0)
    graticule_deg: float = Field(ge=0)
    layers: list[LayerChoice] = Field(min_length=1)

    def check(self) -> None:
        if (
            self.version != CATALOG["request_schema"]
            or self.projection != CATALOG["projection"]
            or self.registration != CATALOG["registration"]
        ):
            raise ValueError("Unsupported request version, projection or pixel registration")
        if self.width != 2 * self.height or self.width > 8192:
            raise ValueError("Portable exports require a 2:1 grid up to 8192x4096")
        if 0 < self.graticule_deg < 0.01:
            raise ValueError("Graticule spacing must be at least 0.01 degrees or zero")
        if len({item.id for item in self.layers}) != len(self.layers):
            raise ValueError("Duplicate layer IDs")
        for item in self.layers:
            spec = LAYERS.get(item.id, {})
            if item.id not in CLI_LAYERS:
                raise ValueError(f"Layer unavailable in CLI: {item.id}")
            if item.month is not None:
                raise ValueError(f"CLI does not support monthly export: {item.id}")
            if item.render not in {spec.get(k, {}).get("render") for k in ("web", "cli")}:
                raise ValueError(f"Unknown rendering for {item.id}: {item.render}")

    def native(self) -> LayerRequest:
        return self.model_copy(
            update={
                "layers": [
                    item.model_copy(update={"render": LAYERS[item.id]["cli"]["render"]})
                    for item in self.layers
                ]
            }
        )


def read_request(path: Path) -> LayerRequest:
    if path.stat().st_size > 1024 * 1024:
        raise ValueError("Request exceeds 1 MiB")
    raw = json.loads(path.read_text(encoding="utf-8"))
    if isinstance(raw, dict) and raw.get("schema") == CATALOG["schema"]:
        raw = raw.get("request")
    request = LayerRequest.model_validate(raw)
    request.check()
    return request


def grid_metadata(width: int, height: int) -> dict[str, Any]:
    dx, dy = 360 / width, -180 / height
    return {
        "projection": CATALOG["projection"],
        "registration": CATALOG["registration"],
        "width": width,
        "height": height,
        "bounds_deg": CATALOG["bounds_deg"],
        "pixel_center_deg": {"x0": -180 + dx / 2, "y0": 90 + dy / 2, "dx": dx, "dy": dy},
    }


def fingerprint(path: Path | None) -> str | None:
    if path is None:
        return None
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def cli_manifest(
    request: LayerRequest,
    *,
    radius_km: float,
    mesh: Path,
    compare: Path | None,
    elevation: Path | None,
    cells: int,
    sea_level: float,
    elev_min: float,
    elev_max: float,
    web_metadata: dict[str, dict[str, Any]] | None = None,
) -> dict[str, Any]:
    records = []
    for item in request.layers:
        spec = LAYERS[item.id]
        web = (web_metadata or {}).get(item.id)
        record = {
            **item.model_dump(),
            **spec["web" if web else "cli"],
            "label": item.id,
            "unit": spec["unit"],
            "file": f"{item.id}.png",
            "cells": cells,
            **(web or {"interpolation": "nearest-cell"}),
        }
        if "palette" in spec:
            record["palette"] = spec["palette"]
        if item.id == "terrain":
            record["scale_m"] = [elev_min, elev_max]
        if item.id == "terrain" or record["mask"] == "land":
            record["sea_level_m"] = sea_level
        records.append(record)
    return {
        "schema": CATALOG["schema"],
        "request": request.model_dump(by_alias=True),
        "world": request.world,
        "planet": request.planet,
        "branch": request.branch,
        "source": "cli",
        "radius_m": radius_km * 1000,
        **grid_metadata(request.width, request.height),
        "format": "PNG RGBA8 sRGB",
        "no_data": "transparent",
        "mesh_sha256": fingerprint(mesh),
        "comparison_mesh_sha256": fingerprint(compare),
        "elevation_png_sha256": fingerprint(elevation),
        "layers": records,
    }
