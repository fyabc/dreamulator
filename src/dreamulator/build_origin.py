"""Per-layer provenance. An app update alone never invalidates a saved build."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import TYPE_CHECKING, Any

from dreamulator import __version__
from dreamulator.models.layers import Layer

if TYPE_CHECKING:
    from dreamulator.engine.base import BaseEngine, EngineResult
    from dreamulator.resolver import LayerResolver

ORIGIN = "build-origin.json"
PIN = "layers/geological/derived/terrain-pin.json"
CONTRACT = json.loads(Path(__file__).with_name("build_revisions.json").read_text(encoding="utf-8"))
REVISIONS: dict[str, int] = CONTRACT["algorithms"]
WRITERS: dict[str, dict[str, Any]] = CONTRACT["writers"]
MAX_ORIGIN_BYTES = 1024 * 1024


def _digest(data: object) -> str:
    return hashlib.sha256(
        json.dumps(data, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
    ).hexdigest()


def _read(path: Path) -> dict[str, Any]:
    if path.stat().st_size > MAX_ORIGIN_BYTES:
        raise ValueError("Oversized build origin")
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("Invalid build origin")
    return data


def read_origin(path: Path, name: str) -> dict[str, Any]:
    data = _read(path)
    if data.get("layer") != name or data.get("revision") != _digest(
        {key: value for key, value in data.items() if key != "revision"}
    ):
        raise ValueError("Damaged build origin")
    return data


def recorded_seed(directory: Path, layer: Layer) -> int:
    value = read_origin(directory / ORIGIN, layer.value).get("seed")
    if not isinstance(value, str) or not value.isdecimal():
        raise ValueError("Invalid build seed")
    return int(value)


def astronomy_seed(directory: Path | None, default: int) -> int:
    """Sky and neighborhood belong to the last successful astronomy build."""
    if directory is None or not (directory / ORIGIN).is_file():
        return default
    try:
        return recorded_seed(directory, Layer.ASTRONOMY)
    except (OSError, ValueError, RecursionError):
        # Older or damaged worlds remain viewable. Build compatibility still
        # prevents writing over a damaged receipt.
        return default


def saved_origins(resolver: LayerResolver) -> dict[str, dict[str, Any]]:
    """Read only bounded metadata, never the maps. Preserve unknown formats on disk."""
    origins = {}
    for name in REVISIONS:
        directory = resolver.find_derived_dir(Layer(name))
        if directory is None or not (directory / ORIGIN).exists():
            continue
        try:
            origins[name] = read_origin(directory / ORIGIN, name)
        except (OSError, ValueError, RecursionError):
            origins[name] = {}
    return origins


def terrain_pinned(resolver: LayerResolver) -> bool:
    """A branch cannot withdraw a protection owned by its parent."""
    return any((scope / PIN).exists() for scope in resolver.iter_scope_dirs())


def build_compatibility(resolver: LayerResolver) -> dict[str, list[str]]:
    origins = saved_origins(resolver)
    pinned = terrain_pinned(resolver)
    blocked = [
        name
        for name, data in origins.items()
        if type(data.get("format")) is not int
        or data["format"] != CONTRACT["format"]
        or type(data.get("algorithm")) is not int
        or data["algorithm"] != REVISIONS[name]
    ]
    versions = sorted(
        {
            data["software"]
            for data in origins.values()
            if isinstance(data.get("software"), str) and len(data["software"]) <= 64
        }
    )
    # A writer contract belongs to the layer that supplies its baseline. A
    # previous format-1 receipt without this section denotes the initial revision.
    incompatible = set()
    for key, rule in WRITERS.items():
        owner = rule["owner"]
        if owner not in origins or owner in blocked:
            continue
        saved = origins[owner].get("writers", {})
        version = saved.get(key, 1) if isinstance(saved, dict) else None
        if type(version) is not int or version != rule["revision"]:
            incompatible.add(key)

    if pinned:
        # A pinned copy can be viewed and authored, but ordinary writers may not
        # implicitly replace its baseline or adopt results against different inputs.
        blocked = list(dict.fromkeys([*CONTRACT["terrain_reuse"], *blocked]))
    operations = [
        key
        for key, rule in WRITERS.items()
        if key in incompatible
        or incompatible.intersection(rule.get("requires", []))
        or set(blocked).intersection(rule["layers"])
    ]
    # A full rebuild would overwrite the receipt protecting an older writer.
    layers = [
        name
        for name in REVISIONS
        if name in blocked or any(WRITERS[key]["owner"] == name for key in incompatible)
    ]
    result = {"protected_layers": layers, "versions": versions}
    if pinned:
        result["pinned_layers"] = list(CONTRACT["terrain_reuse"])
    if operations:
        result["protected_operations"] = operations
    return result


class ProtectedWriteError(ValueError):
    """Raised before an incompatible writer can touch the existing project."""


def check_write(world: Path, branch: str | None, operation: str, *, fork: bool = False) -> None:
    from dreamulator.resolver import LayerResolver

    if operation not in WRITERS:
        raise ValueError(f"Unknown write operation: {operation}")
    status = build_compatibility(LayerResolver(world, branch))
    protected = status.get("protected_operations", [])
    if operation in protected or (fork and "branch" in protected):
        layers = ", ".join(status["protected_layers"])
        raise ProtectedWriteError(
            f"Saved results protected ({layers}): cannot write {operation}. "
            "Keep the original and rebuild a copy from its inputs."
        )


def check_build_compatibility(resolver: LayerResolver) -> None:
    status = build_compatibility(resolver)
    if status.get("pinned_layers"):
        raise ProtectedWriteError("Pinned astronomy and terrain: rebuild in a new copy.")
    blocked = status["protected_layers"]
    if blocked:
        raise ValueError(
            f"Saved results protected ({', '.join(blocked)}): incompatible or damaged build "
            "origin. Keep the original, export a snapshot and rebuild in a new world."
        )


def _outputs(engine: BaseEngine, result: EngineResult) -> dict[str, str]:
    """Fingerprint declared artifacts at production time, not shared mutable working grids."""
    files = {}
    for label in result.output_files:
        path = Path(label)
        if not path.is_absolute() and not path.is_relative_to(engine.layer_output_dir):
            if label.startswith("maps/"):
                path = engine.maps_output_dir / label[5:]
            else:
                path = engine.output_path(label)
        if not path.is_file() or path.name in {"map.yaml", "sky_background.yaml"}:
            continue
        if path.is_relative_to(engine.maps_output_dir):
            name = "maps/" + path.relative_to(engine.maps_output_dir).as_posix()
            if "/mesh/" in name:
                continue
        elif path.is_relative_to(engine.layer_output_dir):
            name = path.relative_to(engine.layer_output_dir).as_posix()
        else:
            continue
        with path.open("rb") as stream:
            files[name] = hashlib.file_digest(stream, "sha256").hexdigest()
    return files


def write_origin(engine: BaseEngine, result: EngineResult, software: str = __version__) -> None:
    from dreamulator.parameter_projection import write_input_projection

    name = engine.layer.value
    projection = write_input_projection(engine)
    if name not in REVISIONS:
        return
    upstream = {}
    for dependency in engine.requires:
        directory = engine.layer_derived_dirs.get(dependency)
        if directory and (directory / ORIGIN).is_file():
            upstream[dependency] = _read(directory / ORIGIN)["revision"]
        else:
            upstream[dependency] = None
    data: dict[str, Any] = {
        "format": CONTRACT["format"],
        "software": software,
        "layer": name,
        "algorithm": REVISIONS[name],
        "writers": {
            key: rule["revision"] for key, rule in WRITERS.items() if rule["owner"] == name
        },
        "seed": str(engine.seed),
        "inputs": _read(projection),
        "upstream": upstream,
        "outputs": _outputs(engine, result),
    }
    if name in CONTRACT["terrain_reuse"]:
        data["reuse_contract"] = CONTRACT["terrain_reuse"][name]
    if name == "geological" and result.metadata.get("planet_id"):
        from dreamulator.terrain_reuse import record_surface

        surface = record_surface(engine.maps_output_dir, str(result.metadata["planet_id"]))
        if surface is not None:
            data["surface"] = surface
    _save_origin(engine.layer_output_dir / ORIGIN, data)


def _save_origin(target: Path, data: dict[str, Any]) -> None:
    data.pop("revision", None)
    data["revision"] = _digest(data)
    payload = json.dumps(data, sort_keys=True).encode()
    if len(payload) > MAX_ORIGIN_BYTES:
        raise ValueError("Oversized build origin")
    temp = target.with_suffix(".json.prev")
    temp.write_bytes(payload)
    temp.replace(target)


def refresh_catalog_atmosphere(engine: BaseEngine) -> None:
    """Refresh the display copy of climate-only fields without recomputing or re-signing terrain."""
    import yaml

    from dreamulator.engine.physical_inputs import overlay_catalog_atmosphere

    astronomy = engine.layer_derived_dirs.get("astronomy")
    geology = engine.layer_derived_dirs.get("geological")
    planets = engine.find_input("planets.yaml")
    if not astronomy or not geology or not planets:
        return
    path = astronomy / "system_catalog.yaml"
    if not all(p.is_file() for p in (path, astronomy / ORIGIN, geology / ORIGIN)):
        return
    raw = path.read_bytes()
    catalog = yaml.safe_load(raw)
    if not isinstance(catalog, dict) or not overlay_catalog_atmosphere(catalog, planets):
        return
    astro = read_origin(astronomy / ORIGIN, "astronomy")
    geo = read_origin(geology / ORIGIN, "geological")
    if astro["outputs"].get(path.name) != hashlib.sha256(raw).hexdigest():
        raise ValueError("The stored system catalog was modified. Rebuild from astronomy.")
    if geo["upstream"].get("astronomy") != astro["revision"]:
        raise ValueError("Stale geological dependency. Rebuild from geology.")

    # Keep the generated header and the original line endings. Only the catalog
    # checksum and the dependency link change. Never replace the surface evidence.
    header = b"".join(line for line in raw.splitlines(keepends=True) if line.startswith(b"#"))
    body = yaml.dump(catalog, default_flow_style=False, allow_unicode=True, sort_keys=False)
    if b"\r\n" in raw:
        body = body.replace("\n", "\r\n")
    payload = header + body.encode("utf-8")
    temp = path.with_suffix(".yaml.prev")
    temp.write_bytes(payload)
    temp.replace(path)
    astro["outputs"][path.name] = hashlib.sha256(payload).hexdigest()
    _save_origin(astronomy / ORIGIN, astro)
    geo["upstream"]["astronomy"] = astro["revision"]
    _save_origin(geology / ORIGIN, geo)
