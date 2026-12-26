"""Display-only reprojection of a joint native window, without synthesis or routing."""

from __future__ import annotations

from typing import Any

import numpy as np
from scipy.ndimage import map_coordinates

from .region_export import RegionWindow, region_window


def _geometry(data: dict[str, Any]) -> RegionWindow:
    view = data["view"]
    return region_window(view["lat"], view["lon"], view["span_km"], data["grid"]["radius_km"])


def _native_channels(data: dict[str, Any]) -> dict[str, np.ndarray]:
    registry = data["bodies"]
    codes = [None, *registry]
    index = {code: number for number, code in enumerate(codes)}
    ids = np.array([[index[code] for code in row] for row in data["water"]], dtype=np.int32)
    kinds = np.array(["land", *(body["kind"] for body in registry.values())])
    levels = np.array([np.nan, *(body.get("level_m") for body in registry.values())], np.float32)
    return {
        "elevation_m": np.asarray(data["elevation_m"], dtype=np.float32),
        "ocean": (kinds == "ocean")[ids],
        "channels": np.isin(kinds, ["perennial_river", "seasonal_river"])[ids],
        "perennial": (kinds == "perennial_river")[ids],
        "lakes": (kinds == "lake")[ids],
        "unresolved_basin": (kinds == "unresolved_basin")[ids],
        "lake_level_m": np.where(kinds == "lake", levels, np.nan)[ids],
        "discharge_m3s": np.asarray(data["discharge_m3s"]),
        "receiver_pixel": np.asarray(data["receiver_pixel"], dtype=np.int64),
    }


def project_view(data: dict[str, Any], width: int, height: int) -> dict[str, np.ndarray]:
    """Sample continuous height bilinearly and all water attributes by native pixel ID."""
    if not (1 <= width <= 4096 and 1 <= height <= 4096):
        raise ValueError("Display size must be between 1 and 4096 pixels per side")
    window = _geometry(data)
    grid = data["grid"]
    native = _native_channels(data)
    output = {key: np.empty((height, width), values.dtype) for key, values in native.items()}
    east = ((np.arange(width) + 0.5) / width - 0.5) * window.span_km
    north = (0.5 - (np.arange(height) + 0.5) / height) * data["view"]["span_km_y"]
    for start in range(0, height, 128):
        rows = slice(start, start + 128)
        lat, lon = window.xy_to_latlon(*np.meshgrid(east, north[rows]))
        row = (grid["north_deg"] - lat) / grid["step_deg"] - 0.5
        col = (lon - grid["west_deg"]) % 360 / grid["step_deg"] - 0.5
        size_y, size_x = native["elevation_m"].shape
        if not (
            0 <= row.min() <= row.max() <= size_y - 1 and 0 <= col.min() <= col.max() <= size_x - 1
        ):
            raise ValueError("The registered snapshot does not cover this view")
        for key, values in native.items():
            order = 1 if key == "elevation_m" else 0
            map_coordinates(values, (row, col), output=output[key][rows], order=order)
    return output


def river_segments(data: dict[str, Any]) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Project directed native edges, including reaches entering from outside the view."""
    window = _geometry(data)
    grid = data["grid"]
    native = _native_channels(data)
    rows, cols = np.nonzero(native["channels"])
    target = native["receiver_pixel"][rows, cols]
    if (target < 0).any():
        raise ValueError("Missing global river receiver")
    dest_rows, dest_cols = np.divmod(target, data["global_width"])
    step = grid["step_deg"]
    start = window.latlon_to_xy(
        grid["north_deg"] - (rows + 0.5) * step, grid["west_deg"] + (cols + 0.5) * step
    )
    end = window.latlon_to_xy(90 - (dest_rows + 0.5) * step, (dest_cols + 0.5) * step - 180)
    extent = np.array([window.span_km, data["view"]["span_km_y"]])
    segments = np.stack((np.column_stack(start), np.column_stack(end)), axis=1) + extent / 2
    visible = ((segments.max(axis=1) >= 0) & (segments.min(axis=1) <= extent)).all(axis=1)
    flow = native["discharge_m3s"][rows, cols]
    regimes = (~native["perennial"][rows, cols]).astype(np.uint8)
    return segments[visible], flow[visible], regimes[visible]
