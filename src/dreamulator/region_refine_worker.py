"""Internal subprocess entry for one local web refinement."""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any


def limit_memory(limit: int) -> None:
    # Windows has no resource limits; the POSIX job runner caps RSS itself.
    if sys.platform != "win32":
        import resource

        resource.setrlimit(resource.RLIMIT_DATA, (limit, limit))


def _refine_repository(work: dict[str, Any], root: Path) -> None:
    """Write refined tiles straight into the unified global refinement repository."""
    from dreamulator.map.refinement_grid import (
        build_global_conditioning,
        conditioning_dir_for,
        conditioning_fingerprint,
        fingerprint_matches,
        load_global_conditioning,
        store_dir_for,
    )
    from dreamulator.map.refinement_store import RefinementStore
    from dreamulator.map.refinement_tiers import get_tier, make_td_tile_provider

    planet = Path(work["repo_planet"])
    tier = get_tier(work["tier"])

    def progress(
        stage: str, done: int, total: int, unit: str, sub: dict[str, Any] | None = None
    ) -> None:
        (root / "progress.json").write_text(
            json.dumps({"stage": stage, "done": done, "total": total, "unit": unit, "sub": sub}),
            encoding="utf-8",
        )

    cond_dir = conditioning_dir_for(planet, tier.tier_id)
    fingerprint = conditioning_fingerprint(planet, coarse_km=tier.coarse_km)
    if (cond_dir / "conditioning.json").is_file():
        grid, _, manifest = load_global_conditioning(cond_dir)
        if not fingerprint_matches(manifest, fingerprint):
            # Inputs changed since preparation: rebuild rather than refine on stale fields.
            grid, _, manifest = build_global_conditioning(
                planet, output_dir=cond_dir, coarse_km=tier.coarse_km
            )
    else:
        grid, _, manifest = build_global_conditioning(
            planet, output_dir=cond_dir, coarse_km=tier.coarse_km
        )
    repo_dir = store_dir_for(planet, tier.tier_id, tier.coarse_km)
    store = (
        RefinementStore.open(repo_dir)
        if (repo_dir / "store.json").is_file()
        else RefinementStore(
            repo_dir,
            grid,
            planet_id=planet.name,
            conditioning_sha256=str(manifest.get("truth_sha256", "")),
            pixels_per_cell=tier.pixels_per_cell,
        )
    )
    store.ensure_conditioning_blocks(
        planet,
        work["lat"],
        work["lon"],
        work["span_km"],
        tier_id=tier.tier_id,
        output_m=tier.output_m,
        cond_dir=cond_dir,
        span_km_y=work.get("span_km_y"),
        on_block=lambda done, total: progress("preparing", done, total, "blocks"),
    )
    cache_root = repo_dir / "td-cache" / tier.tier_id / "default"
    base_provider = make_td_tile_provider(
        planet,
        cond_dir,
        cache_root,
        tier_id=tier.tier_id,
        seed=work["seed"],
        mode="blend" if work["mode"] == "blend" else "redraw",
        on_sub=lambda sub: progress("terrain", done, total, "tiles", sub),
    )
    # The store only calls the provider for tiles it does not have yet, so the
    # missing-tile count is exactly the work this run will do.
    needed = store.window_tiles(
        work["lat"], work["lon"], work["span_km"], span_km_y=work.get("span_km_y")
    )
    total = sum(
        1
        for chart, pairs in needed.items()
        for row, col in pairs
        if not store.has_tile(tier.tier_id, "default", chart, row, col)
    )
    done = 0

    def provider(*args: Any, **kwargs: Any) -> Any:
        nonlocal done
        result = base_provider(*args, **kwargs)
        done += 1
        progress("terrain", done, total, "tiles")
        return result

    (root / "stage").write_text("terrain", encoding="utf-8")
    progress("terrain", 0, total, "tiles")
    res = store.query_window(
        work["lat"],
        work["lon"],
        work["span_km"],
        tier_id=tier.tier_id,
        profile_id="default",
        provider=provider,
        span_km_y=work.get("span_km_y"),
    )
    (root / "result.json").write_text(
        json.dumps(
            {"tier": tier.tier_id, "tiles_computed": res.tiles_computed, "tiles_hit": res.tiles_hit}
        ),
        encoding="utf-8",
    )


def main(request: Path) -> None:
    work = json.loads(request.read_text(encoding="utf-8"))
    root = request.parent
    output = root / "pack"
    limit_memory(work["limit"])
    if work.get("repo_planet"):
        _refine_repository(work, root)
        return
    if work["pack"] is not None:
        shutil.copytree(Path(work["pack"]) / "input", output / "input")
    else:
        subprocess.run(
            [
                sys.executable,
                "-m",
                "dreamulator.cli",
                "region",
                "pack",
                *work["export_args"],
                "--output",
                str(output),
            ],
            check=True,
        )

    from dreamulator.media.terrain_blend import RefinementMode
    from dreamulator.media.terrain_refine import refine_region_pack

    def stage(name: str) -> None:
        (root / "stage").write_text(name, encoding="utf-8")

    refine_region_pack(
        output,
        Path(work["td"]) if work["td"] is not None else None,
        mode=RefinementMode(work["mode"]),
        native_resolution_km=work["native_resolution_km"],
        preserve_wavelength_km=work["preserve_wavelength_km"],
        river_threshold=work["river_threshold"],
        seed=work["seed"],
        residual_gain=work["residual_gain"],
        on_stage=stage,
    )
    shutil.rmtree(output / "refine-tmp", ignore_errors=True)
    if not (output / "refined-out" / "height.meters.npy").is_file():
        raise RuntimeError("Refinement did not produce a numeric elevation raster")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
