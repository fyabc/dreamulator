"""Joint terrain and drainage authority on the native grid of the refinement store."""

from __future__ import annotations

import hashlib
import json
import math
import re
from dataclasses import fields
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

import numpy as np

from dreamulator.utils.resources import worker_budget

from .layout import PlanetLayout
from .published_terrain import pyramid_root
from .region_inputs import file_sha256
from .terrain_truth import TruthRaster, read_truth, truth_pixel_sha256
from .water_snapshot import SCHEMA
from .world_hydrology import CHANNEL_Q_M3S, OCEAN, WorldWater, solve_world_water
from .world_runoff import ClimateRunoff

WORLD_SCHEMA = "terrain-pyramid-root-v1"
ROUTING = "spherical-two-ring-v1"
TILE_PX = 256
_FIELDS = tuple(field.name for field in fields(WorldWater) if field.name != "budget")
_INPUTS = (
    "truth_json",
    "mesh_combined",
    "climate_metadata_json",
    "climate_monthly_msgpack",
    "climate_monthly_npz",
)


def _encode(data: dict[str, Any]) -> bytes:
    return json.dumps(data, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")


def _tile_index(truth: TruthRaster, water: WorldWater) -> dict[str, str]:
    """Address native tile views without copying the TIFF or breaking the drainage graph."""
    result = {}
    channels = (
        truth.values,
        water.bodies,
        water.receiver,
        water.discharge_m3s,
        water.active_months,
    )
    for top in range(0, truth.height, TILE_PX):
        for left in range(0, truth.width, TILE_PX):
            digest = hashlib.sha256()
            for channel in channels:
                digest.update(channel[top : top + TILE_PX, left : left + TILE_PX].tobytes())
            result[f"truth/{top // TILE_PX}/{left // TILE_PX}"] = digest.hexdigest()
    return result


def _sources(planet: Path) -> dict[str, str]:
    """Hash metadata by content. The separate pixel digest identifies the decoded TIFF."""
    layout = PlanetLayout.for_planet(planet)
    result = {}
    for key in _INPUTS:
        path = layout.read_path(key)
        if path is None:
            if key == "climate_monthly_npz":
                continue
            raise FileNotFoundError(f"Missing {key}; build geology and monthly climate first")
        if key.endswith("_json"):
            result[key] = hashlib.sha256(_encode(json.loads(path.read_bytes()))).hexdigest()
        else:
            result[key] = file_sha256(path)
    return result


def _checked_truth(planet: Path) -> TruthRaster:
    truth = read_truth(planet)
    if (
        truth is None
        or truth.values.dtype != np.uint16
        or truth.values.shape != (truth.height, truth.width)
        or truth_pixel_sha256(truth.values) != truth.meta["sha256"]
    ):
        raise ValueError("Invalid terrain truth or pixel digest")
    return truth


def _links(water: WorldWater) -> np.ndarray:
    """Two columns sorted by downstream ID, including links across snapshot boundaries."""
    codes = water.bodies.ravel()
    pixels = np.flatnonzero(codes > 0)
    mouths = pixels[codes[pixels] == pixels + 1]
    sources = codes[mouths]
    targets = codes[water.receiver.ravel()[mouths]]
    spills = np.flatnonzero(water.lake_outflow_m3s > 0)
    downstream = water.lake_outlets[spills].copy()
    while np.any(dry := codes[downstream] == 0):
        downstream[dry] = water.receiver.ravel()[downstream[dry]]
    sources = np.concatenate((sources, -spills.astype(np.int32) - 1))
    targets = np.concatenate((targets, codes[downstream]))
    if np.any(targets == 0) or np.any(sources == targets):
        raise ValueError("Broken river or lake connection")
    return np.column_stack((targets, sources))[np.argsort(targets, kind="stable")]


def build_world_hydrology(planet: Path) -> str:
    """Publish nothing until all outputs and the original inputs have been checked."""
    inputs = _sources(planet)
    truth = _checked_truth(planet)
    if truth.width != 2 * truth.height:
        raise ValueError("Expected a registered 2:1 terrain truth")
    if truth.width > 8192 or truth.meta["projection"] != "equirectangular":
        raise ValueError("Whole-world hydrology supports equirectangular truth up to 8192 pixels")
    worker_budget(128 * truth.values.size + 2**30, cap=1, memory_fraction=0.5)
    meta_path = PlanetLayout.for_planet(planet).read_path("climate_metadata_json")
    if meta_path is None:
        raise FileNotFoundError("Missing climate metadata")
    climate_meta = json.loads(meta_path.read_text(encoding="utf-8"))
    if climate_meta.get("derived_from_truth") != truth.meta["sha256"]:
        raise ValueError("Stale or unregistered climate; rebuild climate for this terrain")
    radius = float(truth.meta["radius_km"])
    sea = float(truth.meta["sea_level_m"])
    climate = ClimateRunoff.read(planet)
    water = solve_world_water(truth.metres(), radius, sea, climate)
    links = _links(water)
    root = pyramid_root(planet)
    root.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=root) as temporary:
        staging = Path(temporary) / "product"
        staging.mkdir()
        hashes = {}
        for name in (*_FIELDS, "links"):
            target = staging / f"{name}.npy"
            np.save(target, links if name == "links" else getattr(water, name), allow_pickle=False)
            hashes[name] = file_sha256(target)
        manifest = {
            "schema": WORLD_SCHEMA,
            "routing": ROUTING,
            "planet": truth.meta["planet_id"],
            "inputs": inputs,
            "pixels_sha256": truth.meta["sha256"],
            "radius_km": radius,
            "sea_level_m": sea,
            "width": truth.width,
            "height": truth.height,
            "tile_px": TILE_PX,
            "tiles": _tile_index(truth, water),
            "channel_q_m3s": CHANNEL_Q_M3S,
            "budget": water.budget,
            "river_reaches": int(np.count_nonzero(links[:, 1] > 0)),
            "files": hashes,
        }
        payload = _encode(manifest)
        revision = hashlib.sha256(payload).hexdigest()
        (staging / "manifest.json").write_bytes(payload)
        if _sources(planet) != inputs:
            raise ValueError("The terrain or climate changed during the calculation")
        if not (root / revision).exists():
            staging.rename(root / revision)
        TerrainPyramid(planet, revision)
        pointer = Path(temporary) / "current"
        pointer.write_text(revision, encoding="utf-8")
        pointer.replace(root / "current")
    return revision


def _ref(code: int) -> str | None:
    if code == OCEAN:
        return "ocean"
    if code < 0:
        return f"lake/{-code}"
    return f"river/{code - 1}" if code else None


class TerrainPyramid:
    """Open a specific checked version; subsequent requests reuse its read-only mappings."""

    def __init__(self, planet: Path, revision: str | None = None) -> None:
        root = pyramid_root(planet)
        if revision is None:
            if not (root / "current").is_file():
                raise FileNotFoundError(
                    "No joint terrain and water root; run region hydrology-build"
                )
            revision = (root / "current").read_text(encoding="utf-8").strip()
        if not re.fullmatch("[0-9a-f]{64}", revision):
            raise ValueError("Expected a full hydrology revision")
        directory = root / revision
        payload = (directory / "manifest.json").read_bytes()
        if hashlib.sha256(payload).hexdigest() != revision:
            raise ValueError("Corrupt hydrology manifest")
        self.revision = revision
        self.meta = json.loads(payload)
        if (
            self.meta["schema"] != WORLD_SCHEMA
            or self.meta.get("routing") != ROUTING
            or self.meta["inputs"] != _sources(planet)
        ):
            raise ValueError("Stale hydrology: rebuild for the current terrain and climate")
        truth = _checked_truth(planet)
        if truth.meta["sha256"] != self.meta["pixels_sha256"]:
            raise ValueError("The elevation does not match this water revision")
        self.truth = truth
        arrays = {}
        for name in (*_FIELDS, "links"):
            path = directory / f"{name}.npy"
            if file_sha256(path) != self.meta["files"][name]:
                raise ValueError(f"Corrupt hydrology data: {name}")
            arrays[name] = np.load(path, mmap_mode="r", allow_pickle=False)
        self.links = arrays.pop("links")
        self.water = WorldWater(**arrays, budget=self.meta["budget"])
        if self.meta["tile_px"] != TILE_PX or self.meta["tiles"] != _tile_index(truth, self.water):
            raise ValueError("Corrupt terrain and water tile index")
        self.step = 360 / self.truth.width
        self.directory = directory

    def export_view(
        self, lat: float, lon: float, span_km: float, *, tier: str, output: Path, publish: bool
    ) -> str:
        """Pin a joint native cut; only explicitly published cuts are visible to other clients."""
        data = self.around(lat, lon, span_km, tier=tier)
        payload = _encode(data)
        digest = hashlib.sha256(payload).hexdigest()
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_bytes(payload)
        if publish:
            windows = self.directory / "windows"
            windows.mkdir(exist_ok=True)
            with TemporaryDirectory(dir=windows) as temporary:
                staging = Path(temporary) / "window.json"
                staging.write_bytes(payload)
                staging.replace(windows / f"{digest}.json")
        return digest

    def _body(self, code: int) -> dict[str, Any]:
        water = self.water
        if code == OCEAN:
            return {"kind": "ocean", "level_m": self.meta["sea_level_m"]}
        start, stop = self.links[:, 0].searchsorted([code, code + 1])
        upstream = [_ref(int(item)) for item in self.links[start:stop, 1]]
        if code < 0:
            lake = -code - 1
            outflow = float(water.lake_outflow_m3s[lake])
            target = int(water.lake_outlets[lake])
            while outflow > 0 and water.bodies.flat[target] == 0:
                target = int(water.receiver.flat[target])
            return {
                "kind": "lake" if outflow > 0 else "unresolved_basin",
                "level_m": float(water.lake_levels_m[lake]) if outflow > 0 else None,
                "q_m3s": outflow,
                "upstream": upstream,
                "downstream": _ref(int(water.bodies.flat[target])) if outflow > 0 else None,
            }
        pixel = code - 1
        months = int(water.active_months.flat[pixel])
        target = int(water.receiver.flat[pixel])
        return {
            "kind": "perennial_river" if months == 12 else "seasonal_river",
            "regime_basis": "model_monthly_runoff",
            "active_months": months,
            "q_m3s": float(water.discharge_m3s.flat[pixel]),
            "upstream": upstream,
            "downstream": _ref(int(water.bodies.flat[target])),
        }

    def _sections(self, top: int, left: int, bottom: int, right: int) -> list[dict[str, Any]]:
        """A crossing has the same directed global endpoints and source flux on either side."""
        width = self.truth.width
        rows = np.arange(max(0, top - 2), min(self.truth.height, bottom + 2))
        cols = np.arange(left - 2, right + 2) % width
        source = (rows[:, None] * width + cols).ravel()
        source = source[self.water.bodies.ravel()[source] > 0]
        targets = self.water.receiver.ravel()[source]

        def inside(pixels: np.ndarray) -> np.ndarray:
            row, col = np.divmod(pixels, width)
            return np.asarray((top <= row) & (row < bottom) & (left <= col) & (col < right))

        local = inside(source)
        return [
            {
                "from_pixel": int(source[index]),
                "to_pixel": int(targets[index]),
                "direction": "out" if local[index] else "in",
                "ref": _ref(int(self.water.bodies.flat[source[index]])),
                "q_m3s": float(self.water.discharge_m3s.flat[source[index]]),
            }
            for index in np.flatnonzero(local != inside(targets))
        ]

    def around(
        self,
        lat: float,
        lon: float,
        span_km: float,
        *,
        tier: str = "truth",
        span_km_y: float | None = None,
    ) -> dict[str, Any]:
        """Cover the display rectangle's circumcircle plus an interpolation and river halo."""
        height = span_km if span_km_y is None else span_km_y
        if not (
            -90 < lat < 90
            and -180 <= lon <= 180
            and 0 < span_km < math.inf
            and 0 < height < math.inf
        ):
            raise ValueError("Invalid window centre or span")
        angle = math.hypot(span_km, height) / (2 * self.meta["radius_km"])
        dy = math.degrees(angle)
        if abs(lat) + dy >= 90:
            raise ValueError("Polar snapshot export is not supported")
        dx = math.degrees(math.asin(math.sin(angle) / math.cos(math.radians(lat))))
        result = self.window(
            top=math.floor((90 - lat - dy) / self.step) - 2,
            left=math.floor((180 + lon - dx) / self.step) - 2,
            bottom=math.ceil((90 - lat + dy) / self.step) + 2,
            right=math.ceil((180 + lon + dx) / self.step) + 2,
            tier=tier,
        )
        result["view"] = {"lat": lat, "lon": lon, "span_km": span_km, "span_km_y": height}
        return result

    def window(
        self, *, top: int, left: int, bottom: int, right: int, tier: str = "truth"
    ) -> dict[str, Any]:
        """Export a half-open native rectangle with global reach identities and flows."""
        truth = self.truth
        if tier not in {"truth", "90m", "30m"}:
            raise ValueError("Unknown requested tier")
        if not (0 < top < bottom < truth.height and 0 <= left < right <= truth.width):
            raise ValueError("Choose a rectangle away from the poles and longitude seam")
        if max(bottom - top, right - left) > 512 or 2 * (right - left) >= truth.width:
            raise ValueError("Snapshot limit is 512 pixels per side and less than half a globe")
        selection = np.s_[top:bottom, left:right]
        codes = self.water.bodies[selection]
        unique = np.unique(codes)
        refs = {int(code): _ref(int(code)) for code in unique}
        tiles = [
            f"truth/{row}/{col}"
            for row in range(top // TILE_PX, (bottom - 1) // TILE_PX + 1)
            for col in range(left // TILE_PX, (right - 1) // TILE_PX + 1)
        ]
        return {
            "schema": SCHEMA,
            "parent": self.revision,
            "state": "accepted",
            "tier": "truth",
            "requested_tier": tier,
            "fallback": "no_joint_fine_coverage" if tier != "truth" else None,
            "planet": self.meta["planet"],
            "sea_level_m": self.meta["sea_level_m"],
            "tiles": {key: self.meta["tiles"][key] for key in tiles},
            "tile_px": TILE_PX,
            "resampling": "native",
            "river_sections": self._sections(top, left, bottom, right),
            "grid": {
                "north_deg": 90 - top * self.step,
                "west_deg": left * self.step - 180,
                "step_deg": self.step,
                "radius_km": self.meta["radius_km"],
            },
            "elevation_m": truth.metres(truth.values[selection]).tolist(),
            "water": [[refs[int(code)] for code in row] for row in codes],
            "bodies": {ref: self._body(code) for code, ref in refs.items() if ref},
            "discharge_m3s": self.water.discharge_m3s[selection].tolist(),
            "receiver_pixel": self.water.receiver[selection].tolist(),
            "global_width": truth.width,
        }
