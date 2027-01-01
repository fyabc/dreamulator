"""Project selected joint windows before packaging. Never ship the refinement store."""

from __future__ import annotations

import hashlib
import json
import re
from typing import TYPE_CHECKING, Any

from dreamulator.city.water_policy import city_window_mode
from dreamulator.map.cube_snapshot import TIERS
from dreamulator.map.published_terrain import verified_window
from dreamulator.map.region_sheet import has_ground, region_ground, region_overview, region_sheet
from dreamulator.map.window_catalog import catalog, record

if TYPE_CHECKING:
    from collections.abc import Iterator
    from pathlib import Path

    from dreamulator.map.manager import MapManager

DIRECTORY = "_featured"
SCHEMA = "featured-windows-v2"
DIGEST = re.compile("[0-9a-f]{64}")
Pins = dict[str, tuple[str, str, str]]


def city_pins(scope: Path) -> dict[str, Pins]:
    """Only direct plans in this scope can select windows in its own map store."""
    from dreamulator.city.catalog import city_catalog_from_derived_dir

    derived = scope / "layers/civilization/derived"
    result: dict[str, Pins] = {}
    settlements = None
    for entry in city_catalog_from_derived_dir(derived)["cities"]:
        tile = entry["tile"]
        if not ("window" in tile or "pair" in tile) or entry["settlement_key"].startswith("_"):
            continue
        from dreamulator.city.plan import _content_sha256

        if settlements is None:
            document = json.loads((derived / "settlements.json").read_bytes())
            planet = document["planet"]["id"]
            settlements = {row["id"] for row in document["settlements"]}
        path = derived / "cities" / (entry["settlement_key"] + ".json")
        plan = json.loads(path.read_bytes())
        if (
            entry["planet"] != planet
            or entry["settlement_id"] not in settlements
            or plan["tile"].get("sha256") != tile.get("window")
            or not entry["checks"]["passed"]
            or entry["content_sha256"] != _content_sha256(plan)
            or tile["tier_id"] != "30m"
            or not all(DIGEST.fullmatch(tile.get(k) or "") for k in ("parent", "pair", "window"))
        ):
            raise ValueError(f"Invalid city window reference: {path}")
        pins = result.setdefault(entry["planet"], {})
        pin = (tile["parent"], tile["pair"], plan["hydrology"]["water_mode"])
        if pins.setdefault(tile["window"], pin) != pin:
            raise ValueError(f"Conflicting city window references: {path}")
    return result


def _check(data: dict[str, Any], pin: tuple[str, str, str] | None) -> None:
    mode = city_window_mode(data)
    if (
        mode is None
        or (pin is None and mode != "strict")
        or not has_ground(data)
        or data.get("fallback")
        or data["tier"] != data["requested_tier"]
        or (pin and (pin != (data["parent"], data["pair"], mode) or data["tier"] != "30m"))
    ):
        raise ValueError(
            "Featured windows require matching strict water or a city's simple 30m window"
        )


def _products(digest: str, data: dict[str, Any]) -> Iterator[str]:
    yield f"sheets/{digest}.msgpack"
    yield f"flights/{digest}.msgpack"
    if has_ground(data):
        yield f"overview/{data['parent']}.msgpack"
        for tier in TIERS[1 : TIERS.index(data["tier"]) + 1]:
            yield f"ground/{digest}.{tier}.msgpack"


def products(
    manager: MapManager,
    planet: str,
    digest: str,
    payload: bytes,
    data: dict[str, Any],
    written: set[str],
) -> Iterator[tuple[str, bytes]]:
    """Use the same renderer and layout for local exports and release archives."""
    for key in _products(digest, data):
        if key in written:
            continue
        written.add(key)
        folder = key.split("/")[0]
        if folder == "overview":
            yield key, region_overview(manager, planet, data["parent"])
        elif folder == "ground":
            yield key, region_ground(manager, payload, digest, tier=key.split(".")[1])
        else:
            flight = manager if folder == "flights" else None
            yield key, region_sheet(payload, digest, flight=flight)


def package_assets(
    manager: MapManager, directory: Path, pins: Pins, extra: set[str]
) -> Iterator[tuple[str, bytes]]:
    from dreamulator.map.terrain_pyramid import TerrainPyramid

    store = TerrainPyramid(directory)
    written: set[str] = set()
    hashes = {}
    for digest in sorted(pins.keys() | extra):
        payload, data = verified_window(store, directory.name, digest)
        _check(data, pins.get(digest))
        yield f"windows/{digest}.json", payload
        for key, value in products(manager, directory.name, digest, payload, data, written):
            hashes[key] = hashlib.sha256(value).hexdigest()
            yield key, value
    overview = f"overview/{store.revision}.msgpack"
    if overview not in written and store.grid is not None:
        value = region_overview(manager, directory.name, store.revision)
        hashes[overview] = hashlib.sha256(value).hexdigest()
        yield overview, value
    manifest = dict(
        schema=SCHEMA,
        planet=directory.name,
        parent=store.revision,
        root_manifest=(store.directory / "manifest.json").read_text(encoding="utf-8"),
        inputs=store.meta["inputs"],
        grid_id=store.meta["grid_id"],
        windows=sorted(pins.keys() | extra),
        products=hashes,
    )
    yield "manifest.json", json.dumps(manifest, sort_keys=True).encode()


def read_bundle(directory: Path, pins: Pins) -> tuple[dict[str, bytes], dict[str, Path]]:
    """Validate before replacing any output. Never copy an arbitrary archive path."""
    from dreamulator.map.terrain_pyramid import CUBE_SCHEMA, _sources, checked_water_manifest

    source = directory / DIRECTORY
    manifest = source / "manifest.json"
    if not source.exists() and not pins:
        return {}, {}
    if not manifest.is_file():
        raise ValueError(f"Missing featured window manifest: {directory}")
    data = json.loads(manifest.read_bytes())
    parent = data["parent"]
    proof = data.get("root_manifest")
    if not isinstance(proof, str) or data.get("schema") != SCHEMA:
        raise ValueError(f"Missing current hydrology manifest; rebuild the release: {directory}")
    root = checked_water_manifest(proof.encode("utf-8"), parent)
    if (
        root["schema"] != CUBE_SCHEMA
        or root["planet"] != directory.name
        or root["grid_id"] != data["grid_id"]
        or not isinstance(root.get("inputs"), dict)
        or data["windows"] != sorted(set(data["windows"]))
        or data["planet"] != directory.name
        or not isinstance(data.get("inputs"), dict)
        # Featured windows and the standalone overview both come from a cube root.
        or data["inputs"] != _sources(directory, data["inputs"], cube_target=True)
        # Older mesh receipts fingerprint the entire file instead of grid positions.
        # When both representations occur, verify both against the actual inputs.
        or (
            root["inputs"] != data["inputs"]
            and root["inputs"] != _sources(directory, root["inputs"], cube_target=True)
        )
        or not DIGEST.fullmatch(parent)
        or not pins.keys() <= set(data["windows"])
    ):
        raise ValueError(f"Invalid featured window manifest: {directory}")
    windows = {}
    files = {}
    records = {}
    for digest in data["windows"]:
        if not DIGEST.fullmatch(digest):
            raise ValueError("Invalid featured window digest")
        key = f"windows/{digest}.json"
        payload = (source / key).read_bytes()
        view = json.loads(payload)
        if (
            hashlib.sha256(payload).hexdigest() != digest
            or view["planet"] != directory.name
            or view["parent"] != parent
            or view["grid"]["grid_id"] != data["grid_id"]
        ):
            raise ValueError(f"Mismatched featured window: {digest}")
        _check(view, pins.get(digest))
        windows[key] = payload
        records[digest] = record(view, len(payload))
        for name in _products(digest, view):
            files[name] = source / name
    overview = f"overview/{parent}.msgpack"
    if not records:
        files[overview] = source / overview
    if files.keys() != data["products"].keys():
        raise ValueError("Incomplete featured window products")
    for name, path in files.items():
        if hashlib.sha256(path.read_bytes()).hexdigest() != data["products"][name]:
            raise ValueError(f"Corrupt featured product: {name}")
    if not records:
        return {}, files
    index = catalog(directory.name, parent, data["grid_id"], records)
    windows["windows/index.json"] = json.dumps(index, sort_keys=True).encode()
    return windows, files
