"""Record trusted release fixtures once, then replay them in clean local and browser stores."""

from __future__ import annotations

import argparse
import hashlib
import json
import tarfile
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

from dreamulator.branch_manager import BranchManager
from dreamulator.build_origin import (
    REVISIONS,
    WRITERS,
    ProtectedWriteError,
    build_compatibility,
    check_build_compatibility,
    check_write,
    saved_origins,
)
from dreamulator.city.catalog import city_catalog_from_derived_dir
from dreamulator.io.loader import load_world
from dreamulator.map.published_terrain import pyramid_root, verified_window
from dreamulator.map.terrain_pyramid import TerrainPyramid
from dreamulator.resolver import LayerResolver
from dreamulator.world_snapshot import MANIFEST, restore_snapshot

Report = dict[str, Any]


def digest(path: Path) -> str:
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def policy(world: Path, branch: str | None) -> Report:
    resolver = LayerResolver(world, branch)
    status = build_compatibility(resolver)
    try:
        check_build_compatibility(resolver)
        rebuild = True
    except ValueError:
        rebuild = False
    blocked = []
    for operation in WRITERS:
        try:
            check_write(world, branch, operation)
        except ProtectedWriteError:
            blocked.append(operation)
    if blocked != status.get("protected_operations", []) or rebuild == bool(
        status["protected_layers"]
    ):
        raise ValueError(f"Write guards disagree with reported policy for {world.name}/{branch}")
    return {**status, "rebuild": rebuild, "receipts": sorted(saved_origins(resolver))}


def inspect_regions(world: Path) -> Report:
    roots = {}
    for planet in sorted((world / "maps").glob("*/map.yaml")):
        directory = planet.parent
        if not (pyramid_root(directory) / "current").exists():
            continue
        store = TerrainPyramid(directory)
        windows = {}
        for path in sorted((store.directory / "windows").glob("*.json")):
            _, window = verified_window(store, directory.name, path.stem)
            windows[path.stem] = window.get("pair")
        roots[directory.name] = {"revision": store.revision, "windows": windows}
        del store
    return roots


def inspect_cities(world: Path, roots: Report) -> list[str]:
    catalog = city_catalog_from_derived_dir(world / "layers/civilization/derived")
    linked = []
    for city in catalog["cities"]:
        tile = city["tile"]
        if not tile.get("window"):
            continue
        root = roots.get(city["planet"], {})
        if (
            tile.get("parent") != root.get("revision")
            or not tile.get("pair")
            or root.get("windows", {}).get(tile["window"]) != tile["pair"]
        ):
            raise ValueError(f"City lost its terrain or water window: {city['settlement_key']}")
        linked.append(city["settlement_key"])
    return linked


def local_report(path: Path, scratch: Path | None) -> Report:
    with TemporaryDirectory(prefix="save-", dir=scratch) as temp:
        world = restore_snapshot(path, Path(temp))
        meta = load_world(world)
        branches = BranchManager(world).list_branches()
        roots = inspect_regions(world)
        report = {
            "world": world.name,
            "seed": meta.seed.seed,
            "policy": policy(world, None),
            "branches": {b.name: policy(world, b.name) for b in branches},
            "roots": roots,
            "linked_cities": inspect_cities(world, roots),
        }
        # Also detect accidental writes by readers, after the restore checksum check.
        with tarfile.open(path, "r|gz") as archive:
            for entry in archive:
                if entry.name == MANIFEST:
                    manifest = json.load(archive.extractfile(entry))
                    break
            else:
                raise ValueError("Snapshot manifest missing")
        files = {
            p.relative_to(world).as_posix(): digest(p) for p in world.rglob("*") if p.is_file()
        }
        if files != manifest["sha256"]:
            raise ValueError("Files changed while opening restored world")
        inputs = {k: h for k, h in files.items() if "/input/" in k or k == "world.yaml"}
        return {
            **report,
            "exporter": manifest.get("dreamulatorVersion"),
            "files": len(files),
            "inputs": inputs,
        }


def browser_report(path: Path, port: int) -> Report:
    from playwright.sync_api import sync_playwright

    url = f"http://127.0.0.1:{port}/#/worlds"
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="chrome")
        try:
            page = browser.new_page()
            page.route_web_socket("**/*", lambda ws: None)
            page.goto(url)
            page.evaluate(
                "() => document.body.appendChild(document.createElement('input')).type='file'"
            )
            page.locator("input[type=file]").last.set_input_files(path.resolve())
            world = page.evaluate("""async () => {
                const db = await import('/src/projects/projectStore.ts')
                const {readWorldBackup} = await import('/src/projects/worldDataArchive.ts')
                const input = [...document.querySelectorAll('input[type=file]')].at(-1)
                const project = await readWorldBackup(input.files[0])
                await db.addProject(project)
                return project.id
            }""")
            page.reload()
            report = page.evaluate(
                Path(__file__).with_name("read_browser_save.js").read_text(encoding="utf-8"), world
            )
        finally:
            browser.close()
    with tarfile.open(path) as archive:
        header = json.load(archive.extractfile("world-data.json"))
        original = json.load(archive.extractfile("checksums.json"))["entries"]

    def payload(entries: list[Report]) -> dict[str, str]:
        return {e["path"]: e["sha256"] for e in entries if e["path"] != "world-data.json"}

    hashes = payload(original)
    actual = payload(report.pop("entries"))
    restored = report.pop("header")
    for key in (
        "id",
        "name",
        "published",
        "creation",
        "build_state",
        "layers",
        "climate_trials",
        "temperature_drafts",
    ):
        if header.get(key) != restored.get(key):
            raise ValueError(f"Browser restore changed metadata: {key}")
    if hashes != actual or header["id"] != report["world"]:
        changed = sorted(set(hashes.items()) ^ set(actual.items()))
        raise ValueError(f"Browser restore changed payloads: {changed[:4]}")
    return {
        **report,
        "exporter": header.get("dreamulatorVersion"),
        "files": len(original),
        "input": hashes.get("creation.tar.gz"),
        "layers": header["layers"],
    }


def require_release(samples: Report) -> None:
    def complete(item: Report) -> bool:
        return (
            item["policy"]["receipts"] == sorted(REVISIONS)
            and bool(item["policy"]["versions"])
            and bool(item["exporter"])
        )

    gaps = []
    if not any(
        item.get("linked_cities") and item["branches"] and complete(item)
        for item in samples.values()
    ):
        gaps.append("a five-layer snapshot with branches and linked cities")
    if not any(
        item.get("notes") and item["trials"] and item["results"] and complete(item)
        for item in samples.values()
    ):
        gaps.append("a browser build with notes, climate trials and refined results")
    if gaps:
        raise ValueError("Missing " + " and ".join(gaps))


def run(folder: Path, *, record: bool, port: int, scratch: Path | None, release: bool) -> None:
    baseline = folder / "baseline.json"
    if record and baseline.exists():
        raise FileExistsError(baseline)
    expected = {} if record else json.loads(baseline.read_text(encoding="utf-8"))
    paths = sorted([*folder.glob("*.tar.gz"), *folder.glob("*.tar")])
    if not paths or (not record and {p.name for p in paths} != set(expected)):
        raise ValueError("Missing or unexpected sample archives")
    samples = {}
    for path in paths:
        print(f"Checking {path.name}", flush=True)
        before = digest(path)
        if not record and expected[path.name]["sha256"] != before:
            raise ValueError(f"Archive changed: {path.name}")
        report = local_report(path, scratch) if path.suffix == ".gz" else browser_report(path, port)
        if digest(path) != before:
            raise ValueError(f"Source changed during verification: {path.name}")
        samples[path.name] = {"sha256": before, **report}
        if not record and samples[path.name] != expected[path.name]:
            old = expected[path.name]
            changed = sorted(
                k
                for k in set(old) | set(samples[path.name])
                if samples[path.name].get(k) != old.get(k)
            )
            raise ValueError(f"{path.name}: changed {changed}. Current policy: {report['policy']}")
    if release:
        require_release(samples)
    if record:
        with baseline.open("x", encoding="utf-8") as file:
            json.dump(samples, file, indent=2, ensure_ascii=False, sort_keys=True)
    print(f"{len(samples)} samples passed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["record", "verify"])
    parser.add_argument("folder", type=Path)
    parser.add_argument("--port", type=int, default=5174, help="Local static Vite dev server")
    parser.add_argument("--scratch", type=Path, help="Temporary local restore parent")
    parser.add_argument("--release", action="store_true", help="Require complete release fixtures")
    args = parser.parse_args()
    run(
        args.folder,
        record=args.action == "record",
        port=args.port,
        scratch=args.scratch,
        release=args.release,
    )
