"""The small subset of world snapshots accepted by the browser creation workflow."""

import hashlib
import json
import re
from pathlib import Path

from PIL import Image
from pydantic import ValidationError

from dreamulator.io.loader import load_world, load_yaml_model
from dreamulator.map.elevation_input import load_elevation_sources
from dreamulator.map.models import MapMetadata
from dreamulator.models.planet import Planet
from dreamulator.models.stellar import StellarSystem
from dreamulator.world_creation import MAX_CREATION_BYTES as MAX_CREATION_BYTES
from dreamulator.world_creation import WorldCreateRequest, validate_creation_id


def browser_pin_files(staged: Path) -> set[str]:
    """A projected EPS orbit and its provenance must travel together."""
    from dreamulator.gcm.fields import GCM_FIELDS_FILENAME, file_sha256, provenance_path

    path = staged / "layers/climate/input" / GCM_FIELDS_FILENAME
    info = provenance_path(path)
    if not path.exists() and not info.exists():
        return set()
    if not path.is_file() or not info.is_file() or info.stat().st_size > 1024**2:
        raise ValueError("Incomplete EPS climate inputs")
    metadata = json.loads(info.read_bytes())
    if metadata.get("source") != "ourwebeps" or metadata.get("sha256") != file_sha256(path):
        raise ValueError("Invalid EPS field provenance")
    return {p.relative_to(staged).as_posix() for p in (path, info)}


PLANET = "planet_terra"
CREATION = "browser-creation.json"
GEO_INPUT = "layers/geological/input"
EXPERIMENT = "layers/climate/derived/browser-temperature"
ARTIFACTS = ("manifest.json", "heightmap.png", "temperature.json")


def browser_creation_files(world: Path) -> dict[str, Path]:
    manifest = world / CREATION
    if not manifest.is_file() or manifest.stat().st_size > 8192:
        return {}
    data = json.loads(manifest.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or data.get("version") != 1:
        return {}
    digest = data.get("sha256")
    if not isinstance(digest, str) or not re.fullmatch(r"[a-f0-9]{64}", digest):
        return {}
    files = {
        ARTIFACTS[0]: manifest,
        ARTIFACTS[1]: world / GEO_INPUT / "elevation_sources" / f"{digest}.bin",
    }
    if data.get("temperature") is True:
        files[ARTIFACTS[2]] = world / EXPERIMENT / "temperature.json"
    return {
        name: path
        for name, path in files.items()
        if path.is_file() and path.resolve().is_relative_to(world.resolve())
    }


def _validate_artwork(staged: Path, digest: object, dimensions: list[int]) -> str:
    """The optional original drawing is kept separate from the single-channel engine input."""
    name = f"{GEO_INPUT}/source-artwork.bin"
    path = staged / name
    if not path.is_file() or path.stat().st_size > 32 * 1024**2:
        raise ValueError("Missing or oversized source artwork")
    with path.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
            raise ValueError("Source artwork checksum mismatch")
    with Image.open(path, formats=["PNG", "JPEG"]) as image:
        if list(image.size) != dimensions:
            raise ValueError("Incorrect source artwork dimensions")
        image.verify()
    return name


def validate_browser_creation(staged: Path, world_id: str) -> None:
    validate_creation_id(world_id)
    artifacts = browser_creation_files(staged)
    if not set(ARTIFACTS[:2]).issubset(artifacts):
        raise ValueError("Missing world creation manifest or original image")
    original = artifacts[ARTIFACTS[1]]
    original_path = original.relative_to(staged).as_posix()
    has_temperature = ARTIFACTS[2] in artifacts
    derived_path = f"maps/{PLANET}/terrain/exchange.png"
    legacy_derived_path = f"maps/{PLANET}/elevation.png"
    try:
        manifest = json.loads(artifacts[ARTIFACTS[0]].read_text(encoding="utf-8"))
        sources = load_elevation_sources(staged / GEO_INPUT / "elevation_imports.yaml")
    except (ValidationError, ValueError, json.JSONDecodeError) as error:
        raise ValueError("Invalid new-world inputs") from error
    source = sources.get(PLANET)
    # A threshold mapping is a piecewise GREY→metres contract that the linear map scale
    # cannot decode, so such snapshots carry a derived metres raster at the map path.
    threshold = (
        source is not None
        and source.provenance.mapping is not None
        and source.provenance.mapping.mode == "threshold"
    )
    expected = {
        "world.yaml",
        CREATION,
        "layers/astronomy/input/stellar.yaml",
        f"{GEO_INPUT}/planets.yaml",
        f"{GEO_INPUT}/terrain_config.yaml",
        f"{GEO_INPUT}/elevation_imports.yaml",
        f"maps/{PLANET}/map.yaml",
        original_path,
    }
    eps_path = "layers/climate/input/eps.yaml"
    expected.update(browser_pin_files(staged))
    if (staged / eps_path).is_file():
        expected.add(eps_path)
    forcing_path = "layers/climate/input/climate_forcing.yaml"
    if (staged / forcing_path).is_file():
        from dreamulator.climate_trial import BranchClimateForcing

        BranchClimateForcing.model_validate_json((staged / forcing_path).read_bytes())
        expected.add(forcing_path)
    naming_path = "layers/civilization/input/settlement_config.yaml"
    if "naming" in manifest or "civilization_level" in manifest:
        expected.add(naming_path)
    derived_file = derived_path if (staged / derived_path).is_file() else legacy_derived_path
    if threshold:
        expected.add(derived_file)
    if has_temperature:
        expected.update({f"{EXPERIMENT}/metadata.json", f"{EXPERIMENT}/temperature.json"})
    artwork = None
    if "artworkSha256" in manifest and source is not None:
        artwork = _validate_artwork(
            staged, manifest["artworkSha256"], source.provenance.source_resolution
        )
        expected.add(artwork)
    actual = {path.relative_to(staged).as_posix() for path in staged.rglob("*") if path.is_file()}
    if actual != expected:
        raise ValueError("Unexpected content in new-world snapshot")
    for path in expected - {
        f"{EXPERIMENT}/temperature.json",
        original_path,
        artwork,
        derived_path,
        legacy_derived_path,
    }:
        if (staged / path).stat().st_size > 8192:
            raise ValueError("World creation metadata is too large")
    if eps_path in expected:
        from dreamulator.parameter_lab import eps_surface_values

        eps_surface_values(staged, None, PLANET)
    if original.stat().st_size > 32 * 1024**2:
        raise ValueError("Original heightmap is too large")
    try:
        if manifest.get("id") != world_id or manifest.get("temperature") is not has_temperature:
            raise ValueError("Incorrect world creation manifest")
        from dreamulator.map.pipeline_types import TerrainPipelineConfig

        request = WorldCreateRequest(
            name=world_id,
            title=manifest["title"],
            seed=manifest["seed"],
            num_cells=manifest["meshCells"],
            truth_face_pixels=manifest.get("waterFacePixels"),
            naming=manifest.get("naming"),
            civilization_level=manifest.get("civilization_level"),
        )
        if request.title is None or request.seed is None or request.num_cells is None:
            raise ValueError("Incomplete heightmap settings")
        if "naming" in manifest or "civilization_level" in manifest:
            settings = json.loads((staged / naming_path).read_text(encoding="utf-8"))
            if not request.settlement_options() or settings != request.settlement_options():
                raise ValueError("Settlement configuration does not match its manifest")
        terrain = TerrainPipelineConfig.from_yaml(
            staged / GEO_INPUT / "terrain_config.yaml", world_seed=request.seed
        )
        if (
            terrain.num_nodes != request.num_cells
            or terrain.truth_face_pixels != request.truth_face_pixels
        ):
            raise ValueError("Heightmap grid does not match its manifest")
        config = load_world(staged)
        if (
            config.reference_anchor
            or config.metadata.name != world_id
            or config.metadata.description != request.title
            or config.seed.seed != request.seed
            or config.planet_ids != [PLANET]
        ):
            raise ValueError("Invalid world configuration")
        if set(sources) != {PLANET} or source is None or source.sha256 != manifest["sha256"]:
            raise ValueError("Incorrect elevation source declaration")
        with original.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != source.sha256:
                raise ValueError("Original heightmap checksum mismatch")
        with Image.open(original, formats=["PNG"]) as image:
            if (
                image.width != 2 * image.height
                or image.width > 8192
                or image.mode not in {"L", "I;16", "I"}
                or image.info.get("interlace")
                or list(image.size) != source.provenance.output_resolution
                or list(image.size) != source.provenance.source_resolution
            ):
                raise ValueError("Expected a 2:1 8- or 16-bit grayscale PNG")
            image.verify()
        if threshold:
            with Image.open(staged / derived_file, formats=["PNG"]) as raster:
                if (
                    raster.mode not in {"I;16", "I"}
                    or raster.info.get("interlace")
                    or list(raster.size) != source.provenance.output_resolution
                ):
                    raise ValueError("Expected a 16-bit grayscale elevation raster")
                raster.verify()
        system = load_yaml_model(staged / "layers/astronomy/input/stellar.yaml", StellarSystem)
        catalog = json.loads((staged / GEO_INPUT / "planets.yaml").read_text(encoding="utf-8"))
        planets = catalog.get("planets") if isinstance(catalog, dict) else None
        if (
            not isinstance(planets, list)
            or not planets
            or not isinstance(planets[0], dict)
            or planets[0].get("id") != PLANET
        ):
            raise ValueError("Invalid primary planet")
        entries = [Planet.model_validate(planet) for planet in planets]
        if len({p.id for p in entries}) != len(entries):
            raise ValueError("Duplicate planet")
        stars = {star.id for star in system.stars}
        direct = {o.body_id for o in system.orbits if o.parent_id in stars}
        for planet in entries[1:]:
            if not re.fullmatch(r"(planet|satellite)_[0-9a-f]{16}", planet.id):
                raise ValueError("Invalid additional planet ID")
            satellite = planet.id.startswith("satellite_")
            parents = direct if satellite else stars
            records = [b for b in system.bodies if b.id == planet.id]
            if (
                planet.orbits not in parents
                or planet.id in stars
                or len(records) != 1
                or records[0].body_type != ("natural_satellite" if satellite else "planet")
            ):
                raise ValueError("Invalid additional body or parent")
            matches = [o for o in system.orbits if o.body_id == planet.id]
            if len(matches) != 1 or matches[0].parent_id != planet.orbits:
                raise ValueError("Missing or inconsistent additional body")
        load_yaml_model(staged / "maps" / PLANET / "map.yaml", MapMetadata)
    except (
        KeyError,
        TypeError,
        ValidationError,
        Image.DecompressionBombError,
        SyntaxError,
    ) as error:
        raise ValueError("Invalid new-world inputs") from error
