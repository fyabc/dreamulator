#!/usr/bin/env python3
"""Rebuild worlds in-place on ``data/worlds`` and publish the data to a GitHub Release.

Target architecture (post-LFS): git tracks only authored input + code. The generated
maps (large, slow) and derived YAML (small, fast) are gitignored
(``data/worlds/**/maps/`` + ``data/worlds/**/derived/``) and published as a single
tarball on a fixed GitHub Release tag ``worlds-data``; the Pages deploy workflow
downloads that tarball before running the static export.

This script performs the whole "rebuild + publish" loop in one command:

  1. Rebuild every bundled world (``DEFAULT_WORLDS``) in-place on ``data/worlds``
     (the default data dir; the output is gitignored, so it does not dirty the
     working tree), plus every published branch of those worlds.  Procedural
     worlds run ``dreamulator build``; imported (real-data) worlds such as
     ``earth`` run their importer scripts instead. In a clean staging tree,
     --earth-reference can supply the reviewed observation maps. Each build writes
     a ``maps/_publish_stamp.json`` recording the code digest it was built with.
  2. Package the generated maps and derived directories into a tarball.  Only
     bundled worlds are collected; local scratch worlds, ``refinement`` caches
     and display bulk never travel.  Packaging refuses products whose stamp
     predates the current code, so stale-schema rasters can never ship against
     a new frontend.
  3. Upload the tarball to the ``worlds-data`` release.  The tarball is packaged
     into ``exports/release/`` (gitignored) and stays there after the run, so a
     failed upload can retry without repackaging and the file doubles as an
     audit copy of what was published.

Usage::

    uv run python scripts/release/publish_world_data.py                 # rebuild all + publish
    uv run python scripts/release/publish_world_data.py --worlds demo # rebuild one world
    uv run python scripts/release/publish_world_data.py --skip-build --allow-stale
                                                                        # emergency tail only
    uv run python scripts/release/publish_world_data.py --dry-run       # build+package, no upload
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import subprocess
import sys
import tarfile
from datetime import UTC, datetime
from pathlib import Path

DEFAULT_TAG = "worlds-data"
TARBALL_NAME = "worlds-data.tar.gz"
DEFAULT_WORLDS = ("demo", "earth")


def _project_root() -> Path:
    return Path(__file__).resolve().parents[2]


def _dreamulator_cli() -> Path:
    """The ``dreamulator`` console script next to the running interpreter.

    Invoking it directly (rather than ``uv run dreamulator``) avoids the package
    rebuild that ``uv run`` triggers on every source change, and so avoids the
    ``.exe`` file-lock problem when an IDE holds the venv open.
    """
    name = "dreamulator.exe" if sys.platform == "win32" else "dreamulator"
    return Path(sys.executable).with_name(name)


def _code_digest() -> str:
    """Fingerprint of the engine and importer code that produces the products.

    Packaging refuses products whose stamp predates the current code, so a
    ``--skip-build`` tail can never ship stale-schema rasters against a new
    frontend (the 2026-12-16 earth climate incident).
    """
    root = _project_root()
    h = hashlib.sha256()
    for base in ("src/dreamulator", "scripts"):
        for path in sorted((root / base).rglob("*.py")):
            h.update(str(path.relative_to(root)).encode("utf-8"))
            h.update(path.read_bytes())
    return h.hexdigest()


def _stamp_path(worlds_dir: Path, world: str, branch: str | None) -> Path:
    base = worlds_dir / world
    if branch is not None:
        base = base / "branches" / branch
    return base / "maps" / "_publish_stamp.json"


def _write_stamp(
    worlds_dir: Path, world: str, branch: str | None = None, *, earth_reference: str | None = None
) -> None:
    path = _stamp_path(worlds_dir, world, branch)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(
            {
                "code_digest": _code_digest(),
                "built_at": datetime.now(UTC).isoformat(timespec="seconds"),
                "world": world,
                "branch": branch,
                **({"earth_reference_sha256": earth_reference} if earth_reference else {}),
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )


def _published_branches(worlds_dir: Path, world: str) -> list[str]:
    """Every non-local-only branch of a bundled world is rebuilt and published."""
    from local_branches import local_only_branches

    root = _project_root()
    local_only = local_only_branches(root, worlds_dir / world)
    branches_dir = worlds_dir / world / "branches"
    if not branches_dir.is_dir():
        return []
    return sorted(
        p.name
        for p in branches_dir.iterdir()
        if p.is_dir() and p.name not in local_only and not p.name.startswith(".")
    )


def _check_stamps(worlds_dir: Path) -> None:
    digest = _code_digest()
    stale: list[str] = []
    for world in DEFAULT_WORLDS:
        for branch in [None, *_published_branches(worlds_dir, world)]:
            path = _stamp_path(worlds_dir, world, branch)
            label = f"{world}" + (f"/{branch}" if branch else "")
            if not path.is_file():
                stale.append(f"{label}: no build stamp (never built by publish)")
                continue
            stamp = json.loads(path.read_text(encoding="utf-8"))
            if stamp.get("world") != world or stamp.get("branch") != branch:
                stale.append(f"{label}: stamp belongs to a different world or branch")
            elif stamp.get("code_digest") != digest:
                stale.append(f"{label}: products predate the current code")
            elif "earth_reference_sha256" in stamp:
                from earth_reference import check_reference

                if world != "earth" or branch is not None:
                    stale.append(f"{label}: only the earth root may reuse observations")
                    continue
                check_reference(worlds_dir / world, stamp["earth_reference_sha256"])
    if stale:
        print("Refusing to package stale products:", file=sys.stderr)
        for line in stale:
            print(f"  {line}", file=sys.stderr)
        print("Run a full publish (default) or pass --allow-stale to override.", file=sys.stderr)
        sys.exit(1)


def _stale_city_siting(scope: Path) -> bool:
    """Check the siting evidence before resolving city IDs, which may themselves be stale."""
    from dreamulator.city.catalog import city_catalog_from_derived_dir
    from dreamulator.engine.civilization_water import with_water_revision

    derived = scope / "layers/civilization/derived"
    parents = {
        entry["tile"].get("parent")
        for entry in city_catalog_from_derived_dir(derived)["cities"]
        if "window" in entry["tile"] and not entry["settlement_key"].startswith("_")
    }
    if not parents:
        return False
    if len(parents) != 1 or not all(parents):
        raise ValueError(f"Missing or conflicting city hydrology versions: {scope}")
    document = json.loads((derived / "settlements.json").read_bytes())
    return bool(with_water_revision(document, parents.pop()).get("water_update_available"))


def _build_world(world: str, worlds_dir: Path, branch: str | None = None) -> None:
    cli = _dreamulator_cli()
    args = ["build", world, "--force", "--data-dir", str(worlds_dir)]
    if branch is not None:
        args += ["--branch", branch]
    # Fallback: uv run (slower, but works if the console script is missing).
    cmd = [str(cli), *args] if cli.exists() else ["uv", "run", "dreamulator", *args]
    print(f"Building '{world}'" + (f" branch '{branch}'" if branch else "") + " ...")
    subprocess.run(cmd, check=True)
    scope = worlds_dir / world
    if branch:
        scope = scope / "branches" / branch
    if _stale_city_siting(scope):
        # The hydrology root fingerprints the final mesh, including habitability.
        # On a cold build those columns are written after the first siting pass.
        # Re-enter only civilization, whose normal reader validates the full root.
        print("Rechecking city siting against the completed mesh ...")
        subprocess.run([*cmd, "--only", "civilization"], check=True)
        if _stale_city_siting(scope):
            raise ValueError(
                f"City hydrology still mismatched after rebuilding civilization: {scope}"
            )
    _write_stamp(worlds_dir, world, branch)


# Real-data (imported) worlds are not procedurally generated — their ``maps/``
# comes from dedicated import scripts, not ``dreamulator build``.  Each step is
# ``(scripts subdir, module, cli style, extra args)``; two CLI conventions exist:
#   "output-dir" — scripts/earth importers take ``--output-dir <maps/<planet_id>>``
#   "data-dir"   — scripts/solar importers take ``--data-dir <worlds root>`` and
#                  register their own planet_id (import_solar_common.register_solar_planet)
# The raw data is cached (``earth/`` and ``climatology/`` under the work directory;
# ``solar/`` under the same directory for
# the solar bodies).  DEMs auto-download when missing; the climate sources
# (MCD/VCD ASCII slices, Diviner GCP bands, TAM nc) do NOT — they must be
# pre-fetched per docs/knowledge/planetary_science/solar_system_data_sources.md.
_IMPORTED_WORLDS: dict[str, list[tuple[str, str, str, list[str]]]] = {
    "earth": [
        (
            "earth",
            "import_earth_elevation",
            "output-dir",
            [
                "--resolution",
                "4096x2048",
                "--mesh-nodes",
                "153600",
                "--seed",
                "42",
                "--skip-download",
            ],
        ),
        ("earth", "import_earth_tectonics", "output-dir", []),
        ("earth", "import_earth_watermask", "output-dir", []),
        ("earth", "import_earth_climate", "output-dir", []),
        # UCC yearly descriptors + profile-v0 classification derived from the
        # OBSERVED monthly climate (the root is never built — this importer-side
        # script is the obs counterpart of the engine's yearly export block).
        ("earth", "export_earth_yearly", "output-dir", []),
        # Solar-system reference bodies live inside the earth world as planet
        # maps (UCC-01 4d).  Mesh sizes follow each body's climate-data
        # resolution (Mars 10k / Moon 100k / Venus 10k / Titan 3k — defaults
        # baked into the importers).
        ("solar", "import_mars", "data-dir", []),
        ("solar", "import_moon", "data-dir", []),
        ("solar", "import_venus", "data-dir", []),
        ("solar", "import_titan", "data-dir", []),
    ],
}

# Imported worlds whose astronomy derived layer must also be refreshed before
# packaging: the static site's body selector reads the derived system catalog
# (merged stellar.yaml), so a newly added satellite is invisible on Pages until
# this layer is rebuilt.  Astronomy only — the earth-root-never-built anchor
# rule targets the climate/model layers, not input-derived catalogs.
_IMPORT_DERIVED_LAYERS: dict[str, list[str]] = {"earth": ["astronomy"]}


def _build_layers(world: str, layers: list[str], worlds_dir: Path) -> None:
    """``dreamulator build <world> --only <layer> --force`` for each layer."""
    cli = _dreamulator_cli()
    for layer in layers:
        if cli.exists():
            cmd = [
                str(cli),
                "build",
                world,
                "--only",
                layer,
                "--force",
                "--data-dir",
                str(worlds_dir),
            ]
        else:
            cmd = [
                "uv",
                "run",
                "dreamulator",
                "build",
                world,
                "--only",
                layer,
                "--force",
                "--data-dir",
                str(worlds_dir),
            ]
        print(f"Building '{world}' layer '{layer}' ...")
        subprocess.run(cmd, check=True)


def _import_world(world: str, worlds_dir: Path, proxy: str | None = None) -> None:
    """Rebuild an imported world: refresh declared derived layers, then run the
    importer chain in order.

    The earth elevation importer's default ``--output-dir`` is a legacy layer
    path, so output-dir steps always get the real ``maps/<planet_id>/`` dir
    passed explicitly; data-dir steps (solar bodies) register their own
    planet_id and write under ``maps/`` themselves.  ``proxy`` is forwarded to
    the importers' curl downloads (they also honor HTTP(S)_PROXY env).
    """
    _build_layers(world, _IMPORT_DERIVED_LAYERS.get(world, []), worlds_dir)
    py = str(Path(sys.executable))
    for subdir, module, style, extra_args in _IMPORTED_WORLDS[world]:
        script = _project_root() / "scripts" / subdir / f"{module}.py"
        if style == "output-dir":
            out_dir = worlds_dir / world / "maps" / "planet_earth"
            out_dir.mkdir(parents=True, exist_ok=True)
            cmd = [py, str(script), "--output-dir", str(out_dir), *extra_args]
        else:
            cmd = [py, str(script), "--data-dir", str(worlds_dir), *extra_args]
            if proxy:
                cmd += ["--proxy", proxy]
        print(f"Importing '{world}' via {subdir}/{module} ...")
        subprocess.run(cmd, check=True, cwd=str(_project_root()))
    _write_stamp(worlds_dir, world)


def _is_generated_maps_dir(path: Path) -> bool:
    """A generated ``maps`` dir never sits under ``layers/`` (that is the
    import-elevation staging area ``layers/geological/input/maps/``)."""
    return path.name == "maps" and "layers" not in path.parts


def _is_derived_dir(path: Path) -> bool:
    """A ``derived`` dir must live at ``layers/<layer>/derived``."""
    return path.name == "derived" and path.parent.parent.name == "layers"


def _is_display_dir(path: Path) -> bool:
    """The server display product line is retired: the satellite picture is
    composed in the browser from truth.png and mesh biomes. Any ``display/``
    directory left on disk by older builds stays local and never ships."""
    return "display" in path.parts


def _is_scratch(path: Path) -> bool:
    """Dev-scratch / backup artifacts that must not be published (climate_diff
    baselines like ``_baseline``, pickle caches like ``_cache``, ``*.bak`` and
    dated backups like ``plates.json.bak-2026-10-16``)."""
    if path.suffix in {".bak", ".prev"} or path.suffix.startswith(".bak-"):
        return True
    return any(part.startswith("_") for part in path.parts)


def _is_local_cache(path: Path) -> bool:
    """Refinement and voxel caches are fingerprint-keyed local scratch: the
    static site samples truth.png and recomputes in-browser, and the API
    rebuilds tiles on demand, so these never travel with the release."""
    return "refinement" in path.parts


def _derived_files(derived_dir: Path) -> list[Path]:
    """Release only city plans listed by the same catalog as the API and static site."""
    from dreamulator.city.catalog import city_catalog_from_derived_dir

    files = [p for p in derived_dir.rglob("*") if p.is_file()]
    cities = derived_dir / "cities"
    if derived_dir.parent.name != "civilization" or not cities.is_dir():
        return files
    # A custom profile can put a local preview alongside official plans.
    public_plans = {
        cities / f"{entry['settlement_key']}.json"
        for entry in city_catalog_from_derived_dir(derived_dir)["cities"]
    }
    return [p for p in files if not p.is_relative_to(cities) or p in public_plans]


def collect_generated(worlds_dir: Path) -> list[Path]:
    """Collect generated files: ``maps/**`` and ``layers/*/derived/**``, including
    branch subtrees (``branches/<b>/maps/...``, ``branches/<b>/layers/*/derived/...``).

    Only the bundled worlds (``DEFAULT_WORLDS``) are published: local scratch
    worlds in the data directory must not leak into the release tarball or the
    public site.  Gitignored local-only branches (``bridge-*`` diagnostic
    experiments — see ``local_branches``) are excluded for the same reason.
    """
    from local_branches import local_only_branches, under_local_only_branch

    root = _project_root()
    files: list[Path] = []
    for world in sorted(worlds_dir.iterdir()):
        if not world.is_dir() or world.name not in DEFAULT_WORLDS:
            continue
        local_only = local_only_branches(root, world)
        if local_only:
            print(f"  {world.name}: excluding local-only branches: {', '.join(sorted(local_only))}")

        def _keep(p: Path, world: Path = world, local_only: set[str] = local_only) -> bool:
            return (
                not _is_scratch(p)
                and not _is_display_dir(p)
                and not _is_local_cache(p)
                and not under_local_only_branch(p, world, local_only)
            )

        for maps_dir in world.rglob("maps"):
            if maps_dir.is_dir() and _is_generated_maps_dir(maps_dir):
                files.extend(p for p in maps_dir.rglob("*") if p.is_file() and _keep(p))
        for derived_dir in world.rglob("derived"):
            if derived_dir.is_dir() and _is_derived_dir(derived_dir):
                files.extend(p for p in _derived_files(derived_dir) if _keep(p))
    return files


def _check_release_siting(world: Path, branch: str | None) -> None:
    """Reject stale settlement evidence even without city plans or selected windows."""
    from dreamulator.engine.civilization_water import with_water_status
    from dreamulator.map.published_terrain import overview_revision

    scope = world / "branches" / branch if branch else world
    path = scope / "layers/civilization/derived/settlements.json"
    if not path.is_file():
        return
    document = json.loads(path.read_bytes())
    if with_water_status(document, world, branch).get("water_update_available"):
        raise ValueError(f"Stale settlement hydrology; rebuild before packaging: {scope}")
    planet = document.get("planet", {}).get("id")
    if world.name != "demo" or branch is not None or not planet:
        return
    if (
        not isinstance(planet, str)
        or Path(planet).name != planet
        or planet in (".", "..")
        or not overview_revision(scope / "maps" / planet)
    ):
        raise ValueError(f"Missing global hydrology overview for demo: {scope}")


def _add_featured(tar: tarfile.TarFile, worlds_dir: Path, selected: tuple[str, ...]) -> int:
    from featured_windows import DIRECTORY, city_pins, package_assets

    from dreamulator.map.manager import MapManager
    from dreamulator.map.published_terrain import overview_revision

    extra: dict[str, set[str]] = {}
    for item in selected:
        path, _, digest = item.rpartition("/")
        extra.setdefault(path, set()).add(digest)
    count = 0
    for name in DEFAULT_WORLDS:
        world = worlds_dir / name
        if not world.is_dir():
            continue
        for branch in [None, *_published_branches(worlds_dir, name)]:
            scope = world / "branches" / branch if branch else world
            _check_release_siting(world, branch)
            pins = city_pins(scope)
            if pins and _stale_city_siting(scope):
                raise ValueError(f"Settlements do not use the pinned city hydrology: {scope}")
            prefix = scope.relative_to(worlds_dir).as_posix() + "/maps/"
            if (
                not pins
                and not any(path.startswith(prefix) for path in extra)
                and not any(overview_revision(path) for path in (scope / "maps").glob("*"))
            ):
                continue
            manager = MapManager(world, branch)
            for planet in manager.list_planets_with_maps():
                directory = scope / "maps" / planet
                prefix = directory.relative_to(worlds_dir).as_posix()
                added = extra.pop(prefix, set())
                required = pins.pop(planet, {})
                if not (required or added or overview_revision(directory)):
                    continue
                size = 0
                for key, payload in package_assets(manager, directory, required, added):
                    info = tarfile.TarInfo(f"{prefix}/{DIRECTORY}/{key}")
                    info.size = len(payload)
                    tar.addfile(info, io.BytesIO(payload))
                    count += 1
                    size += info.size
                print(f"  {prefix}: {len(required.keys() | added)} windows, {size:,} bytes")
            if pins:
                raise ValueError(f"Missing city map for {scope}: {sorted(pins)}")
    if extra:
        raise ValueError(f"Unknown or non-public window scope: {sorted(extra)}")
    return count


def _package(worlds_dir: Path, tar_path: Path, selected: tuple[str, ...] = ()) -> int:
    from tempfile import TemporaryDirectory

    files = collect_generated(worlds_dir)
    if not files:
        print(f"No generated data found under {worlds_dir}", file=sys.stderr)
        return 0
    with TemporaryDirectory(dir=tar_path.parent) as temp:
        staged = Path(temp) / tar_path.name
        with tarfile.open(staged, "w:gz") as tar:
            count = len(files) + _add_featured(tar, worlds_dir, selected)
            notices = Path(__file__).resolve().parents[2] / "src/dreamulator/notices"
            tar.add(notices / "DATA.txt", arcname="DATA.txt")
            for path in files:
                tar.add(path, arcname=str(path.relative_to(worlds_dir)))
        staged.replace(tar_path)
    print(f"Packaged {count} file(s) into {tar_path}")
    return count


def _upload(tar_path: Path, tag: str) -> None:
    # Create the release if it does not exist yet (a non-zero exit on an
    # existing tag is expected and harmless); then upload with overwrite.
    subprocess.run(
        [
            "gh",
            "release",
            "create",
            tag,
            "--title",
            "World build data",
            "--notes",
            "Generated maps + derived data for the static site. Published by "
            "scripts/release/publish_world_data.py.",
            "--prerelease",
        ],
        check=False,
    )
    subprocess.run(["gh", "release", "upload", tag, str(tar_path), "--clobber"], check=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--worlds",
        nargs="*",
        default=list(DEFAULT_WORLDS),
        help="Worlds to rebuild (default: demo earth)",
    )
    parser.add_argument(
        "--worlds-dir",
        type=Path,
        default=None,
        help="Worlds directory (default: data/worlds)",
    )
    parser.add_argument(
        "--earth-reference",
        type=Path,
        metavar="MAPS_DIR",
        help="Copy reviewed Earth observation maps from a previous release into a clean "
        "--worlds-dir. Still rebuild astronomy and all public branches.",
    )
    parser.add_argument(
        "--include-window",
        action="append",
        default=[],
        metavar="SCOPE/maps/PLANET/SHA256",
        help="Also include this registered strict window. Repeat for additional scenery.",
    )
    parser.add_argument("--tag", default=DEFAULT_TAG, help="Release tag")
    parser.add_argument(
        "--skip-build",
        action="store_true",
        help="Publish only, skip the build step (requires --allow-stale: on-disk "
        "products may predate the current code)",
    )
    parser.add_argument(
        "--allow-stale",
        action="store_true",
        help="Accept products whose build stamp predates the current code "
        "(emergency tail-completion only; schemas may mismatch the frontend)",
    )
    parser.add_argument("--dry-run", action="store_true", help="Build + package, but do not upload")
    parser.add_argument(
        "--proxy",
        default=None,
        help="HTTP proxy forwarded to the importer scripts' curl downloads "
        "(e.g. http://127.0.0.1:PORT).  Omit to rely on curl's HTTP(S)_PROXY "
        "env handling; never hardcode a local proxy address in the repo.",
    )
    args = parser.parse_args()

    root = _project_root()
    worlds_dir = (args.worlds_dir or (root / "data" / "worlds")).resolve()

    if args.earth_reference and (args.skip_build or args.allow_stale or "earth" not in args.worlds):
        parser.error("--earth-reference requires an Earth build with all source checks enabled")

    if args.skip_build and not args.allow_stale:
        parser.error(
            "--skip-build reuses on-disk products that may predate the current code; "
            "run a full publish (default) or pass --allow-stale to accept the risk"
        )

    if args.earth_reference:
        from earth_reference import install_reference

        reference = install_reference(worlds_dir / "earth", args.earth_reference)
        print(f"Verified Earth observation maps from release SHA-256 {reference}")

    if not args.skip_build:
        for world in args.worlds:
            if world == "earth" and args.earth_reference:
                _build_layers(world, _IMPORT_DERIVED_LAYERS[world], worlds_dir)
                _write_stamp(worlds_dir, world, earth_reference=reference)
            elif world in _IMPORTED_WORLDS:
                _import_world(world, worlds_dir, proxy=args.proxy)
            else:
                _build_world(world, worlds_dir)
            for branch in _published_branches(worlds_dir, world):
                _build_world(world, worlds_dir, branch=branch)

    if not worlds_dir.is_dir():
        print(f"Worlds directory not found: {worlds_dir}", file=sys.stderr)
        sys.exit(1)

    if not args.allow_stale:
        _check_stamps(worlds_dir)

    out_dir = root / "exports" / "release"
    out_dir.mkdir(parents=True, exist_ok=True)
    tar_path = out_dir / TARBALL_NAME
    if _package(worlds_dir, tar_path, tuple(args.include_window)) == 0:
        sys.exit(1)
    if args.dry_run:
        print("Dry run: not uploading.")
        return
    _upload(tar_path, args.tag)
    print(f"Uploaded to release '{args.tag}' ({tar_path})")


if __name__ == "__main__":
    main()
