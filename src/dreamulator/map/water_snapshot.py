"""Read small, version-pinned terrain/water snapshots without a server or model."""

from __future__ import annotations

import hashlib
import json
import math
from copy import deepcopy
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from pathlib import Path

SCHEMA = "terrain-water-snapshot-v1"
CUBE_SCHEMA = "terrain-water-cube-v1"
WATER_KINDS = frozenset({"perennial_river", "seasonal_river", "lake", "ocean"})


def _distance_km(lat: float, lon: float, north: float, east: float, radius: float) -> float:
    chord = (
        math.sin(math.radians(north - lat) / 2) ** 2
        + math.cos(math.radians(lat))
        * math.cos(math.radians(north))
        * math.sin(math.radians(east - lon) / 2) ** 2
    )
    return 2 * radius * math.asin(math.sqrt(min(1.0, chord)))


class WaterSnapshot:
    """One complete rectangular patch. Display cuts never limit the water search."""

    def __init__(self, path: Path | bytes, *, revision: str, parent: str) -> None:
        self.revision = revision
        self.status = "corrupt"
        try:
            payload = path if isinstance(path, bytes) else path.read_bytes()
            if hashlib.sha256(payload).hexdigest() != revision:
                return
            data = json.loads(payload)
            if data["schema"] not in {SCHEMA, CUBE_SCHEMA} or data["parent"] != parent:
                self.status = "stale"
                return
            self._load(data)
        except FileNotFoundError:
            self.status = "missing"
        except (
            OSError,
            ValueError,
            TypeError,
            KeyError,
            IndexError,
            OverflowError,
            AttributeError,
        ):
            self.status = "corrupt"

    def _load(self, data: dict[str, Any]) -> None:
        self._data = data
        self._grid = data["grid"]
        self._bodies = data["bodies"]
        if data["schema"] == CUBE_SCHEMA:
            from dreamulator.map.cube_snapshot import validate

            self.spacing_m = validate(data, WATER_KINDS)
            self.status = data["state"]
            return
        tiers = ("truth", "720m", "90m", "30m")
        if "pair" in data:
            pair = data["pair"]
            if not (
                isinstance(pair, str)
                and len(pair) == 64
                and not set(pair) - set("0123456789abcdef")
                and data["state"] == "accepted"
                and 0 < tiers.index(data["tier"]) <= tiers.index(data["requested_tier"])
                and (
                    data["tiles"] == {f"{data['tier']}/{side}": pair for side in ("west", "east")}
                    or data["tiles"] == {f"{data['tier']}/inland": pair}
                    or data["tiles"] == {f"{data['tier']}/coast": pair}
                    or data["tiles"] == {f"{data['tier']}/lake": pair}
                    or (
                        data["tier"] in {"90m", "30m"}
                        and data["tiles"] == {f"{data['tier']}/core": pair}
                    )
                )
            ):
                raise ValueError("Invalid native pair")
        if "rejection" in data or data.get("fallback") == "joint_water_rejected":
            rejection = data["rejection"]
            if not (
                data.get("fallback") == "joint_water_rejected"
                and (data["tier"] == "truth" or "pair" in data)
                and data["requested_tier"] in {"90m", "30m"}
                and rejection["tier"] in {"720m", "90m", data["requested_tier"]}
                and tiers.index(data["tier"]) < tiers.index(rejection["tier"])
                and isinstance(rejection["revision"], str)
                and len(rejection["revision"]) == 64
                and not set(rejection["revision"]) - set("0123456789abcdef")
                and isinstance(rejection["failures"], list)
                and rejection["failures"]
                and all(isinstance(item, str) and item for item in rejection["failures"])
            ):
                raise ValueError("Invalid terrain and water rejection")
        if not isinstance(self._bodies, dict):
            raise ValueError("Expected a water body registry")
        self._height = len(data["elevation_m"])
        self._width = len(data["elevation_m"][0])
        self._north, self._west = self._grid["north_deg"], self._grid["west_deg"]
        self._step, self._radius = self._grid["step_deg"], self._grid["radius_km"]
        self._south = self._north - self._height * self._step
        self._east = self._west + self._width * self._step
        if not (
            0 < self._radius < math.inf
            and -90 < self._south < self._north < 90
            and -180 <= self._west < 180
            and 0 < self._east - self._west < 180
            and (self._east <= 180 or "global_width" in data)
            and data["tier"] in tiers
            and data["state"] in {"preview", "simulated", "accepted"}
        ):
            raise ValueError("Invalid snapshot registration")
        self.spacing_m = math.radians(self._step) * self._radius * 1000
        if "global_width" in data:
            width = data["global_width"]
            if (
                not isinstance(width, int)
                or width <= 0
                or not math.isclose(width * self._step, 360)
            ):
                raise ValueError("Invalid global grid")
            for field in ("discharge_m3s", "receiver_pixel"):
                raster = data[field]
                if len(raster) != self._height or any(len(row) != self._width for row in raster):
                    raise ValueError(f"Unregistered {field} grid")
            if any(not 0 <= value < math.inf for row in data["discharge_m3s"] for value in row):
                raise ValueError("Invalid pixel discharge")
            if any(
                not isinstance(pixel, int) or not -1 <= pixel < width * (width // 2)
                for row in data["receiver_pixel"]
                for pixel in row
            ):
                raise ValueError("Invalid global receiver")
        for heights, codes in zip(data["elevation_m"], data["water"], strict=True):
            if len(heights) != self._width or len(codes) != self._width:
                raise ValueError("Unregistered water grid")
            if not all(math.isfinite(value) for value in heights):
                raise ValueError("Non-finite elevation")
            for code in set(codes) - {None}:
                kind = self._bodies[code]["kind"]
                if kind not in WATER_KINDS | {"unresolved_basin"} and not (
                    kind == "unknown_river" and data["state"] == "preview"
                ):
                    raise ValueError("Unknown water kind")
                flow = self._bodies[code].get("q_m3s")
                if flow is not None and not 0 <= flow < math.inf:
                    raise ValueError("Invalid discharge")
        self.status = data["state"]

    def _header(self) -> dict[str, Any]:
        result: dict[str, Any] = {"revision": self.revision, "state": self.status}
        if self.status in {"preview", "simulated", "accepted", "display"}:
            result.update(
                tier=self._data["tier"],
                spacing_m=self.spacing_m,
                parent=self._data["parent"],
                requested_tier=self._data.get("requested_tier", self._data["tier"]),
                fallback=self._data.get("fallback"),
                geometry="native_pixel_footprint",
            )
            if "rejection" in self._data:
                result["rejection"] = deepcopy(self._data["rejection"])
            if "pair" in self._data:
                result["pair"] = self._data["pair"]
            if self._data.get("strict_verified") is False:
                result.update(water_mode=self._data["water_mode"], strict_verified=False)
        return result

    def window(
        self, *, top: int, left: int, bottom: int, right: int, min_q_m3s: float = 0.0
    ) -> dict[str, Any]:
        """Read a half-open native pixel rectangle. Thresholds only affect visible IDs."""
        result = self._header()
        if self.status not in {"preview", "simulated", "accepted", "display"}:
            return result
        if self._data["schema"] == CUBE_SCHEMA:
            raise ValueError("Use the registered spherical view, not a row-column cut")
        if not (0 <= top < bottom <= self._height and 0 <= left < right <= self._width):
            return {**result, "state": "missing"}
        if not 0 <= min_q_m3s < math.inf:
            raise ValueError("Invalid discharge threshold")
        west = self._west + left * self._step
        result["grid"] = {
            **self._grid,
            "north_deg": self._north - top * self._step,
            "west_deg": west - 360 if west >= 180 else west,
        }
        for field in ("elevation_m", "water", "discharge_m3s", "receiver_pixel"):
            if field in self._data:
                result[field] = [row[left:right] for row in self._data[field][top:bottom]]
        for field in (
            "parent",
            "planet",
            "global_width",
            "sea_level_m",
            "requested_tier",
            "fallback",
            "resampling",
            "tiles",
            "tile_px",
        ):
            if field in self._data:
                result[field] = deepcopy(self._data[field])
        codes = sorted({code for row in result["water"] for code in row if code is not None})
        result["bodies"] = {code: deepcopy(self._bodies[code]) for code in codes}
        result["visible"] = [
            code
            for code in codes
            if self._bodies[code]["kind"] != "unresolved_basin"
            if (flow := self._bodies[code].get("q_m3s")) is None or flow >= min_q_m3s
        ]
        return result

    def registered_view(self) -> dict[str, Any]:
        """Return the full native cut, including the display halo, only for joint products."""
        if self.status not in {"accepted", "display"} or not all(
            key in self._data
            for key in (
                "pixels" if self._data["schema"] == CUBE_SCHEMA else "global_width",
                "view",
                "tiles",
                "sea_level_m",
            )
        ):
            raise ValueError(f"A registered terrain and water view is required ({self.status})")
        return deepcopy(self._data)

    def nearest(
        self,
        *,
        lat: float,
        lon: float,
        radius_km: float,
        kinds: list[str],
        max_spacing_m: float,
        allow_simulation: bool = False,
        allow_fallback: bool = False,
    ) -> dict[str, Any]:
        """Search the water footprint, not its centreline. A negative needs full coverage."""
        if not (
            -90 <= lat <= 90
            and -180 <= lon <= 180
            and 0 < radius_km < math.inf
            and 0 < max_spacing_m < math.inf
            and kinds
            and set(kinds) <= WATER_KINDS
        ):
            raise ValueError("Invalid water query")
        result = {
            **self._header(),
            "status": self.status,
            "distance_km": None,
            "kind": None,
            "ref": None,
            "nearest": None,
        }
        if self.status not in {"accepted", "display"} and not (
            self.status == "simulated" and allow_simulation
        ):
            return result
        if self._data.get("fallback") and not allow_fallback:
            return {**result, "status": "insufficient_precision"}
        if self.spacing_m > max_spacing_m or (
            self._data["tier"] == "truth" and self.spacing_m > radius_km * 1000
        ):
            return {**result, "status": "insufficient_precision"}
        if self._data["schema"] == CUBE_SCHEMA:
            from dreamulator.map.cube_snapshot import nearest

            return nearest(self._data, result, lat, lon, radius_km, kinds)
        angle = radius_km / self._radius
        delta_lat = math.degrees(angle)
        if lat - delta_lat < self._south or lat + delta_lat > self._north:
            return {**result, "status": "missing"}
        delta_lon = math.degrees(math.asin(math.sin(angle) / math.cos(math.radians(lat))))
        if lon < self._west and self._east > 180:
            lon += 360
        if lon - delta_lon < self._west or lon + delta_lon > self._east:
            return {**result, "status": "missing"}
        best = None
        uncertain = math.inf
        for row, codes in enumerate(self._data["water"]):
            north = self._north - row * self._step
            if north < lat - delta_lat or north - self._step > lat + delta_lat:
                continue
            for col, code in enumerate(codes):
                if code is None:
                    continue
                kind = self._bodies[code]["kind"]
                unresolved = kind == "unresolved_basin" and "lake" in kinds
                if not unresolved and kind not in kinds:
                    continue
                west = self._west + col * self._step
                east = min(max(lon, west), west + self._step)
                closest = lat
                if east != lon:
                    meridian = math.atan2(
                        math.sin(math.radians(lat)),
                        math.cos(math.radians(lat)) * math.cos(math.radians(lon - east)),
                    )
                    closest = math.degrees(meridian)
                point_lat = min(max(closest, north - self._step), north)
                distance = _distance_km(lat, lon, point_lat, east, self._radius)
                if unresolved:
                    uncertain = min(uncertain, distance)
                    continue
                candidate = (distance, code, point_lat, east, row, col)
                if distance <= radius_km and (best is None or candidate < best):
                    best = candidate
        if uncertain <= radius_km and (best is None or uncertain < best[0]):
            return {**result, "status": "unresolved_basin"}
        if best is None:
            return {**result, "status": "no_match"}
        distance, code, point_lat, point_lon, row, col = best
        if "global_width" in self._data:
            body = self._bodies[code]
            global_row = round((90 - self._north) / self._step) + row
            global_col = round((self._west + 180) / self._step) + col
            width = self._data["global_width"]
            result["pixel"] = global_row * width + global_col % width
            result["body"] = deepcopy(body)
            if body["kind"] in {"perennial_river", "seasonal_river"}:
                result["pixel_q_m3s"] = self._data["discharge_m3s"][row][col]
                result["receiver_pixel"] = self._data["receiver_pixel"][row][col]
            elif body["kind"] == "ocean":
                result["ocean_pixel_inflow_m3s"] = self._data["discharge_m3s"][row][col]
        return {
            **result,
            "status": "found",
            "distance_km": distance,
            "kind": self._bodies[code]["kind"],
            "ref": code,
            "nearest": {
                "lat": point_lat,
                "lon": point_lon - 360 if point_lon >= 180 else point_lon,
            },
        }


def query_published_site(
    payload: bytes | None, planet: str, revision: str, parent: str, query: dict[str, Any]
) -> dict[str, Any]:
    """One offline and API query path. Never accept a simulation override from a client."""
    if set(query) - {"allow_fallback"} != {
        "lat",
        "lon",
        "radius_km",
        "kinds",
        "max_spacing_m",
    } or not isinstance(query.get("allow_fallback", False), bool):
        raise ValueError("Invalid water query fields")
    if payload is None:
        return {"status": "missing", "revision": revision, "distance_km": None}
    snapshot = WaterSnapshot(payload, revision=revision, parent=parent)
    if snapshot.status not in {"accepted", "display"}:
        return {"status": snapshot.status, "revision": revision, "distance_km": None}
    if snapshot._data.get("planet") != planet:
        return {"status": "stale", "revision": revision, "distance_km": None}
    if snapshot._data["tier"] != "truth" and "pair" not in snapshot._data:
        return {"status": "corrupt", "revision": revision, "distance_km": None}
    address = "pixels" if snapshot._data["schema"] == CUBE_SCHEMA else "global_width"
    if not {address, "tiles", "view", "sea_level_m"} <= snapshot._data.keys():
        return {"status": "corrupt", "revision": revision, "distance_km": None}
    return snapshot.nearest(**query)
