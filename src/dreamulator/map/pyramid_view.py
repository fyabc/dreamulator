"""Display-only reprojection of a joint native window, without synthesis or routing."""

from __future__ import annotations

import math
from typing import Any

import numpy as np

from .cube_grid import interpolate, inverse, pixel_directions
from .region_window import RegionWindow, region_window
from .td_canvas import unit_vectors


def spacing_m(data: dict[str, Any]) -> float:
    grid = data["grid"]
    step = (
        math.pi / (2 * grid["face_pixels"])
        if "face_pixels" in grid
        else math.radians(grid["step_deg"])
    )
    return float(step * grid["radius_km"] * 1000)


def _geometry(data: dict[str, Any]) -> RegionWindow:
    view = data["view"]
    return region_window(view["lat"], view["lon"], view["span_km"], data["grid"]["radius_km"])


def _native_channels(data: dict[str, Any]) -> dict[str, np.ndarray]:
    registry = data["bodies"]
    codes = [None, *registry]
    index = {code: number for number, code in enumerate(codes)}
    water = np.asarray(data["water"], dtype=object)
    ids = np.fromiter((index[code] for code in water.flat), np.int32).reshape(water.shape)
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


def _sample_cube(
    native: dict[str, np.ndarray], pixels: np.ndarray, size: int, lat: np.ndarray, lon: np.ndarray
) -> dict[str, np.ndarray]:
    faces, coordinates = inverse(unit_vectors(lat, lon))
    col, row = np.moveaxis(coordinates * size, -1, 0)

    def lookup(ids: np.ndarray) -> np.ndarray:
        slots = np.searchsorted(pixels, ids).clip(max=len(pixels) - 1)
        if not np.array_equal(pixels[slots], ids):
            raise ValueError("Incomplete cube interpolation rim")
        return np.asarray(slots)

    cols = np.minimum(col.astype(np.int64), size - 1)
    rows = np.minimum(row.astype(np.int64), size - 1)
    slots = lookup((faces * size + rows) * size + cols)
    result = {key: values[slots] for key, values in native.items()}
    result["elevation_m"] = interpolate(
        faces, coordinates, size, lambda ids: native["elevation_m"][lookup(ids)]
    )
    return result


def project_view(data: dict[str, Any], width: int, height: int) -> dict[str, np.ndarray]:
    """Sample continuous height bilinearly and all water attributes by native pixel ID."""
    if not (1 <= width <= 4096 and 1 <= height <= 4096):
        raise ValueError("Display size must be between 1 and 4096 pixels per side")
    window = _geometry(data)
    grid = data["grid"]
    native = _native_channels(data)
    pixels = np.asarray(data.get("pixels", ()), dtype=np.int64)
    output = {key: np.empty((height, width), values.dtype) for key, values in native.items()}
    east = ((np.arange(width) + 0.5) / width - 0.5) * window.span_km
    north = (0.5 - (np.arange(height) + 0.5) / height) * data["view"]["span_km_y"]
    for start in range(0, height, 128):
        rows = slice(start, start + 128)
        lat, lon = window.xy_to_latlon(*np.meshgrid(east, north[rows]))
        if "face_pixels" in grid:
            chunk = _sample_cube(native, pixels, grid["face_pixels"], lat, lon)
            for key, values in chunk.items():
                output[key][rows] = values
            continue
        from scipy.ndimage import map_coordinates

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


def project_cube_pixels(
    window: RegionWindow, cells: np.ndarray, size: int
) -> tuple[np.ndarray, np.ndarray]:
    vectors = pixel_directions(cells, size)
    return window.latlon_to_xy(
        np.degrees(np.arcsin(vectors[:, 2])),
        np.degrees(np.arctan2(vectors[:, 1], vectors[:, 0])),
    )


def river_segments(data: dict[str, Any]) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Project directed native edges, including reaches entering from outside the view."""
    window = _geometry(data)
    grid = data["grid"]
    native = _native_channels(data)
    locations = np.nonzero(native["channels"])
    target = native["receiver_pixel"][locations]
    if (target < 0).any():
        raise ValueError("Missing global river receiver")
    if "face_pixels" in grid:
        start = project_cube_pixels(
            window, np.asarray(data["pixels"])[locations], grid["face_pixels"]
        )
        end = project_cube_pixels(window, target, grid["face_pixels"])
    else:
        rows, cols = locations
        dest_rows, dest_cols = np.divmod(target, data["global_width"])
        step = grid["step_deg"]
        start = window.latlon_to_xy(
            grid["north_deg"] - (rows + 0.5) * step, grid["west_deg"] + (cols + 0.5) * step
        )
        end = window.latlon_to_xy(90 - (dest_rows + 0.5) * step, (dest_cols + 0.5) * step - 180)
    extent = np.array([window.span_km, data["view"]["span_km_y"]])
    segments = np.stack((np.column_stack(start), np.column_stack(end)), axis=1) + extent / 2
    visible = ((segments.max(axis=1) >= 0) & (segments.min(axis=1) <= extent)).all(axis=1)
    flow = native["discharge_m3s"][locations]
    regimes = (~native["perennial"][locations]).astype(np.uint8)
    return segments[visible], flow[visible], regimes[visible]
