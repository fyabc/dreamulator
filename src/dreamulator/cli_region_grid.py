"""CLI commands for the unified fixed-grid region refinement repository."""

from __future__ import annotations

from contextlib import contextmanager
from pathlib import Path  # noqa: TC003 — Typer resolves Path annotations at runtime
from typing import TYPE_CHECKING, Annotated

import typer
from rich.console import Console
from rich.table import Table

from dreamulator.map.models import (
    DEFAULT_CUBE_WATER,
    DEFAULT_TERRAIN_720M,
    FineTerrain,
    Terrain720m,
    WaterMode,
)

if TYPE_CHECKING:
    from collections.abc import Iterator

    import numpy as np

    from dreamulator.map.refinement_store import RefinementStore
    from dreamulator.map.refinement_tiers import TierSpec

console = Console()


def _resolve_planet_dir(
    world: str,
    *,
    planet: str | None,
    branch: str | None,
    data_dir: Path | None,
    writing: bool = False,
) -> Path:
    from dreamulator.world_manager import WorldManager

    manager = WorldManager(data_dir)
    world_dir = manager.world_dir(world)
    if writing:
        from dreamulator.build_origin import ProtectedWriteError, check_write

        try:
            check_write(world_dir, branch, "region")
        except ProtectedWriteError as exc:
            raise typer.BadParameter(str(exc)) from exc
    maps_dir = world_dir / "branches" / branch / "maps" if branch else world_dir / "maps"
    if not maps_dir.is_dir():
        raise typer.BadParameter(f"Maps directory not found: {maps_dir}")
    if planet is not None:
        target = maps_dir / planet
        if not target.is_dir():
            raise typer.BadParameter(f"Planet directory not found: {target}")
        return target
    candidates = sorted(p for p in maps_dir.iterdir() if p.is_dir())
    if not candidates:
        raise typer.BadParameter(f"No planet maps found under {maps_dir}")
    return candidates[0]


def region_index(
    world: str,
    planet: Annotated[str | None, typer.Option("--planet")] = None,
    branch: Annotated[str | None, typer.Option("--branch")] = None,
    data_dir: Annotated[Path | None, typer.Option("--data-dir")] = None,
) -> None:
    """Rebuild the optional window catalog from the registered snapshots."""
    from dreamulator.map.published_terrain import pyramid_root
    from dreamulator.map.window_catalog import collect, revision_dir

    for part in (world, planet, branch):
        if part is not None and (not part or part in {".", ".."} or Path(part).name != part):
            raise typer.BadParameter("Invalid scope")
    body = _resolve_planet_dir(world, planet=planet, branch=branch, data_dir=data_dir)
    root = pyramid_root(body)
    try:
        revision = (root / "current").read_text(encoding="utf-8").strip()
        directory = revision_dir(root, revision)
        if not directory.resolve().is_relative_to(body.resolve()):
            raise ValueError("Invalid root directory")
        index = collect(directory, revision, body.name, persist=True, rebuild=True)
    except (OSError, ValueError, KeyError, TypeError) as exc:
        raise typer.BadParameter(str(exc)) from exc
    console.print(f"Indexed {len(index['windows'])} windows for {body.name}.")


def region_prepare(
    world: Annotated[str, typer.Argument(help="World name.")],
    planet: Annotated[str | None, typer.Option("--planet", help="Planet ID.")] = None,
    branch: Annotated[str | None, typer.Option("--branch", help="Branch name.")] = None,
    data_dir: Annotated[
        Path | None, typer.Option("--data-dir", help="Override worlds directory.")
    ] = None,
    coarse_km: Annotated[
        float, typer.Option("--coarse-km", help="Coarse conditioning spacing in km.")
    ] = 23.0,
    output: Annotated[
        Path | None, typer.Option("-o", "--output", help="Override conditioning output directory.")
    ] = None,
) -> None:
    """Build the versioned five-chart global conditioning field from truth and climate."""
    from dreamulator.map.refinement_grid import build_global_conditioning, conditioning_dir_for
    from dreamulator.map.refinement_tiers import REFINEMENT_TIERS

    planet_dir = _resolve_planet_dir(
        world, planet=planet, branch=branch, data_dir=data_dir, writing=True
    )
    tier_id = next(
        (
            spec.tier_id
            for spec in REFINEMENT_TIERS.values()
            if spec.model_id is not None and spec.coarse_km == coarse_km
        ),
        f"{coarse_km:g}km",
    )
    out_dir = output or conditioning_dir_for(planet_dir, tier_id)
    try:
        grid, _, manifest = build_global_conditioning(
            planet_dir, output_dir=out_dir, coarse_km=coarse_km
        )
    except FileNotFoundError as exc:
        console.print(f"[red]Error:[/red] {exc}")
        raise typer.Exit(code=2) from exc

    table = Table(title=f"Global Conditioning ({planet_dir.name})")
    table.add_column("Chart")
    table.add_column("Kind")
    table.add_column("Size (cells)")
    table.add_column("Max Anisotropy")
    table.add_column("Periodic X")
    for spec in grid.charts:
        table.add_row(
            spec.chart_id,
            spec.kind,
            f"{spec.height} x {spec.width}",
            f"{spec.max_anisotropy:.3f}x",
            "yes" if spec.periodic_x else "no",
        )
    console.print(table)
    console.print(f"Saved to [bold]{out_dir}[/bold] (truth={manifest['truth_sha256'][:12]})")


def region_status(
    world: Annotated[str, typer.Argument(help="World name.")],
    planet: Annotated[str | None, typer.Option("--planet", help="Planet ID.")] = None,
    branch: Annotated[str | None, typer.Option("--branch", help="Branch name.")] = None,
    data_dir: Annotated[
        Path | None, typer.Option("--data-dir", help="Override worlds directory.")
    ] = None,
    tier: Annotated[str, typer.Option("--tier", help="Refinement tier (e.g. 90m, 30m).")] = "90m",
    profile: Annotated[str, typer.Option("--profile", help="Refinement profile name.")] = "default",
    store_dir: Annotated[
        Path | None, typer.Option("--store-dir", help="Override refinement store directory.")
    ] = None,
) -> None:
    """Show tile coverage and conditioning status for a planet's refinement repository."""
    from dreamulator.map.refinement_grid import resolve_conditioning_dir, store_dir_for
    from dreamulator.map.refinement_store import RefinementStore
    from dreamulator.map.refinement_tiers import get_tier

    planet_dir = _resolve_planet_dir(world, planet=planet, branch=branch, data_dir=data_dir)
    repo_dir = store_dir or store_dir_for(planet_dir, tier, get_tier(tier).coarse_km)
    cond_manifest = resolve_conditioning_dir(planet_dir, tier) / "conditioning.json"
    cond_state = "[green]ready[/green]" if cond_manifest.is_file() else "[yellow]missing[/yellow]"
    console.print(f"Conditioning: {cond_state}")
    if not (repo_dir / "store.json").is_file():
        console.print(f"Store: [yellow]not initialized[/yellow] ({repo_dir})")
        return

    store = RefinementStore.open(repo_dir)
    coverage = store.coverage_summary(tier, profile)
    table = Table(title=f"Refinement Coverage ({planet_dir.name}, tier={tier}, profile={profile})")
    table.add_column("Chart")
    table.add_column("Persisted Tiles")
    total = 0
    for spec in store.grid.charts:
        count = len(coverage.get(spec.chart_id, ()))
        total += count
        table.add_row(spec.chart_id, str(count))
    console.print(table)
    console.print(f"Total persisted tiles: [bold]{total}[/bold]")


def region_refine(
    world: Annotated[str, typer.Argument(help="World name.")],
    lat: Annotated[float, typer.Option("--lat", help="Window center latitude (deg).")],
    lon: Annotated[float, typer.Option("--lon", help="Window center longitude (deg).")],
    span_km: Annotated[float, typer.Option("--span-km", help="Window width/height in km.")] = 120.0,
    span_km_y: Annotated[
        float | None,
        typer.Option("--span-km-y", help="Window north-south extent in km (rectangular)."),
    ] = None,
    tier: Annotated[str, typer.Option("--tier", help="Fixed tier: truth, 90m, or 30m.")] = "90m",
    profile: Annotated[str, typer.Option("--profile", help="Refinement profile name.")] = "default",
    seed: Annotated[int, typer.Option("--seed", help="Random seed for TD synthesis.")] = 42,
    mode: Annotated[
        str, typer.Option("--mode", help="Synthesis mode: blend (preserve base) or redraw.")
    ] = "blend",
    planet: Annotated[str | None, typer.Option("--planet", help="Planet ID.")] = None,
    branch: Annotated[str | None, typer.Option("--branch", help="Branch name.")] = None,
    data_dir: Annotated[
        Path | None, typer.Option("--data-dir", help="Override worlds directory.")
    ] = None,
    td_repo: Annotated[
        Path | None, typer.Option("--td", help="Path to terrain-diffusion checkout.")
    ] = None,
    no_blend: Annotated[
        bool,
        typer.Option(
            "--no-blend", help="Use a single chart via overlap buffer without boundary blending."
        ),
    ] = False,
) -> None:
    """Refine a window on the fixed global grid and persist its tiles in the repository."""
    from dreamulator.map.refinement_grid import (
        build_global_conditioning,
        conditioning_fingerprint,
        fingerprint_matches,
        load_global_conditioning,
        resolve_conditioning_dir,
        store_dir_for,
    )
    from dreamulator.map.refinement_store import RefinementStore
    from dreamulator.map.refinement_tiers import get_tier, make_td_tile_provider

    if mode not in ("blend", "redraw"):
        raise typer.BadParameter("mode must be 'blend' or 'redraw'")
    tier_spec = get_tier(tier)
    planet_dir = _resolve_planet_dir(
        world, planet=planet, branch=branch, data_dir=data_dir, writing=True
    )
    cond_dir = resolve_conditioning_dir(planet_dir, tier_spec.tier_id)
    fingerprint = conditioning_fingerprint(planet_dir, coarse_km=tier_spec.coarse_km)
    if not (cond_dir / "conditioning.json").is_file():
        grid, _, manifest = build_global_conditioning(
            planet_dir, output_dir=cond_dir, coarse_km=tier_spec.coarse_km
        )
    else:
        grid, _, manifest = load_global_conditioning(cond_dir)
        if not fingerprint_matches(manifest, fingerprint):
            grid, _, manifest = build_global_conditioning(
                planet_dir, output_dir=cond_dir, coarse_km=tier_spec.coarse_km
            )

    repo_dir = store_dir_for(planet_dir, tier_spec.tier_id, tier_spec.coarse_km)
    store = (
        RefinementStore.open(repo_dir, current_fingerprint=fingerprint)
        if (repo_dir / "store.json").is_file()
        else RefinementStore(
            repo_dir,
            grid,
            planet_id=planet_dir.name,
            conditioning_sha256=str(manifest.get("truth_sha256", "")),
            pixels_per_cell=tier_spec.pixels_per_cell,
            current_fingerprint=fingerprint,
        )
    )
    store.ensure_conditioning_blocks(
        planet_dir,
        lat,
        lon,
        span_km,
        tier_id=tier_spec.tier_id,
        output_m=tier_spec.output_m,
        cond_dir=cond_dir,
        span_km_y=span_km_y,
    )
    cache_root = repo_dir / "td-cache" / tier_spec.tier_id / profile
    provider = make_td_tile_provider(
        planet_dir,
        cond_dir,
        cache_root,
        tier_id=tier_spec.tier_id,
        seed=seed,
        mode="blend" if mode == "blend" else "redraw",
        td_repo=td_repo,
        conditioning_fingerprint=fingerprint,
    )
    res = store.query_window(
        lat,
        lon,
        span_km,
        tier_id=tier_spec.tier_id,
        profile_id=profile,
        provider=provider,
        blend_boundaries=not no_blend,
        span_km_y=span_km_y,
    )
    console.print(
        f"Refined ({lat:.2f}, {lon:.2f}) span={span_km:.0f} km "
        f"[tier={tier_spec.tier_id}, charts={','.join(res.charts_used)}]: "
        f"tiles hit={res.tiles_hit}, computed={res.tiles_computed}"
    )


@contextmanager
def _export_store(
    planet_dir: Path, tier_spec: TierSpec, branch: str | None
) -> Iterator[tuple[RefinementStore, Path, bool, str]]:
    """Keep export cache misses out of protected project directories."""
    from tempfile import TemporaryDirectory

    from dreamulator.build_origin import build_compatibility
    from dreamulator.map.refinement_grid import (
        build_global_conditioning,
        conditioning_fingerprint,
        fingerprint_matches,
        load_global_conditioning,
        resolve_conditioning_dir,
        store_dir_for,
    )
    from dreamulator.map.refinement_store import RefinementStore
    from dreamulator.resolver import LayerResolver

    scope = planet_dir.parent.parent
    world = scope.parent.parent if branch else scope
    status = build_compatibility(LayerResolver(world, branch))
    protected = "region" in status.get("protected_operations", [])
    with TemporaryDirectory(prefix="dreamulator-region-export-") as temporary:
        scratch = Path(temporary)
        cond_dir = resolve_conditioning_dir(planet_dir, tier_spec.tier_id)
        fingerprint = conditioning_fingerprint(planet_dir, coarse_km=tier_spec.coarse_km)
        if not (cond_dir / "conditioning.json").is_file():
            cond_dir = scratch / "conditions" if protected else cond_dir
            grid, _, manifest = build_global_conditioning(
                planet_dir, output_dir=cond_dir, coarse_km=tier_spec.coarse_km
            )
        else:
            grid, _, manifest = load_global_conditioning(cond_dir)
            if not fingerprint_matches(manifest, fingerprint):
                cond_dir = scratch / "conditions" if protected else cond_dir
                grid, _, manifest = build_global_conditioning(
                    planet_dir, output_dir=cond_dir, coarse_km=tier_spec.coarse_km
                )

        repo_dir = store_dir_for(planet_dir, tier_spec.tier_id, tier_spec.coarse_km)
        store = (
            RefinementStore.open(repo_dir, current_fingerprint=fingerprint)
            if (repo_dir / "store.json").is_file()
            else RefinementStore(
                scratch / "tiles" if protected else repo_dir,
                grid,
                planet_id=planet_dir.name,
                conditioning_sha256=str(manifest.get("truth_sha256", "")),
                pixels_per_cell=tier_spec.pixels_per_cell,
                current_fingerprint=fingerprint,
            )
        )
        yield store, cond_dir, not protected, str(manifest.get("truth_sha256", ""))


def region_export(
    world: Annotated[str, typer.Argument(help="World name.")],
    lat: Annotated[float, typer.Option("--lat", help="Window center latitude (deg).")],
    lon: Annotated[float, typer.Option("--lon", help="Window center longitude (deg).")],
    output: Annotated[
        Path, typer.Option("-o", "--output", help="Output directory for window files.")
    ],
    span_km: Annotated[float, typer.Option("--span-km", help="Window width/height in km.")] = 120.0,
    tier: Annotated[str, typer.Option("--tier", help="Fixed tier: truth, 90m, or 30m.")] = "truth",
    profile: Annotated[str, typer.Option("--profile", help="Refinement profile name.")] = "default",
    planet: Annotated[str | None, typer.Option("--planet", help="Planet ID.")] = None,
    branch: Annotated[str | None, typer.Option("--branch", help="Branch name.")] = None,
    data_dir: Annotated[
        Path | None, typer.Option("--data-dir", help="Override worlds directory.")
    ] = None,
    output_px: Annotated[
        int | None, typer.Option("--size", help="Override output pixel side length.")
    ] = None,
    span_km_y: Annotated[
        float | None,
        typer.Option("--span-km-y", help="Window north-south extent in km (rectangular)."),
    ] = None,
    output_px_y: Annotated[
        int | None, typer.Option("--size-y", help="Override output pixel height (rectangular).")
    ] = None,
    no_blend: Annotated[
        bool,
        typer.Option(
            "--no-blend", help="Use a single chart via overlap buffer without boundary blending."
        ),
    ] = False,
) -> None:
    """Export a terrain preview. Use hydrology-export for joint terrain and water."""
    import json

    import numpy as np

    from dreamulator.map.refinement_tiers import get_tier, make_truth_tile_provider

    tier_spec = get_tier(tier)
    planet_dir = _resolve_planet_dir(world, planet=planet, branch=branch, data_dir=data_dir)
    with _export_store(planet_dir, tier_spec, branch) as (store, _, persist, _):
        provider = make_truth_tile_provider(planet_dir, pixels_per_cell=tier_spec.pixels_per_cell)
        res = store.query_window(
            lat,
            lon,
            span_km,
            tier_id=tier_spec.tier_id,
            profile_id=profile,
            provider=provider,
            output_px=output_px,
            output_px_y=output_px_y,
            span_km_y=span_km_y,
            blend_boundaries=not no_blend,
            persist_new_tiles=persist,
        )
    output.mkdir(parents=True, exist_ok=True)
    np.save(output / "elevation.npy", res.elevation_m)
    meta = {
        "state": "preview",
        "hydrology": "not_requested",
        "world": world,
        "planet_id": planet_dir.name,
        "tier": tier_spec.tier_id,
        "profile": profile,
        "lat_deg": lat,
        "lon_deg": lon,
        "span_km": span_km,
        "span_km_y": span_km_y if span_km_y is not None else span_km,
        "shape": list(res.elevation_m.shape),
        "charts_used": list(res.charts_used),
        "tiles_hit": res.tiles_hit,
        "tiles_computed": res.tiles_computed,
        "elevation_min_m": float(res.elevation_m.min()),
        "elevation_max_m": float(res.elevation_m.max()),
    }
    (output / "window.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
    h_px, w_px = res.elevation_m.shape
    console.print(f"Exported {h_px}x{w_px} window to [bold]{output}[/bold]")


def region_minecraft(
    world: Annotated[str, typer.Argument(help="World name.")],
    lat: Annotated[float, typer.Option("--lat", help="Window center latitude (deg).")],
    lon: Annotated[float, typer.Option("--lon", help="Window center longitude (deg).")],
    output: Annotated[
        Path, typer.Option("-o", "--output", help="Output Minecraft Java save directory.")
    ],
    span_km: Annotated[
        float | None,
        typer.Option(
            "--span-km",
            help=(
                "Window width/height in km (default: matches tier pixel size, "
                "or size/1000 km with --real-scale)."
            ),
        ),
    ] = None,
    tier: Annotated[str, typer.Option("--tier", help="Fixed tier: truth, 90m, or 30m.")] = "truth",
    pair: Annotated[
        str | None, typer.Option("--pair", help="Verified terrain and water pair.")
    ] = None,
    allow_fallback: Annotated[bool, typer.Option("--allow-fallback")] = False,
    profile: Annotated[str, typer.Option("--profile", help="Refinement profile name.")] = "default",
    size: Annotated[
        int, typer.Option("--size", help="World side length in blocks (multiple of 16).")
    ] = 512,
    span_km_y: Annotated[
        float | None,
        typer.Option("--span-km-y", help="Window north-south extent in km (rectangular)."),
    ] = None,
    size_y: Annotated[
        int | None,
        typer.Option("--size-y", help="World north-south length in blocks (multiple of 16)."),
    ] = None,
    vert_scale: Annotated[
        float | None,
        typer.Option(
            "--vert-scale", help="Meters per vertical block (default: auto-fit Y=62..285)."
        ),
    ] = None,
    max_exaggeration: Annotated[
        float,
        typer.Option(
            "--max-exaggeration",
            help="Cap on vertical exaggeration (horizontal/vertical) for auto-fit.",
        ),
    ] = 2.0,
    real_scale: Annotated[
        bool,
        typer.Option(
            "--real-scale",
            help="Use 1:1 vertical scale (1 block = 1 m); auto-enables tall datapack if needed.",
        ),
    ] = False,
    tall: Annotated[
        bool,
        typer.Option(
            "--tall",
            help="Expand world height to Y=-64..1967 (2032 blocks) via a bundled vanilla datapack.",
        ),
    ] = False,
    trees: Annotated[
        bool,
        typer.Option("--trees/--no-trees", help="Generate procedural oak/spruce trees and grass."),
    ] = True,
    mc_version: Annotated[
        str,
        typer.Option("--mc-version", help="Target MC Java version layout: 1.20.4 (safe) or 26.3."),
    ] = "1.20.4",
    preview: Annotated[
        bool,
        typer.Option("--preview/--no-preview", help="Write top-down shaded preview.png in save."),
    ] = True,
    seed: Annotated[int, typer.Option("--seed", help="RNG seed for vegetation placement.")] = 42,
    planet: Annotated[str | None, typer.Option("--planet", help="Planet ID.")] = None,
    branch: Annotated[str | None, typer.Option("--branch", help="Branch name.")] = None,
    data_dir: Annotated[
        Path | None, typer.Option("--data-dir", help="Override worlds directory.")
    ] = None,
) -> None:
    """Export a region window from the refinement repository as a playable MC Java world."""
    from dreamulator.map.minecraft_export import export_elevation_to_minecraft, minecraft_window
    from dreamulator.map.refinement_tiers import get_tier
    from dreamulator.map.terrain_pyramid import TerrainPyramid

    tier_spec = get_tier(tier)
    planet_dir = _resolve_planet_dir(world, planet=planet, branch=branch, data_dir=data_dir)
    try:
        pyramid = TerrainPyramid(planet_dir)
    except (OSError, ValueError) as exc:
        raise typer.BadParameter(str(exc)) from exc
    eff_size = max(64, (size // 16) * 16)
    eff_size_y = max(64, (size_y // 16) * 16) if size_y is not None else eff_size
    default_m_per_block = {"30m": 30.0, "90m": 90.0, "truth": 1000.0}.get(tier_spec.tier_id, 90.0)
    if span_km is not None:
        eff_span_km = span_km
    elif real_scale:
        eff_span_km = eff_size / 1000.0
    else:
        eff_span_km = eff_size * default_m_per_block / 1000.0
    # Isotropic pitch: the y extent follows the x pixel size unless given explicitly.
    eff_span_km_y = span_km_y if span_km_y is not None else eff_span_km * eff_size_y / eff_size
    try:
        data = pyramid.around(
            lat,
            lon,
            eff_span_km,
            tier=tier,
            span_km_y=eff_span_km_y,
            pair=pair,
            allow_fallback=allow_fallback,
        )
        elevation, hyd = minecraft_window(data, eff_size, eff_size_y)
    except (OSError, ValueError) as exc:
        raise typer.BadParameter(str(exc)) from exc
    typer.echo(
        f"Requested {tier}; joint source {data['tier']} at {hyd.source_spacing_m:.1f} m. "
        "Block spacing is display resampling only."
    )
    # Climate channels from the same repository window drive biomes/snowline, so
    # the save is a projection of the engine climate, not an elevation heuristic.
    from dreamulator.map.refinement_tiers import make_conditioning_tile_provider

    with _export_store(planet_dir, tier_spec, branch) as (store, cond_dir, _, truth_hash):
        channel_rasters: dict[str, np.ndarray] = {}
        for channel in ("temperature_sea_level_c", "precipitation_mm"):
            chan_provider = make_conditioning_tile_provider(
                cond_dir,
                tier_id=tier_spec.tier_id,
                pixels_per_cell=tier_spec.pixels_per_cell,
                tile_cells=store.tile_cells,
                channel=channel,
            )
            chan_res = store.query_window(
                lat,
                lon,
                eff_span_km,
                tier_id=tier_spec.tier_id,
                profile_id=profile,
                provider=chan_provider,
                output_px=eff_size,
                output_px_y=eff_size_y,
                span_km_y=eff_span_km_y,
                cache_tiles=False,
            )
            channel_rasters[channel] = chan_res.elevation_m
    summary = export_elevation_to_minecraft(
        elevation,
        output,
        world_name=f"{world}-{data['tier']} ({lat:.1f}, {lon:.1f})",
        vertical_scale_m_per_block=vert_scale,
        max_exaggeration=max_exaggeration,
        real_scale=real_scale,
        tall_world=tall,
        trees=trees,
        seed=seed,
        mc_version=mc_version,
        write_preview=preview,
        temp_c=channel_rasters["temperature_sea_level_c"],
        precip_mm=channel_rasters["precipitation_mm"],
        world=world,
        branch=branch,
        lat=lat,
        lon=lon,
        span_km=eff_span_km,
        span_km_y=eff_span_km_y,
        tier=data["tier"],
        profile=profile,
        conditioning_sha256=truth_hash,
        hydrology=hyd,
    )
    tall_note = ", tall=2032" if summary.tall_world else ""
    console.print(
        f"Exported Minecraft {summary.mc_version} world "
        f"[bold]{summary.blocks_x}x{summary.blocks_z}[/bold] blocks "
        f"({summary.chunks_x}x{summary.chunks_z} chunks, {summary.regions_written} region(s), "
        f"v_scale={summary.vertical_scale_m_per_block} m/block{tall_note}, "
        f"h_scale={summary.horizontal_m_per_block} m/block, "
        f"rivers={summary.rivers_cells} cells, lakes={summary.lake_cells} cells, "
        f"climate_biomes={summary.climate_driven_biomes}, "
        f"trees={summary.trees_placed}, spawn={summary.spawn_xyz}) "
        f"to [bold]{output}[/bold]"
    )


def region_hydrology_build(
    world: Annotated[str, typer.Argument(help="World name.")],
    cube: Annotated[
        bool, typer.Option("--cube", help="Register six cube faces without switching current.")
    ] = False,
    planet: Annotated[str | None, typer.Option("--planet", help="Planet ID.")] = None,
    branch: Annotated[str | None, typer.Option("--branch", help="Branch name.")] = None,
    data_dir: Annotated[Path | None, typer.Option("--data-dir")] = None,
) -> None:
    """Build a versioned global river network from terrain truth and monthly climate."""
    from dreamulator.map.cube_grid import DEFAULT_FACE_PIXELS
    from dreamulator.map.terrain_pyramid import build_world_hydrology

    directory = _resolve_planet_dir(
        world, planet=planet, branch=branch, data_dir=data_dir, writing=True
    )
    try:
        revision = build_world_hydrology(
            directory, cube_size=DEFAULT_FACE_PIXELS if cube else None, activate=not cube
        )
    except (OSError, ValueError, MemoryError) as exc:
        raise typer.BadParameter(str(exc)) from exc
    typer.echo(revision)
    if not cube:
        scope = f" --branch {branch}" if branch else ""
        typer.echo(
            f"To update settlement placement, run dreamulator build {world}{scope} "
            "--layer civilization --force",
            err=True,
        )


def region_hydrology_refine(
    world: str,
    revision: Annotated[str, typer.Option("--revision", help="Full hydrology root revision.")],
    tier: Annotated[str, typer.Option("--tier", help="Target: 720m, 90m or 30m.")],
    box: Annotated[
        tuple[int, int, int, int] | None,
        typer.Option(
            "--box",
            help="Half-open root pixels: top left bottom right. "
            "Extend right past the width to cross the date line.",
        ),
    ] = None,
    tile: Annotated[
        list[str] | None,
        typer.Option(
            "--tile", help="Repeat core depth,x,y. Cube tiers add a one-tile transition band."
        ),
    ] = None,
    window: Annotated[
        tuple[float, float, float] | None,
        typer.Option(
            "--window", help="Cube core: latitude, longitude and width in km, plus transition."
        ),
    ] = None,
    trial_output: Annotated[
        Path | None,
        typer.Option(
            "--trial-output", help="Save a monthly cube trial instead of publishing a pair."
        ),
    ] = None,
    water_mode: Annotated[
        WaterMode | None,
        typer.Option(
            "--water-mode",
            help=f"Cube water: {DEFAULT_CUBE_WATER} (default) repairs channels, "
            "strict verifies flows, display leaves terrain unchanged. "
            "Inherited with --parent.",
        ),
    ] = None,
    parent: Annotated[
        str | None, typer.Option("--parent", help="Verified pair to extend on the same root.")
    ] = None,
    preview: Annotated[
        str | None, typer.Option("--preview", help="Pinned native 720m preview.")
    ] = None,
    terrain_720m: Annotated[
        Terrain720m | None,
        typer.Option(
            "--terrain-720m",
            help=f"Generator for new 720m terrain (default: {DEFAULT_TERRAIN_720M}). "
            "Omit with --parent or --preview.",
        ),
    ] = None,
    terrain_90m: Annotated[
        FineTerrain | None,
        typer.Option(
            "--terrain-90m",
            help="New inland 90m detail generator (default: spline; inherit existing cube tiers).",
        ),
    ] = None,
    terrain_30m: Annotated[
        FineTerrain | None,
        typer.Option(
            "--terrain-30m",
            help="New 30m detail (default: spline). td selects bundled E3 on threefold cube "
            "grids, otherwise Terrain Diffusion. Existing tiers keep their model.",
        ),
    ] = None,
    td_repo: Annotated[
        Path | None, typer.Option("--td", help="Terrain Diffusion checkout with its own .venv.")
    ] = None,
    planet: Annotated[str | None, typer.Option("--planet")] = None,
    branch: Annotated[str | None, typer.Option("--branch")] = None,
    data_dir: Annotated[Path | None, typer.Option("--data-dir")] = None,
) -> None:
    """Build a verified terrain and water pair inland, on a coast or along one spilling lake."""
    import json

    from dreamulator.map.inland_pair import InlandRejectionError, refine_inland
    from dreamulator.map.native_td import NativeTD
    from dreamulator.map.terrain_pyramid import TerrainPyramid

    directory = _resolve_planet_dir(
        world, planet=planet, branch=branch, data_dir=data_dir, writing=True
    )
    try:
        store = TerrainPyramid(directory, revision, regional=True)
        levels = tuple(
            name
            for name, method in (("90m", terrain_90m), ("30m", terrain_30m))
            if method == FineTerrain.TD
        )
        if store.grid is not None:
            from tempfile import TemporaryDirectory

            from dreamulator.map.cube_drainage import export_trial
            from dreamulator.map.cube_grid import Tile
            from dreamulator.map.cube_pair import CubePair
            from dreamulator.map.cube_refinement import CubeTerrain
            from dreamulator.map.cube_view import window_tiles
            from dreamulator.map.native_td import TDField

            if bool(tile) == (window is not None) or box is not None:
                raise ValueError("Cube roots require either --tile or --window instead of --box")
            if preview:
                raise ValueError("Cube refinement does not accept previews")
            if parent and terrain_720m is not None:
                raise ValueError("Omit --terrain-720m when extending --parent")
            base = CubePair.open(store, parent) if parent else None
            mode = water_mode or (base.water_mode if base else DEFAULT_CUBE_WATER)
            if base and mode != base.water_mode:
                raise ValueError("Cannot change --water-mode when extending --parent")
            parts = window_tiles(store.grid, tier, *window) if window is not None else []
            for address in tile or []:
                components = address.split(",")
                if len(components) != 3:
                    raise ValueError("Expected --tile depth,x,y")
                depth, horizontal, vertical = map(int, components)
                if depth != {"720m": 2, "90m": 3, "30m": 4}.get(tier):
                    raise ValueError("Tile depth does not match --tier")
                parts.append(Tile(depth, horizontal, vertical))
            method = base.manifest["terrain_720m"] if base else terrain_720m or DEFAULT_TERRAIN_720M
            existing = (
                {level["depth"]: "td" in level for level in base.manifest["levels"]} if base else {}
            )
            with TemporaryDirectory() as temporary:
                fields = {}
                for depth, name, choice in ((3, "90m", terrain_90m), (4, "30m", terrain_30m)):
                    enabled = (
                        existing.get(depth, False) if choice is None else choice == FineTerrain.TD
                    )
                    if depth in existing and enabled != existing[depth]:
                        raise ValueError("Cannot change an existing cube terrain generator")
                    if enabled:
                        if depth > max(max(existing, default=1), parts[0].depth):
                            raise ValueError("TD selection exceeds the requested tier")
                        fields[depth] = TDField.for_cube(
                            store, name, td_repo, Path(temporary), base
                        )
                if td_repo and not fields:
                    raise ValueError("--td requires a TD tier")
                terrain = CubeTerrain(
                    store,
                    method,
                    fields=fields,
                    water_mode=mode,
                    valley_recipe=CubePair.recipe_for(base),
                )
                if trial_output is None:
                    typer.echo(CubePair.build(terrain, parts, base=base).revision)
                else:
                    typer.echo(json.dumps(export_trial(terrain, parts, trial_output, base=base)))
            return
        if water_mode is not None:
            raise ValueError("--water-mode requires a cube root")
        if td_repo and not levels:
            raise ValueError("--td requires --terrain-90m td or --terrain-30m td")
        if tile or window is not None or trial_output is not None or box is None:
            raise ValueError("Longitude-latitude roots require --box, not cube trial options")
        joint = refine_inland(
            store,
            box,
            tier,
            parent=parent,
            preview=preview,
            terrain_720m=terrain_720m,
            td=NativeTD(levels, td_repo) if levels else None,
        )
    except InlandRejectionError as exc:
        report = exc.report
        typer.echo(
            json.dumps(
                {
                    "state": "unverified",
                    "water": None,
                    "root": revision,
                    "requested_tier": tier,
                    "candidate": report["requested_candidate"],
                    "accepted_parent": report["accepted_parent"],
                    "failed_tier": exc.tier,
                    "failures": report["tiers"][exc.tier]["failures"],
                    "reason": report["attempts"][-1].get("reason"),
                }
            ),
            err=True,
        )
        raise typer.Exit(code=1) from exc
    except (OSError, ValueError, MemoryError) as exc:
        raise typer.BadParameter(str(exc)) from exc
    typer.echo(joint.revision)


def region_hydrology_join(
    world: str,
    revision: Annotated[str, typer.Option("--revision", help="Full hydrology root revision.")],
    pair: Annotated[
        list[str], typer.Option("--pair", help="Repeat for each verified core, lake or join.")
    ],
    planet: Annotated[str | None, typer.Option("--planet")] = None,
    branch: Annotated[str | None, typer.Option("--branch")] = None,
    data_dir: Annotated[Path | None, typer.Option("--data-dir")] = None,
) -> None:
    """Recompute water for sibling 30m cores or same-tier rectangles on one lake."""
    from dreamulator.map.inland_pair import InlandPair, InlandRejectionError
    from dreamulator.map.terrain_pyramid import TerrainPyramid

    directory = _resolve_planet_dir(
        world, planet=planet, branch=branch, data_dir=data_dir, writing=True
    )
    try:
        store = TerrainPyramid(directory, revision)
        joint = InlandPair.join_cores(store, tuple(pair))
    except InlandRejectionError as exc:
        typer.echo(str(exc), err=True)
        raise typer.Exit(1) from exc
    except (OSError, ValueError, MemoryError) as exc:
        raise typer.BadParameter(str(exc)) from exc
    typer.echo(joint.revision)


def region_hydrology_export(
    world: str,
    revision: Annotated[str, typer.Option("--revision", help="Full hydrology revision.")],
    lat: Annotated[float, typer.Option("--lat")],
    lon: Annotated[float, typer.Option("--lon")],
    output: Annotated[Path, typer.Option("--output", "-o")],
    span_km: Annotated[float, typer.Option("--span-km")] = 120.0,
    tier: Annotated[str, typer.Option("--tier")] = "truth",
    pair: Annotated[
        str | None, typer.Option("--pair", help="Verified inland or coastal pair revision.")
    ] = None,
    review: Annotated[str | None, typer.Option("--review", help="Rejected child review.")] = None,
    allow_fallback: Annotated[
        bool,
        typer.Option("--allow-fallback", help="Allow a coarser verified joint window if needed."),
    ] = False,
    publish: Annotated[
        bool, typer.Option("--publish", help="Include in API and static export.")
    ] = False,
    planet: Annotated[str | None, typer.Option("--planet")] = None,
    branch: Annotated[str | None, typer.Option("--branch")] = None,
    data_dir: Annotated[Path | None, typer.Option("--data-dir")] = None,
) -> None:
    """Export registered terrain, reach links and discharge without rerouting a window."""
    from dreamulator.map.terrain_pyramid import TerrainPyramid

    directory = _resolve_planet_dir(world, planet=planet, branch=branch, data_dir=data_dir)
    try:
        store = TerrainPyramid(directory, revision)
        digest = store.export_view(
            lat,
            lon,
            span_km,
            tier=tier,
            output=output,
            publish=publish,
            pair=pair,
            review=review,
            allow_fallback=allow_fallback,
        )
        if tier != "truth":
            import json

            snapshot = json.loads(output.read_bytes())
            actual = snapshot["tier"]
            if snapshot.get("strict_verified") is False:
                typer.echo(
                    f"Water mode: {snapshot['water_mode']}; no strict flow verification.",
                    err=True,
                )
            typer.echo(f"Requested {tier}; using {actual} for both elevation and water.", err=True)
        typer.echo(digest)
    except (OSError, ValueError) as exc:
        raise typer.BadParameter(str(exc)) from exc


def region_hydrology_query(
    snapshot: Annotated[Path, typer.Argument(exists=True, dir_okay=False)],
    revision: Annotated[str, typer.Option("--revision")],
    sha256: Annotated[str, typer.Option("--sha256")],
    lat: Annotated[float, typer.Option("--lat")],
    lon: Annotated[float, typer.Option("--lon")],
    radius_km: Annotated[float, typer.Option("--radius-km")],
    max_spacing_m: Annotated[float, typer.Option("--max-spacing-m")],
    seasonal: Annotated[bool, typer.Option("--seasonal")] = False,
    allow_fallback: Annotated[bool, typer.Option("--allow-fallback")] = False,
) -> None:
    """Find a water footprint in a pinned offline snapshot, never a local reroute."""
    import json

    from dreamulator.map.water_snapshot import WaterSnapshot

    patch = WaterSnapshot(snapshot, revision=sha256, parent=revision)
    kinds = ["perennial_river", "lake", "ocean"]
    if seasonal:
        kinds.append("seasonal_river")
    try:
        result = patch.nearest(
            lat=lat,
            lon=lon,
            radius_km=radius_km,
            max_spacing_m=max_spacing_m,
            kinds=kinds,
            allow_fallback=allow_fallback,
        )
    except ValueError as exc:
        raise typer.BadParameter(str(exc)) from exc
    typer.echo(json.dumps(result, allow_nan=False))


def region_hydrology(
    world: Annotated[str, typer.Argument(help="World name.")],
    lat: Annotated[float, typer.Option("--lat", help="Window center latitude (deg).")],
    lon: Annotated[float, typer.Option("--lon", help="Window center longitude (deg).")],
    span_km: Annotated[float, typer.Option("--span-km", help="Window edge length (km).")] = 120.0,
    tier: Annotated[str | None, typer.Option("--tier", help="truth | 720m | 90m | 30m.")] = None,
    pair: Annotated[
        str | None, typer.Option("--pair", help="Verified terrain and water pair.")
    ] = None,
    allow_fallback: Annotated[bool, typer.Option("--allow-fallback")] = False,
    size: Annotated[int, typer.Option("--size", help="Output raster edge (px).")] = 512,
    span_km_y: Annotated[
        float | None,
        typer.Option("--span-km-y", help="Window north-south extent in km (rectangular)."),
    ] = None,
    size_y: Annotated[
        int | None, typer.Option("--size-y", help="Output raster height (px, rectangular).")
    ] = None,
    river_min_q: Annotated[
        float | None,
        typer.Option(
            "--river-min-q",
            help=(
                "Override channel onset as minimum mean annual discharge (m3/s); "
                "omit for the standard ~2.1 m3/s cartographic threshold."
            ),
        ),
    ] = None,
    planet: Annotated[str | None, typer.Option("--planet")] = None,
    branch: Annotated[str | None, typer.Option("--branch")] = None,
    data_dir: Annotated[Path | None, typer.Option("--data-dir")] = None,
    local_preview: Annotated[bool, typer.Option("--local-preview")] = False,
) -> None:
    """Inspect a joint window; --local-preview explicitly runs non-authoritative local routing."""
    from dreamulator.map.refinement_grid import (
        conditioning_fingerprint_fast,
        make_global_grid_for,
        resolve_conditioning_dir,
        store_dir_for,
    )
    from dreamulator.map.refinement_store import RefinementStore
    from dreamulator.map.refinement_tiers import (
        get_tier,
        make_truth_tile_provider,
    )
    from dreamulator.map.region_hydrology import (
        compute_region_hydrology,
        hydrology_dir_for,
        sample_region_climate,
        sampled_climate_sha,
        store_hydrology,
        window_fingerprint,
    )

    if local_preview and (pair is not None or allow_fallback):
        raise typer.BadParameter("Joint options cannot be used with --local-preview")
    if tier is None:
        tier = "90m" if local_preview else "truth"
    planet_dir = _resolve_planet_dir(world, planet=planet, branch=branch, data_dir=data_dir)
    if not local_preview:
        from dreamulator.map.pyramid_view import project_view
        from dreamulator.map.terrain_pyramid import TerrainPyramid

        if river_min_q is not None:
            raise typer.BadParameter("Custom routing thresholds require --local-preview")
        height = size if size_y is None else size_y
        if size < 1 or height < 1:
            raise typer.BadParameter("Invalid display dimensions")
        extent_y = span_km_y if span_km_y is not None else span_km * height / size
        try:
            pyramid = TerrainPyramid(planet_dir)
            data = pyramid.around(
                lat,
                lon,
                span_km,
                tier=tier,
                span_km_y=extent_y,
                pair=pair,
                allow_fallback=allow_fallback,
            )
            projected = project_view(data, size, height)
        except (ValueError, OSError) as exc:
            raise typer.BadParameter(str(exc)) from exc
        typer.echo(
            f"Pyramid {pyramid.revision}: requested={tier}, source={data['tier']}, "
            f"fallback={data['fallback']}, display={size}x{height} px, "
            f"river pixels={projected['channels'].sum()}, lake pixels={projected['lakes'].sum()}"
        )
        return
    try:
        tier_spec = get_tier(tier)
    except ValueError as exc:
        raise typer.BadParameter(str(exc)) from exc
    try:
        current_fp: dict[str, object] | None = conditioning_fingerprint_fast(
            planet_dir, coarse_km=tier_spec.coarse_km
        )
    except (FileNotFoundError, OSError, ValueError, KeyError):
        current_fp = None
    repo_dir = store_dir_for(planet_dir, tier_spec.tier_id, tier_spec.coarse_km)
    store = (
        RefinementStore.open(repo_dir, current_fingerprint=current_fp)
        if (repo_dir / "store.json").is_file()
        else RefinementStore(
            repo_dir,
            make_global_grid_for(planet_dir, tier_spec.coarse_km),
            planet_id=planet_dir.name,
            conditioning_sha256="",
            pixels_per_cell=tier_spec.pixels_per_cell,
            current_fingerprint=current_fp,
        )
    )
    eff_size = max(64, (size // 16) * 16)
    eff_size_y = max(64, (size_y // 16) * 16) if size_y is not None else eff_size
    eff_span_km_y = span_km_y if span_km_y is not None else span_km * eff_size_y / eff_size
    res = store.query_window(
        lat,
        lon,
        span_km,
        tier_id=tier_spec.tier_id,
        profile_id="default",
        provider=make_truth_tile_provider(planet_dir, pixels_per_cell=store.pixels_per_cell),
        output_px=eff_size,
        output_px_y=eff_size_y,
        span_km_y=eff_span_km_y,
        persist_new_tiles=False,
    )
    cdir = resolve_conditioning_dir(planet_dir, tier_spec.tier_id)
    temp_c, precip_mm = sample_region_climate(
        store,
        cdir,
        lat,
        lon,
        span_km,
        tier_id=tier_spec.tier_id,
        output_px=eff_size,
        output_px_y=eff_size_y,
        span_km_y=eff_span_km_y,
    )
    weighting = "climate" if temp_c is not None else "uniform"
    hyd = compute_region_hydrology(
        res.elevation_m,
        km_per_px=span_km / eff_size,
        temp_c=temp_c,
        precip_mm=precip_mm,
        river_min_q_m3s=river_min_q,
    )
    key = window_fingerprint(
        res.elevation_m,
        lat,
        lon,
        span_km,
        sampled_climate_sha(temp_c, precip_mm),
        span_km_y=eff_span_km_y,
        river_min_q_m3s=river_min_q,
    )
    meta: dict[str, object] = {
        "lat": lat,
        "lon": lon,
        "span_km": span_km,
        "span_km_y": eff_span_km_y,
        "tier": tier_spec.tier_id,
        "weighting": weighting,
        "size": eff_size,
        "size_y": eff_size_y,
    }
    if river_min_q is not None:
        meta["river_min_q_m3s"] = river_min_q
    path = store_hydrology(
        hydrology_dir_for(planet_dir, tier_spec.tier_id),
        key,
        hyd,
        meta=meta,
    )
    console.print(
        f"Local preview {eff_size_y}x{eff_size} @ {hyd.km_per_px * 1000:.1f} m/px ({weighting}): "
        f"channels={int(hyd.channels.sum())}, perennial={int(hyd.perennial.sum())}, "
        f"lakes={int(hyd.lakes.sum())} cells -> [bold]{path}[/bold]"
    )
