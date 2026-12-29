"""Native cube footprints shared by the offline browser worker and server."""

from __future__ import annotations

import math
from copy import deepcopy
from typing import Any

import numpy as np

from .cube_grid import cap_candidates, direction, pixel_directions
from .td_canvas import unit_vectors

TIERS = ("truth", "720m", "90m", "30m")
LIMIT = 512**2


class WindowSizeError(ValueError):
    """The requested native footprint exceeds the snapshot budget."""


def cap_pixels(view: dict[str, float], radius: float, size: int) -> np.ndarray:
    """Enclose a display rectangle in a spherical cap with a two-step interpolation rim."""
    lat, lon = view["lat"], view["lon"]
    width, height = view["span_km"], view["span_km_y"]
    if not (
        -90 <= lat <= 90
        and -180 <= lon <= 180
        and 0 < radius < math.inf
        and 0 < width < math.inf
        and 0 < height < math.inf
        and 2 <= size <= 10**8
    ):
        raise ValueError("Invalid cube window")
    step = math.pi / (2 * size)
    angle = math.hypot(width, height) / (2 * radius) + 2 * step
    if angle >= math.pi / 2 or 2 * math.pi * (1 - math.cos(angle)) > LIMIT * step**2:
        raise WindowSizeError("Reduce the window size for a native cube snapshot")
    center = unit_vectors(np.asarray(lat), np.asarray(lon))
    extent = 2 * math.sin(angle / 2)
    parts = []
    for cells in cap_candidates(center, angle, size):
        chord = np.linalg.norm(pixel_directions(cells, size) - center, axis=1)
        parts.append(cells[chord <= extent + 1e-14])
    result = np.concatenate(parts)
    if not 0 < len(result) <= LIMIT:
        raise WindowSizeError("Cube snapshot limit is 262144 native pixels")
    return result


def validate(data: dict[str, Any], kinds: frozenset[str]) -> float:
    grid = data["grid"]
    size, radius = grid["face_pixels"], grid["radius_km"]
    tier = data["tier"]
    pair = data.get("pair")
    display = data["state"] == "display"
    if (display or "water_mode" in data or "strict_verified" in data) and (
        not display
        or tier == "truth"
        or data.get("water_mode") not in ("display", "simple")
        or data.get("strict_verified") is not False
    ):
        raise ValueError("Invalid display water registration")
    if not (
        data["state"] in {"accepted", "display"}
        and grid["projection"] == "eac-v1"
        and type(size) is int
        and data["tiles"]
        and TIERS.index(tier) <= TIERS.index(data["requested_tier"])
        and bool(data["fallback"]) == (tier != data["requested_tier"])
        and (
            (tier == "truth" and pair is None)
            or (
                tier != "truth"
                and isinstance(pair, str)
                and len(pair) == 64
                and not set(pair) - set("0123456789abcdef")
                and set(data["tiles"].values()) == {pair}
            )
        )
    ):
        raise ValueError("Invalid cube registration")
    cells = cap_pixels(data["view"], radius, size)
    if not np.array_equal(cells, data["pixels"]):
        raise ValueError("Incomplete native cube coverage")
    for key in ("elevation_m", "discharge_m3s", "receiver_pixel", "water"):
        if len(data[key]) != len(cells):
            raise ValueError("Misaligned cube data")
    if not all(math.isfinite(value) for value in data["elevation_m"]) or not all(
        0 <= value < math.inf for value in data["discharge_m3s"]
    ):
        raise ValueError("Invalid cube terrain or water")
    if any(
        type(link) is not int or not -1 <= link < 6 * size**2 for link in data["receiver_pixel"]
    ):
        raise ValueError("Invalid cube receiver")
    for code in set(data["water"]) - {None}:
        body = data["bodies"][code]
        if (
            body["kind"] not in kinds | {"unresolved_basin"}
            or not 0 <= body.get("q_m3s", 0) < math.inf
        ):
            raise ValueError("Invalid cube water body")
    return float(math.pi * radius * 1000 / (2 * size))


def _closest(points: np.ndarray, query: np.ndarray) -> np.ndarray:
    """Closest point on each closed spherical quadrilateral, including its interior."""
    ends = np.roll(points, -1, axis=1)
    normals = np.cross(points, ends)
    normals /= np.linalg.norm(normals, axis=-1, keepdims=True)
    offset = normals @ query
    projected = query - normals * offset[..., None]
    projected /= np.maximum(np.linalg.norm(projected, axis=-1, keepdims=True), 1e-30)
    valid = (np.sum(np.cross(points, projected) * normals, axis=-1) >= 0) & (
        np.sum(np.cross(projected, ends) * normals, axis=-1) >= 0
    )
    candidates = np.concatenate((points, np.where(valid[..., None], projected, points)), axis=1)
    closest = np.argmin(np.linalg.norm(candidates - query, axis=-1), axis=1)
    result = candidates[np.arange(len(points)), closest]
    result[(offset <= 1e-13).all(axis=1)] = query
    return np.asarray(result)


def nearest(
    data: dict[str, Any],
    result: dict[str, Any],
    lat: float,
    lon: float,
    radius_km: float,
    kinds: list[str],
) -> dict[str, Any]:
    grid, view = data["grid"], data["view"]
    radius, size = grid["radius_km"], grid["face_pixels"]
    center = unit_vectors(np.asarray(view["lat"]), np.asarray(view["lon"]))
    query = unit_vectors(np.asarray(lat), np.asarray(lon))
    separation = 2 * radius * math.asin(min(1, float(np.linalg.norm(query - center)) / 2))
    if separation + radius_km > math.hypot(view["span_km"], view["span_km_y"]) / 2:
        return {**result, "status": "missing"}
    accepted = set(kinds)
    if "lake" in accepted:
        accepted.add("unresolved_basin")
    indices = np.array(
        [
            index
            for index, code in enumerate(data["water"])
            if code is not None and data["bodies"][code]["kind"] in accepted
        ],
        dtype=np.int64,
    )
    best = math.inf
    for start in range(0, len(indices), 8192):
        batch = indices[start : start + 8192]
        cells = np.array([data["pixels"][index] for index in batch], dtype=np.int64)
        faces, offsets = np.divmod(cells, size**2)
        rows, cols = np.divmod(offsets, size)
        points = np.empty((len(batch), 4, 3))
        for face in np.unique(faces):
            mask = faces == face
            points[mask] = direction(
                int(face),
                (cols[mask, None] + [0, 1, 1, 0]) / size,
                (rows[mask, None] + [0, 0, 1, 1]) / size,
            )
        locations = _closest(points, query)
        distances = np.linalg.norm(locations - query, axis=1)
        slot = int(np.argmin(distances))
        if distances[slot] < best:
            best = float(distances[slot])
            point, index = locations[slot], int(batch[slot])
    if best > 2 * math.sin(radius_km / (2 * radius)):
        return {**result, "status": "no_match"}
    code = data["water"][index]
    body = data["bodies"][code]
    if body["kind"] == "unresolved_basin":
        return {**result, "status": "unresolved_basin"}
    result.update(
        status="found",
        distance_km=2 * radius * math.asin(best / 2),
        kind=body["kind"],
        ref=code,
        body=deepcopy(body),
        pixel=data["pixels"][index],
        nearest={
            "lat": math.degrees(math.asin(float(np.clip(point[2], -1, 1)))),
            "lon": math.degrees(math.atan2(point[1], point[0])),
        },
    )
    if body["kind"].endswith("_river"):
        result.update(
            pixel_q_m3s=data["discharge_m3s"][index], receiver_pixel=data["receiver_pixel"][index]
        )
    elif body["kind"] == "ocean":
        result["ocean_pixel_inflow_m3s"] = data["discharge_m3s"][index]
    return result
