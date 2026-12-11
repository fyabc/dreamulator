"""CLI commands for the unified fixed-grid region refinement repository."""

from __future__ import annotations

from pathlib import Path  # noqa: TC003 — Typer resolves Path annotations at runtime
from typing import Annotated

import typer
from rich.console import Console
from rich.table import Table

console = Console()


def _resolve_planet_dir(
    world: str,
    *,
    planet: str | None,
    branch: str | None,
    data_dir: Path | None,
) -> Path:
    from dreamulator.world_manager import WorldManager

    manager = WorldManager(data_dir)
    world_dir = manager.world_dir(world)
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
    from dreamulator.map.refinement_grid import build_global_conditioning

    planet_dir = _resolve_planet_dir(world, planet=planet, branch=branch, data_dir=data_dir)
    out_dir = output or (planet_dir / "refinement" / "conditioning")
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
    from dreamulator.map.refinement_store import RefinementStore

    planet_dir = _resolve_planet_dir(world, planet=planet, branch=branch, data_dir=data_dir)
    repo_dir = store_dir or (planet_dir / "refinement" / "store")
    cond_manifest = planet_dir / "refinement" / "conditioning" / "conditioning.json"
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
