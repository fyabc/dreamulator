"""Typer CLI entry point for dreamulator."""

from __future__ import annotations

import logging
import os
import sys
from pathlib import Path
from typing import TYPE_CHECKING, Any

import typer
from pydantic import ValidationError
from rich.console import Console
from rich.table import Table

from dreamulator import __version__
from dreamulator.world_creation import (
    DEFAULT_TEMPLATE,
    MAX_LOCAL_CELLS,
    MIN_BUILD_CELLS,
    GridPreset,
    NamingStyle,
    PlateAlgorithm,
    WorldCreateRequest,
)
from dreamulator.world_manager import WorldManager

if TYPE_CHECKING:
    import numpy as np

    from dreamulator.map.pipeline_types import TerrainPipelineConfig


def _set_data_dir(data_dir: Path | None) -> None:
    """Override the worlds data directory via environment variable."""
    if data_dir is not None:
        os.environ["DREAMULATOR_DATA_DIR"] = str(data_dir.resolve())


def _set_packs_dir(packs_dir: Path | None) -> None:
    """Override the region pack root via environment variable."""
    if packs_dir is not None:
        os.environ["DREAMULATOR_PACKS_DIR"] = str(packs_dir.resolve())


app = typer.Typer(
    name="dreamulator",
    help="Fantasy world building and simulation tool grounded in real science.",
    no_args_is_help=True,
)
console = Console()

# Branch subcommand group
branch_app = typer.Typer(help="Manage world branches.")
app.add_typer(branch_app, name="branch")

snapshot_app = typer.Typer(help="Export or restore a complete world snapshot.")
app.add_typer(snapshot_app, name="snapshot")

# Conlang subcommand group
conlang_app = typer.Typer(help="Conlang tools for language design and sound change simulation.")
app.add_typer(conlang_app, name="conlang")

# Terrain inspection and export moved to `map`; the old group stays hidden for
# one release so existing scripts keep working.
terrain_app = typer.Typer(
    help="Deprecated: use `dreamulator map info|export|validate|open`.",
)
app.add_typer(terrain_app, name="terrain", hidden=True)

# Guard (harness) subcommand group — stale detection + decision-record management
guard_app = typer.Typer(
    help="Guard (harness): stale detection and decision-record (ADR) management.",
)
app.add_typer(guard_app, name="guard")


@app.command("copy")
def copy_world(
    world: str = typer.Argument(help="Source world ID"),
    name: str = typer.Argument(help="New world ID"),
    title: str | None = typer.Option(None, help="New display title"),
    branch: str | None = typer.Option(
        None, "--branch", "-b", help="Use the effective inputs of this branch"
    ),
    full: bool = typer.Option(
        False, "--full", help="Include all branches, history and results of the base project"
    ),
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
) -> None:
    """Copy authored inputs and notes to an independent world, or copy the whole project."""
    from yaml import YAMLError

    from dreamulator.project_copy import ProjectCopy, copy_project, review_copy
    from dreamulator.world_snapshot import snapshot_world_id

    _set_data_dir(data_dir)
    try:
        source = WorldManager().world_dir(snapshot_world_id(world))
        plan = review_copy(source, branch, full)
        request = ProjectCopy(name=name, title=title, full=full, revision=plan["revision"])
        result = copy_project(source, branch, request)
    except (ValueError, OSError, YAMLError) as error:
        typer.echo(f"Copy failed: {error}", err=True)
        raise typer.Exit(code=1) from error
    typer.echo(f"World copied to {result}")


@snapshot_app.command("export")
def snapshot_export(
    world: str = typer.Argument(help="World ID (directory name)"),
    output: Path = typer.Option(..., "--output", "-o", help="New .tar.gz archive to write"),
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
) -> None:
    """Back up an idle world, including the results already built on disk."""
    from yaml import YAMLError

    from dreamulator.world_snapshot import export_snapshot, snapshot_world_id

    _set_data_dir(data_dir)
    try:
        export_snapshot(WorldManager().world_dir(snapshot_world_id(world)), output)
    except (OSError, ValueError, YAMLError) as error:
        typer.echo(f"Snapshot export failed: {error}", err=True)
        raise typer.Exit(code=1) from error
    typer.echo(f"Snapshot exported to {output}")


@snapshot_app.command("restore")
def snapshot_restore(
    archive: Path = typer.Argument(help="Local snapshot (.tar.gz) or browser world backup (.tar)"),
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
) -> None:
    """Restore a snapshot and verified browser results without building or overwriting."""
    import zlib

    from yaml import YAMLError

    from dreamulator.browser_backup import restore_browser_backup
    from dreamulator.world_snapshot import restore_snapshot

    _set_data_dir(data_dir)
    try:
        with archive.open("rb") as stream:
            native = stream.read(2) == b"\x1f\x8b"
        worlds = WorldManager().worlds_dir
        reused: list[str] = []
        destination = (
            restore_snapshot(archive, worlds)
            if native
            else restore_browser_backup(archive, worlds, reused=reused)
        )
    except (OSError, ValueError, YAMLError, zlib.error) as error:
        typer.echo(f"Snapshot restore failed: {error}", err=True)
        raise typer.Exit(code=1) from error
    if native:
        typer.echo(f"Snapshot restored to {destination}")
    else:
        typer.echo(f"Browser world creation inputs restored to {destination}")
        typer.echo("Saved trials, temperature drafts and region layers are included when present.")
        if reused:
            typer.echo("Verified build restored for the base world. No rebuild needed.")
        else:
            typer.echo("No current compatible build verified. Keep the original backup.")
            typer.echo(f'dreamulator build {destination.name} --data-dir "{destination.parent}"')
        for path in sorted((destination / "branches").glob("*/branch.yaml")):
            name = path.parent.name
            if name in reused:
                typer.echo(f"Verified branch build restored: {name}")
            else:
                typer.echo(
                    f"dreamulator build {destination.name} --branch {name} "
                    f'--data-dir "{destination.parent}"'
                )


@guard_app.command("check")
def guard_check(
    world: str = typer.Argument(help="World name"),
    branch: str | None = typer.Option(None, "--branch", "-b", help="Branch to check"),
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
) -> None:
    """Check template references, input fingerprints, and accepted decision claims."""
    _set_data_dir(data_dir)
    from dreamulator.guard import check_broken_refs, check_decision_records

    mgr = WorldManager()
    try:
        world_dir = mgr.world_dir(world)
    except FileNotFoundError:
        console.print(f"[red]World '{world}' not found[/red]")
        raise typer.Exit(code=1) from None

    try:
        findings = [
            *check_broken_refs(world_dir, branch),
            *check_decision_records(world_dir, branch),
        ]
    except (FileNotFoundError, ValueError, OSError) as exc:
        console.print(f"[yellow]Guard checks could not run: {exc}[/yellow]")
        raise typer.Exit(code=2) from None
    if not findings:
        console.print("[green]Guard checks passed; no stale references or decision claims.[/green]")
        return

    # GUARD-01: not_run = the check could NOT be performed (unbuilt world /
    # missing catalog) — never let it pass as a clean bill of health.
    not_run = [f for f in findings if f.kind == "not_run"]
    if not_run:
        console.print(
            f"[yellow]⚠ {len(not_run)} check(s) could not run (NOT verified clean):[/yellow]"
        )
        for f in not_run:
            console.print(f"[yellow]  {f.detail}[/yellow]")

    table = Table(title=f"guard check: {world}" + (f" (branch {branch})" if branch else ""))
    table.add_column("kind")
    table.add_column("path")
    table.add_column("layer")
    table.add_column("detail")
    for f in findings:
        table.add_row(f.kind, f.path, f.layer or "-", f.detail)
    console.print(table)
    console.print(f"[bold]{len(findings)} finding(s)[/bold]")
    if not_run:
        raise typer.Exit(code=2)
    if any(f.kind != "divergence" for f in findings):
        raise typer.Exit(code=1)


def _guard_resolve_world(world: str) -> Path:
    """Resolve a world name to its directory, exiting on failure."""
    mgr = WorldManager()
    try:
        return mgr.world_dir(world)
    except FileNotFoundError:
        console.print(f"[red]World '{world}' not found[/red]")
        raise typer.Exit(code=1) from None


@guard_app.command("accept")
def guard_accept(
    world: str = typer.Argument(help="World name"),
    adr: str = typer.Argument(help="ADR id or filename, e.g. 0001 or 0001-stellar-parameters"),
    branch: str | None = typer.Option(
        None, "--branch", "-b", help="Branch-local decision ledger to accept in"
    ),
    limit: int = typer.Option(20, "--limit", min=1, help="Max accepted records (reject beyond)"),
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
) -> None:
    """Accept a decision record: proposed → accepted (stamps checked_against + baseline)."""
    _set_data_dir(data_dir)
    from dreamulator.guard.adr import accept

    world_dir = _guard_resolve_world(world)
    try:
        path = accept(world_dir, branch, adr, limit=limit)
    except (FileNotFoundError, ValueError, OSError) as e:
        console.print(f"[red]{e}[/red]")
        raise typer.Exit(code=1) from None
    console.print(f"[green]accepted: {path.name}[/green]")


@guard_app.command("supersede")
def guard_supersede(
    world: str = typer.Argument(help="World name"),
    adr: str = typer.Argument(help="ADR id to supersede"),
    by: str = typer.Option(..., "--by", help="Newer accepted ADR id that supersedes it"),
    branch: str | None = typer.Option(None, "--branch", "-b", help="Branch-local ledger"),
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
) -> None:
    """Mark a decision record as superseded by a newer one (conclusion body untouched)."""
    _set_data_dir(data_dir)
    from dreamulator.guard.adr import supersede

    world_dir = _guard_resolve_world(world)
    try:
        path = supersede(world_dir, adr, by, branch)
    except (FileNotFoundError, ValueError, OSError) as e:
        console.print(f"[red]{e}[/red]")
        raise typer.Exit(code=1) from None
    console.print(f"[green]superseded: {path.name} → {by}[/green]")


@guard_app.command("deprecate")
def guard_deprecate(
    world: str = typer.Argument(help="World name"),
    adr: str = typer.Argument(help="ADR id to deprecate"),
    branch: str | None = typer.Option(None, "--branch", "-b", help="Branch-local ledger"),
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
) -> None:
    """Deprecate a decision record whose premise no longer holds."""
    _set_data_dir(data_dir)
    from dreamulator.guard.adr import deprecate

    world_dir = _guard_resolve_world(world)
    try:
        path = deprecate(world_dir, adr, branch)
    except (FileNotFoundError, ValueError, OSError) as e:
        console.print(f"[red]{e}[/red]")
        raise typer.Exit(code=1) from None
    console.print(f"[green]deprecated: {path.name}[/green]")


@guard_app.command("archive")
def guard_archive(
    world: str = typer.Argument(help="World name"),
    limit: int = typer.Option(
        20, "--limit", min=0, help="Max accepted records (archive oldest beyond)"
    ),
    branch: str | None = typer.Option(None, "--branch", "-b", help="Branch-local ledger"),
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
) -> None:
    """Force-archive the oldest accepted records until count ≤ limit (harness.md §8.2)."""
    _set_data_dir(data_dir)
    from dreamulator.guard.adr import archive

    world_dir = _guard_resolve_world(world)
    try:
        archived = archive(world_dir, limit, branch)
    except (FileNotFoundError, ValueError, OSError) as exc:
        console.print(f"[red]{exc}[/red]")
        raise typer.Exit(code=1) from None
    if not archived:
        console.print("[green]Nothing to archive — count already within limit.[/green]")
        return
    for p in archived:
        console.print(f"[dim]  archived: {p.name}[/dim]")
    console.print(
        f"[green]{len(archived)} record(s) archived "
        "(hidden from the active ledger; still accepted & drift-checked).[/green]"
    )


# Climate subcommand group — imported late to avoid a circular import
# (cli_climate registers commands on this module's `app`).
from datetime import UTC  # noqa: E402

from dreamulator.cli_climate import climate_app  # noqa: E402

app.add_typer(climate_app, name="climate")

# Map, region and canvas product groups plus the shared renderer — imported late
# to avoid a circular import.  `export` keeps the pre-2026-11 paths, hidden.
from dreamulator.cli_export import (  # noqa: E402
    _deprecated,
    export_app,
    export_render,
    map_app,
    region_app,
)
from dreamulator.cli_export_canvas import canvas_app  # noqa: E402

app.add_typer(map_app, name="map")
from dreamulator.cli_plate import plates_command  # noqa: E402

map_app.command("plates")(plates_command)
app.add_typer(region_app, name="region")
app.add_typer(canvas_app, name="canvas")
region_app.command("render")(export_render)
app.command("render", hidden=True)(_deprecated(export_render, "region render"))
app.add_typer(export_app, name="export", hidden=True)

# Data package group — versioned dev data packages (M1-P1), imported late.
from dreamulator.cli_data import data_app  # noqa: E402

app.add_typer(data_app, name="data")

# UCC short-code inspection — thin shell over map/ucc.py's parser.
from dreamulator.cli_ucc import ucc_app  # noqa: E402

app.add_typer(ucc_app, name="ucc")

# Sky ephemeris — bare top-level command over the registered engine query.
from dreamulator.cli_sky import sky  # noqa: E402

app.command(name="sky")(sky)

# Seed explorer — top-level command, imported late to avoid a circular import
# (cli_explore_seeds imports the terrain-config loader from this module lazily).
from dreamulator.cli_explore_seeds import explore_seeds  # noqa: E402

app.command(name="explore-seeds")(explore_seeds)

# City block plans (G4 phase 2) — imported late like the other product groups.
from dreamulator.cli_city import city_app  # noqa: E402

app.add_typer(city_app, name="city")


@app.command()
def version() -> None:
    """Show dreamulator version."""
    console.print(f"dreamulator v{__version__}")


@app.command()
def templates() -> None:
    """List world templates in display order and show their terrain defaults."""
    for item in WorldManager.list_templates():
        default = " (default)" if item.id == DEFAULT_TEMPLATE else ""
        typer.echo(
            f"{item.id}{default}    {item.title.en}    "
            f"{item.plate_algorithm}    {item.num_nodes} cells"
            + ("    choices: material, cortial2019" if item.material_section is not None else "")
            + (f"    presets: {', '.join(item.presets)}" if item.presets else "")
        )


@app.command("upgrade-climate")
def upgrade_climate(
    world: str = typer.Argument(help="Source world ID"),
    copy_to: str = typer.Option(..., help="New world ID, must not exist"),
    branch: str | None = typer.Option(None, help="Use effective inputs on this branch"),
    data_dir: Path | None = typer.Option(None, help="Worlds data directory"),
) -> None:
    """Pin saved astronomy and terrain in a new world and rebuild from climate."""
    import yaml

    from dreamulator.climate_copy import create_climate_copy
    from dreamulator.world_snapshot import snapshot_world_id

    _set_data_dir(data_dir)
    try:
        source = WorldManager().world_dir(snapshot_world_id(world))
        destination = create_climate_copy(source, copy_to, branch)
    except (ValueError, OSError, RuntimeError, yaml.YAMLError) as error:
        typer.echo(f"Climate upgrade failed: {error}", err=True)
        raise typer.Exit(1) from None
    typer.echo(f"Created {destination.name} with pinned astronomy and terrain.")


@app.command("check-upgrade")
def check_world_upgrade(
    world: str,
    template: str = typer.Option(..., help="Reference template, see dreamulator templates"),
    branch: str | None = typer.Option(None, help="Compare effective inputs on this branch"),
    copy_to: str | None = typer.Option(None, help="New, unbuilt world for the selected changes"),
    inputs_only: bool = typer.Option(False, help="Copy effective inputs without template changes"),
    terrain_reuse: bool = typer.Option(False, help="Check whether saved terrain can be reused"),
    plates: bool = typer.Option(False, help="Try material plates in the copy"),
    orientation: bool = typer.Option(False, help="Fill missing observer angles in the copy"),
    data_dir: Path | None = typer.Option(None, help="Worlds data directory"),
) -> None:
    """Report upgrade options. The source world always stays unchanged."""
    import json

    import yaml

    from dreamulator.world_snapshot import snapshot_world_id
    from dreamulator.world_upgrade import Option, UpgradeCopy, check_upgrade, create_upgrade_copy

    _set_data_dir(data_dir)
    try:
        source = WorldManager().world_dir(snapshot_world_id(world))
        if terrain_reuse and (copy_to or plates or orientation or inputs_only):
            raise ValueError("--terrain-reuse is read-only and excludes copy options")
        report = check_upgrade(source, template, branch)
        if terrain_reuse:
            from dreamulator.terrain_reuse import inspect_terrain_reuse

            report["terrain_reuse"] = inspect_terrain_reuse(source, branch)
        if bool(copy_to) != (plates or orientation or inputs_only):
            raise ValueError("Use --copy-to with --inputs-only, --plates or --orientation")
        if copy_to:
            options: list[Option] = []
            if plates:
                options.append("plates")
            if orientation:
                options.append("orientation")
            request = UpgradeCopy(
                name=copy_to,
                template=template,
                revision=report["revision"],
                options=options,
                inputs_only=inputs_only,
            )
            report["copy"] = create_upgrade_copy(source, request, branch).name
        typer.echo(json.dumps(report, ensure_ascii=False, indent=2))
    except (ValueError, OSError, yaml.YAMLError) as error:
        raise typer.BadParameter(str(error)) from error


@app.command()
def init(
    ctx: typer.Context,
    name: str = typer.Argument(help="World ID (lowercase letters, digits, - and _)"),
    seed: int | None = typer.Option(None, help="RNG seed (random if omitted)"),
    template: str = typer.Option(
        DEFAULT_TEMPLATE, help="Starting template (see dreamulator templates)"
    ),
    title: str | None = typer.Option(None, help="Display title (defaults to the world ID)"),
    preset: str | None = typer.Option(None, help="Starting scenario from dreamulator templates"),
    parameters: str = typer.Option("{}", help="JSON object of planet parameter IDs and values"),
    civilization_level: int | None = typer.Option(
        None, min=1, max=2, help="Civilization grid subdivision level (1 or 2)"
    ),
    naming: NamingStyle | None = typer.Option(
        None, help="Settlement names: regional (default), geographic or syllabic"
    ),
    plate_algorithm: PlateAlgorithm | None = typer.Option(
        None, help="Plate generator (earthlike defaults to material, cortial2019 is faster)"
    ),
    quality: GridPreset | None = typer.Option(
        None, help="Cube grid preset: draft, standard or fine"
    ),
    truth_face_pixels: int | None = typer.Option(
        None, help="Pixels per face edge for generated terrain or imported heightmap drainage"
    ),
    cells: int | None = typer.Option(
        None,
        "--cells",
        min=MIN_BUILD_CELLS,
        max=MAX_LOCAL_CELLS,
        help="Cell budget rounded to six equal faces with even edges",
    ),
    heightmap: Path | None = typer.Option(
        None, exists=True, dir_okay=False, help="Global 2:1 elevation image"
    ),
    mapping: str | None = typer.Option(None, help="ElevationMapping JSON for --heightmap"),
    config: Path | None = typer.Option(
        None,
        exists=True,
        dir_okay=False,
        help="Read a template creation request. NAME sets the new ID.",
    ),
    export_config: Path | None = typer.Option(
        None,
        dir_okay=False,
        help="Write a new template request JSON file without creating the world",
    ),
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
) -> None:
    """Create a new world with template configuration files."""
    _set_data_dir(data_dir)
    mgr = WorldManager()
    try:
        import json

        if (config or export_config) and (heightmap or mapping is not None):
            raise ValueError("Creation JSON is for templates. Use a world backup for heightmaps.")
        if config:
            for key in ctx.params:
                if key not in {"name", "config", "export_config", "data_dir"}:
                    source = ctx.get_parameter_source(key)
                    if source is not None and source.name == "COMMANDLINE":
                        raise ValueError(f"Cannot combine --config with --{key.replace('_', '-')}")
            request = WorldCreateRequest.model_validate_json(config.read_text(encoding="utf-8"))
            request = WorldCreateRequest.model_validate({**request.model_dump(), "name": name})
        else:
            request = WorldCreateRequest(
                name=name,
                seed=seed,
                template=template,
                title=title,
                num_cells=cells,
                quality=quality,
                truth_face_pixels=truth_face_pixels,
                naming=naming,
                civilization_level=2
                if civilization_level == 2
                else 1
                if civilization_level == 1
                else None,
                plate_algorithm=plate_algorithm,
                preset=preset,
                parameters=json.loads(parameters),
            )
        if export_config:
            request.seed = request.resolve_seed()
            mgr.get_template(request.template)
            with export_config.open("x", encoding="utf-8") as config_file:
                config_file.write(request.model_dump_json(exclude_none=True, indent=2) + "\n")
            typer.echo(f"Saved creation settings to {export_config}")
            return
        if heightmap is not None:
            from dreamulator.map.heightmap_import import GLOBAL_HEIGHTMAP_MAX_MIB
            from dreamulator.map.models import ElevationMapping

            scale = (
                ElevationMapping.model_validate_json(mapping)
                if mapping is not None
                else ElevationMapping()
            )
            with heightmap.open("rb") as image:
                data = image.read(GLOBAL_HEIGHTMAP_MAX_MIB * 1024**2 + 1)
            mgr.create_with_heightmap(request, data, heightmap.name, scale)
            world_dir = mgr.world_dir(name)
        elif mapping is not None:
            raise ValueError("--mapping requires --heightmap")
        else:
            world_dir = mgr.create_from_request(request)
        from dreamulator.resolver import LayerResolver
        from dreamulator.world_parameters import grid_engine, grid_precision

        engine = grid_engine(LayerResolver(world_dir), mgr.load_world(name).seed.seed)
        cells, _ = engine.preview_mesh_cells()
        console.print(f"[green]Created world '{name}' at {world_dir}[/green]")
        if cells is not None:
            output = grid_precision(engine).local_output(cells)
            console.print(f"Local build: {cells:,}-cell grid, {output}")
    except ValidationError as e:
        for issue in e.errors(include_url=False):
            field = ".".join(map(str, issue["loc"]))
            typer.echo(f"Invalid {field}: {issue['msg']}", err=True)
        raise typer.Exit(code=1) from None
    except (OSError, SyntaxError, ValueError) as e:
        typer.echo(f"Error: {e}", err=True)
        raise typer.Exit(code=1) from None


@app.command(name="list")
def list_worlds(
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
) -> None:
    """List all available worlds."""
    _set_data_dir(data_dir)
    from dreamulator.branch_manager import BranchManager

    mgr = WorldManager()
    worlds = mgr.list_worlds()
    if not worlds:
        console.print("[dim]No worlds found. Create one with:[/dim] dreamulator init <name>")
        return

    table = Table(title="Worlds")
    table.add_column("Name", style="cyan")
    table.add_column("Description")
    table.add_column("Branches")
    table.add_column("Created")

    for name in worlds:
        try:
            config = mgr.load_world(name)
            branch_mgr = BranchManager(mgr.world_dir(name))
            branch_count = len(branch_mgr.list_branches())
            branch_str = str(branch_count) if branch_count > 0 else "[dim]0[/dim]"
            table.add_row(
                name,
                config.metadata.description or "[dim]-[/dim]",
                branch_str,
                config.metadata.created[:10] if config.metadata.created else "[dim]-[/dim]",
            )
        except Exception:
            table.add_row(name, "[red]load error[/red]", "[dim]-[/dim]", "[dim]-[/dim]")

    console.print(table)


@app.command()
def info(
    world: str = typer.Argument(help="World name"),
    branch: str | None = typer.Option(None, "--branch", "-b", help="Branch name"),
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
) -> None:
    """Show detailed information about a world or branch."""
    _set_data_dir(data_dir)
    from dreamulator.branch_manager import BranchManager
    from dreamulator.io.loader import load_layer_input
    from dreamulator.models.stellar import StellarSystem

    mgr = WorldManager()
    try:
        world_dir = mgr.world_dir(world)
        config = mgr.load_world(world)
    except FileNotFoundError:
        console.print(f"[red]World '{world}' not found[/red]")
        raise typer.Exit(code=1) from None

    meta = config.metadata
    console.print(f"\n[bold cyan]{meta.name}[/bold cyan]")
    if meta.description:
        console.print(f"  {meta.description}")
    console.print()

    # Try to load stellar data from layer file
    try:
        stellar = load_layer_input(
            world_dir, "astronomy", "stellar.yaml", StellarSystem, branch=branch
        )
        star_table = Table(title="Stars")
        star_table.add_column("ID")
        star_table.add_column("Name")
        star_table.add_column("Type")
        star_table.add_column("Mass (M_sun)")
        for star in stellar.stars:
            mass_str = f"{star.mass:.2f}" if star.mass is not None else "—"
            star_table.add_row(
                star.id,
                star.name,
                f"{star.spectral_class}{star.luminosity_class.value}",
                mass_str,
            )
        console.print(star_table)
    except (FileNotFoundError, ValidationError):
        console.print("[dim]No astronomy data configured[/dim]")

    # Layer summary
    if config.layers:
        layer_table = Table(title="Layers")
        layer_table.add_column("Layer")
        layer_table.add_column("Configured")
        layer_table.add_column("Engine")

        for layer_name, summary in config.layers.items():
            configured = "[green]yes[/green]" if summary.configured else "[dim]-[/dim]"
            engine = summary.engine or "[dim]-[/dim]"
            layer_table.add_row(layer_name, configured, engine)
        console.print(layer_table)

    # Branches
    branch_mgr = BranchManager(world_dir)
    branches = branch_mgr.list_branches()
    if branches:
        branch_table = Table(title="Branches")
        branch_table.add_column("Name", style="cyan")
        branch_table.add_column("Fork Layer")
        branch_table.add_column("Description")
        for b in branches:
            branch_table.add_row(
                b.name,
                b.fork_layer.value if b.fork_layer else "[dim]-[/dim]",
                b.description or "[dim]-[/dim]",
            )
        console.print(branch_table)

    # Seed
    console.print(f"\n  Seed: [yellow]{config.seed.seed}[/yellow]")
    console.print(f"  Created: {meta.created}")
    console.print(f"  Version: {meta.dreamulator_version}")


@app.command()
def build(
    world: str = typer.Argument(help="World name"),
    branch: str | None = typer.Option(None, "--branch", "-b", help="Branch to build"),
    layer: str | None = typer.Option(None, "--layer", "-l", help="Start building from this layer"),
    force: bool = typer.Option(
        False, "--force", "-f", help="Re-run even if outputs exist; disables per-stage caching"
    ),
    only: str | None = typer.Option(
        None, "--only", help="Run only this engine and its dependencies"
    ),
    seed: int | None = typer.Option(None, help="Override RNG seed"),
    no_truth: bool = typer.Option(
        False, "--no-truth", help="Skip the high-resolution truth raster (faster dev builds)"
    ),
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
) -> None:
    """Run the simulation pipeline for a world or branch."""
    _set_data_dir(data_dir)
    from dreamulator.engine.pipeline import resolve_build_start, run_pipeline
    from dreamulator.models.layers import Layer, get_layer_index

    mgr = WorldManager()
    try:
        world_dir = mgr.world_dir(world)
        config = mgr.load_world(world)
    except FileNotFoundError:
        console.print(f"[red]World '{world}' not found[/red]")
        raise typer.Exit(code=1) from None

    effective_seed = seed if seed is not None else config.seed.seed

    # Discover available engines
    from dreamulator.engine import get_all_engines

    engines = get_all_engines()
    if not engines:
        console.print("[yellow]No engines registered. Nothing to build.[/yellow]")
        return

    # Validate --only engine name (an unknown name would silently build nothing)
    if only is not None and only not in {e.name for e in engines}:
        valid = [e.name for e in engines]
        console.print(f"[red]Unknown engine '{only}'. Valid engines: {valid}[/red]")
        raise typer.Exit(code=1) from None

    # Validate layer if specified
    if layer is not None:
        try:
            Layer(layer)
        except ValueError:
            valid = [L.value for L in Layer]
            console.print(f"[red]Unknown layer '{layer}'. Valid layers: {valid}[/red]")
            raise typer.Exit(code=1) from None

    from dreamulator.build_origin import check_build_compatibility
    from dreamulator.resolver import LayerResolver
    from dreamulator.world_parameters import check_requested_build

    try:
        resolver = LayerResolver(world_dir, branch)
        check_build_compatibility(resolver)
        if effective_seed < 0:
            raise ValueError("Invalid seed")
        requested = Layer(layer) if layer else None
        minimum = requested or resolver.get_fork_layer()
        if only is not None and minimum is not None:
            selected = next(e for e in engines if e.name == only)
            if get_layer_index(selected.layer) < get_layer_index(minimum):
                raise ValueError("Engine is before the requested start layer or branch fork")
        if requested:
            layer = resolve_build_start(engines, resolver, effective_seed, requested).value
    except ValueError as error:
        typer.echo(str(error), err=True)
        raise typer.Exit(code=1) from None

    try:
        check_requested_build(
            resolver,
            effective_seed,
            only=only,
            start=Layer(layer) if layer else None,
            allow_truth=not no_truth,
        )
    except ValueError as error:
        typer.echo(f"Invalid terrain settings: {error}", err=True)
        raise typer.Exit(code=1) from None

    console.print(
        f"[cyan]Building '{world}'"
        + (f" branch '{branch}'" if branch else "")
        + (f" from layer '{layer}'" if layer else "")
        + f" with seed {effective_seed}[/cyan]"
    )

    from dreamulator.build_workspace import build_workspace

    try:
        with build_workspace(world_dir, branch) as workspace:
            results = run_pipeline(
                engines,
                workspace.path,
                effective_seed,
                force=force,
                only_engine=only,
                branch=branch,
                start_layer=layer,
                engine_parameters=({"geological": {"truth_enabled": False}} if no_truth else None),
            )
            if all(result.success for result in results):
                workspace.publish()
    except (OSError, ValueError) as error:
        typer.echo(f"Build failed: {error}", err=True)
        raise typer.Exit(code=1) from error

    # Report results
    success_count = sum(1 for r in results if r.success)
    fail_count = sum(1 for r in results if not r.success)
    skipped = len(engines) - len(results)

    for r in results:
        if r.success:
            console.print(f"  [green]+[/green] {r.engine_name}")
            if r.metadata.get("climate_warning"):
                console.print(f"      [yellow]{r.warnings[-1]}[/yellow]")
        else:
            console.print(f"  [red]x[/red] {r.engine_name}")
            for w in r.warnings:
                console.print(f"      [red]{w}[/red]")

    console.print(
        f"\n[bold]Results:[/bold] "
        f"[green]{success_count} succeeded[/green], "
        f"[red]{fail_count} failed[/red], "
        f"[dim]{skipped} skipped[/dim]"
    )

    if fail_count > 0:
        raise typer.Exit(code=1) from None


@app.command()
def narrate(
    world: str = typer.Argument(help="World name"),
    branch: str | None = typer.Option(None, "--branch", "-b", help="Branch to narrate"),
    model: str | None = typer.Option(
        None,
        "--model",
        "-m",
        help="Claude model ID (default: resolved from env / settings.json)",
    ),
    max_tokens: int = typer.Option(
        32768,
        "--max-tokens",
        help="Maximum number of output tokens",
    ),
    no_stream: bool = typer.Option(False, "--no-stream", help="Disable streaming output"),
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
) -> None:
    """Generate a conversational description of a world using Claude."""
    _set_data_dir(data_dir)
    from rich.markdown import Markdown

    try:
        from dreamulator.narrator import narrate as generate_narration
    except ImportError as e:
        console.print(f"[red]Error: {e}[/red]")
        raise typer.Exit(code=1) from None

    console.print("[yellow]WARNING:[/yellow] 此命令将调用大语言模型 API，会消耗 token。")

    model_label = model or "auto"
    console.print(
        f"[cyan]Generating narration for '{world}'"
        + (f" branch '{branch}'" if branch else "")
        + f" using model={model_label}, max_tokens={max_tokens}...[/cyan]"
    )

    result = None
    if no_stream:
        # Non-streaming mode
        try:
            result = generate_narration(world, branch=branch, model=model, max_tokens=max_tokens)
        except FileNotFoundError as e:
            console.print(f"[red]{e}[/red]")
            raise typer.Exit(code=1) from None
        except ImportError as e:
            console.print(f"[red]{e}[/red]")
            raise typer.Exit(code=1) from None
        except RuntimeError as e:
            console.print(f"[red]{e}[/red]")
            raise typer.Exit(code=1) from None
        except Exception as e:
            console.print(f"[red]API error: {e}[/red]")
            raise typer.Exit(code=1) from None

        console.print()
        console.print(Markdown(result.text))
    else:
        # Streaming mode — print text as it arrives
        import sys
        from io import TextIOWrapper

        # Ensure UTF-8 output (Windows defaults to GBK)
        if isinstance(sys.stdout, TextIOWrapper):
            sys.stdout.reconfigure(encoding="utf-8")

        def on_text_delta(delta: str) -> None:
            sys.stdout.write(delta)
            sys.stdout.flush()

        try:
            sys.stdout.write("\n")
            result = generate_narration(
                world,
                branch=branch,
                model=model,
                max_tokens=max_tokens,
                stream_callback=on_text_delta,
            )
        except FileNotFoundError as e:
            console.print(f"[red]{e}[/red]")
            raise typer.Exit(code=1) from None
        except ImportError as e:
            console.print(f"[red]{e}[/red]")
            raise typer.Exit(code=1) from None
        except RuntimeError as e:
            console.print(f"[red]{e}[/red]")
            raise typer.Exit(code=1) from None
        except Exception as e:
            console.print(f"[red]API error: {e}[/red]")
            raise typer.Exit(code=1) from None

        sys.stdout.write("\n")

    # Print token usage statistics
    if result:
        console.print(
            f"\n[dim]Token 用量: input={result.input_tokens}, "
            f"output={result.output_tokens}, total={result.total_tokens}[/dim]"
        )


@app.command()
def validate(
    world: str = typer.Argument(help="World name"),
    branch: str | None = typer.Option(None, "--branch", "-b", help="Validate a specific branch"),
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
) -> None:
    """Validate a world's files against expected structure and schemas."""
    _set_data_dir(data_dir)
    mgr = WorldManager()
    try:
        errors = mgr.validate_world(world, branch)
    except FileNotFoundError:
        console.print(f"[red]World '{world}' not found[/red]")
        raise typer.Exit(code=1) from None

    if errors:
        console.print(f"[red]Validation failed with {len(errors)} error(s):[/red]")
        for err in errors:
            console.print(f"  [red]x[/red] {err}")
        raise typer.Exit(code=1) from None
    else:
        target = f"'{world}' branch '{branch}'" if branch else f"'{world}'"
        console.print(f"[green]√[/green] World {target} is valid")


@app.command()
def schema(
    output: Path = typer.Option(
        Path("schemas"),
        help="Output directory for JSON Schema files",
    ),
) -> None:
    """Generate JSON Schema files from Pydantic models."""
    from dreamulator.io.schema_gen import generate_schemas

    generated = generate_schemas(output)
    console.print(f"[green]Generated {len(generated)} schema(s) in {output}[/green]")
    for path in generated:
        console.print(f"  {path.name}")


@app.command()
def serve(
    host: str = typer.Option("127.0.0.1", help="Host to bind to"),
    port: int = typer.Option(8000, help="Port to listen on"),
    reload: bool = typer.Option(False, "--reload", help="Enable auto-reload for development"),
    open_browser: bool = typer.Option(False, "--open", help="Open browser on start"),
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
    packs_dir: Path | None = typer.Option(
        None, "--packs-dir", help="Region pack root (default: each world packs/ under the data dir)"
    ),
) -> None:
    """Start the server (API + frontend)."""
    _set_data_dir(data_dir)
    _set_packs_dir(packs_dir)
    import threading
    import webbrowser

    import uvicorn

    from dreamulator.api_routes.packs import _pack_roots
    from dreamulator.world_manager import _data_dir

    resolved = _data_dir()
    source = "[cyan]env[/cyan]" if os.environ.get("DREAMULATOR_DATA_DIR") else "[dim]default[/dim]"
    console.print(f"[dim]data dir: {resolved} ({source})[/dim]")
    packs_roots = _pack_roots()
    pack_source = (
        "[cyan]env[/cyan]" if os.environ.get("DREAMULATOR_PACKS_DIR") else "[dim]default[/dim]"
    )
    roots_text = ", ".join(str(p) for p in packs_roots) or "(none)"
    console.print(f"[dim]packs dirs: {roots_text} ({pack_source})[/dim]")

    url = f"http://{host}:{port}"
    console.print(f"[cyan]Starting dreamulator server at {url}[/cyan]")

    if open_browser:
        # Delay slightly so the server is ready when the browser opens
        threading.Timer(1.0, lambda: webbrowser.open(url)).start()

    uvicorn.run(
        "dreamulator.api:app",
        host=host,
        port=port,
        reload=reload,
    )


@app.command()
def delete(
    world: str = typer.Argument(help="World name"),
    branch: str | None = typer.Option(None, "--branch", "-b", help="Delete a branch instead"),
    yes: bool = typer.Option(False, "--yes", "-y", help="Skip confirmation prompt"),
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
) -> None:
    """Delete a world or branch."""
    _set_data_dir(data_dir)
    mgr = WorldManager()
    try:
        if branch is not None:
            from dreamulator.branch_manager import BranchManager

            world_dir = mgr.world_dir(world)
            branch_mgr = BranchManager(world_dir)
            if not yes:
                confirm = typer.confirm(f"Delete branch '{branch}' from '{world}'?")
                if not confirm:
                    raise typer.Abort()
            branch_mgr.delete_branch(branch)
            console.print(f"[green]Deleted branch '{branch}' from '{world}'[/green]")
        else:
            if not yes:
                confirm = typer.confirm(f"Delete world '{world}'? This cannot be undone")
                if not confirm:
                    raise typer.Abort()
            mgr.delete_world(world)
            console.print(f"[green]Deleted world '{world}'[/green]")
    except ValueError as error:
        console.print(f"[red]{error}[/red]")
        raise typer.Exit(code=1) from None
    except FileNotFoundError:
        console.print(f"[red]World '{world}' not found[/red]")
        raise typer.Exit(code=1) from None


# --- Branch subcommands ---


@branch_app.command("create")
def branch_create(
    world: str = typer.Argument(help="World name"),
    name: str = typer.Argument(help="Branch name"),
    at: str = typer.Option(..., "--at", help="Layer to fork at"),
    description: str = typer.Option("", "--description", "-d", help="Branch description"),
    climate_source: str = typer.Option(
        "engine",
        "--climate-source",
        help="engine (simulate climate) or gcm (pin climate to an imported GCM result; "
        "needs --at climate)",
    ),
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
) -> None:
    """Create a new branch at the specified layer."""
    _set_data_dir(data_dir)
    from pydantic import ValidationError

    from dreamulator.branch_manager import BranchManager
    from dreamulator.models.layers import Layer

    mgr = WorldManager()
    try:
        world_dir = mgr.world_dir(world)
    except FileNotFoundError:
        console.print(f"[red]World '{world}' not found[/red]")
        raise typer.Exit(code=1) from None

    try:
        fork_layer = Layer(at)
    except ValueError:
        valid = [L.value for L in Layer]
        console.print(f"[red]Unknown layer '{at}'. Valid layers: {valid}[/red]")
        raise typer.Exit(code=1) from None

    try:
        branch_mgr = BranchManager(world_dir)
        branch_dir = branch_mgr.create_branch(
            name, fork_layer, description=description, climate_source=climate_source
        )
        console.print(f"[green]Created branch '{name}' at layer '{at}' in {branch_dir}[/green]")
    except (FileExistsError, ValueError, ValidationError) as e:
        console.print(f"[red]Error: {e}[/red]")
        raise typer.Exit(code=1) from None


@branch_app.command("list")
def branch_list(
    world: str = typer.Argument(help="World name"),
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
) -> None:
    """List all branches for a world."""
    _set_data_dir(data_dir)
    from dreamulator.branch_manager import BranchManager

    mgr = WorldManager()
    try:
        world_dir = mgr.world_dir(world)
    except FileNotFoundError:
        console.print(f"[red]World '{world}' not found[/red]")
        raise typer.Exit(code=1) from None

    branch_mgr = BranchManager(world_dir)
    branches = branch_mgr.list_branches()

    if not branches:
        console.print(f"[dim]No branches found for '{world}'.[/dim]")
        return

    table = Table(title=f"Branches of {world}")
    table.add_column("Name", style="cyan")
    table.add_column("Fork Layer")
    table.add_column("Parent")
    table.add_column("Description")
    table.add_column("Tags")

    for b in branches:
        table.add_row(
            b.name,
            b.fork_layer.value if b.fork_layer else "[dim]-[/dim]",
            b.parent or "[dim]root[/dim]",
            b.description or "[dim]-[/dim]",
            ", ".join(b.tags) if b.tags else "[dim]-[/dim]",
        )

    console.print(table)


@branch_app.command("info")
def branch_info(
    world: str = typer.Argument(help="World name"),
    name: str = typer.Argument(help="Branch name"),
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
) -> None:
    """Show detailed information about a branch."""
    _set_data_dir(data_dir)
    from dreamulator.branch_manager import BranchManager
    from dreamulator.resolver import LayerResolver

    mgr = WorldManager()
    try:
        world_dir = mgr.world_dir(world)
    except FileNotFoundError:
        console.print(f"[red]World '{world}' not found[/red]")
        raise typer.Exit(code=1) from None

    try:
        branch_mgr = BranchManager(world_dir)
        metadata = branch_mgr.get_branch(name)
    except FileNotFoundError:
        console.print(f"[red]Branch '{name}' not found in '{world}'[/red]")
        raise typer.Exit(code=1) from None

    console.print(f"\n[bold cyan]{metadata.name}[/bold cyan] (branch of {world})")
    if metadata.description:
        console.print(f"  {metadata.description}")
    console.print()
    fork_val = metadata.fork_layer.value if metadata.fork_layer else "-"
    console.print(f"  Fork layer: [yellow]{fork_val}[/yellow]")
    console.print(f"  Parent: {metadata.parent or 'root world'}")
    console.print(f"  Created: {metadata.created.isoformat() if metadata.created else '-'}")
    if metadata.tags:
        console.print(f"  Tags: {', '.join(metadata.tags)}")

    # Show layer resolution
    resolver = LayerResolver(world_dir, name)
    layer_table = Table(title="Layer Sources")
    layer_table.add_column("Layer")
    layer_table.add_column("Source")
    layer_table.add_column("Input Dir")

    for layer, source in resolver.resolve_all_layers().items():
        input_str = str(source.input_dir) if source.input_dir else "[dim]-[/dim]"
        layer_table.add_row(layer.value, source.source, input_str)

    console.print(layer_table)


@branch_app.command("delete")
def branch_delete(
    world: str = typer.Argument(help="World name"),
    name: str = typer.Argument(help="Branch name"),
    yes: bool = typer.Option(False, "--yes", "-y", help="Skip confirmation prompt"),
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
) -> None:
    """Delete a branch."""
    _set_data_dir(data_dir)
    from dreamulator.branch_manager import BranchManager

    mgr = WorldManager()
    try:
        world_dir = mgr.world_dir(world)
    except FileNotFoundError:
        console.print(f"[red]World '{world}' not found[/red]")
        raise typer.Exit(code=1) from None

    try:
        branch_mgr = BranchManager(world_dir)
        if not yes:
            confirm = typer.confirm(f"Delete branch '{name}' from '{world}'?")
            if not confirm:
                raise typer.Abort()
        branch_mgr.delete_branch(name)
        console.print(f"[green]Deleted branch '{name}' from '{world}'[/green]")
    except ValueError as error:
        console.print(f"[red]{error}[/red]")
        raise typer.Exit(code=1) from None
    except FileNotFoundError:
        console.print(f"[red]Branch '{name}' not found[/red]")
        raise typer.Exit(code=1) from None


@branch_app.command("promote")
def branch_promote(
    world: str = typer.Argument(help="World name"),
    name: str = typer.Argument(help="Branch name"),
    new_name: str | None = typer.Option(
        None, "--as", help="New world name (defaults to branch name)"
    ),
    yes: bool = typer.Option(False, "--yes", "-y", help="Skip confirmation prompt"),
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
) -> None:
    """Promote a branch to a standalone world."""
    from yaml import YAMLError

    _set_data_dir(data_dir)
    from dreamulator.branch_manager import BranchManager
    from dreamulator.world_snapshot import snapshot_world_id

    mgr = WorldManager()
    try:
        world_dir = mgr.world_dir(snapshot_world_id(world))
        branch_mgr = BranchManager(world_dir)
        target = new_name or name
        if not yes:
            confirm = typer.confirm(f"Promote branch '{name}' to world '{target}'?")
            if not confirm:
                raise typer.Abort()
        new_dir = branch_mgr.promote_branch(name, new_name)
        console.print(f"[green]Promoted branch '{name}' to world at {new_dir}[/green]")
    except (OSError, ValueError, YAMLError) as error:
        typer.echo(f"Branch promotion failed: {error}", err=True)
        raise typer.Exit(code=1) from error


# --- Conlang subcommands ---


@conlang_app.command("evolve")
def conlang_evolve(
    world: str = typer.Argument(help="World name"),
    language: str = typer.Argument(help="Language ID (directory name under languages/)"),
    generations: int = typer.Option(5, "--generations", "-g", help="Number of generations"),
    seed: int | None = typer.Option(None, help="Override RNG seed"),
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
) -> None:
    """Run SCA sound change on a language's lexicon."""
    _set_data_dir(data_dir)
    from conlang.phonology.sca import SCAEngine

    mgr = WorldManager()
    try:
        world_dir = mgr.world_dir(world)
    except FileNotFoundError:
        console.print(f"[red]World '{world}' not found[/red]")
        raise typer.Exit(code=1) from None

    lang_dir = world_dir / "layers" / "civilization" / "input" / "languages" / language
    rules_file = lang_dir / "sca_rules.sca"
    lexicon_file = lang_dir / "lexicon.yaml"

    if not rules_file.exists():
        console.print(f"[red]SCA rules file not found: {rules_file}[/red]")
        raise typer.Exit(code=1) from None
    if not lexicon_file.exists():
        console.print(f"[red]Lexicon file not found: {lexicon_file}[/red]")
        raise typer.Exit(code=1) from None

    engine = SCAEngine(seed=seed)
    engine.load_rules_file(rules_file)
    engine.load_lexicon_file(lexicon_file)

    console.print(
        f"[cyan]Evolving language '{language}' in '{world}' "
        f"for {generations} generation(s)...[/cyan]"
    )

    history = engine.simulate_generations(generations)

    table = Table(title=f"Sound Change: {language}")
    table.add_column("Proto", style="cyan")
    for gen in range(generations + 1):
        table.add_column(f"Gen {gen}")

    for proto, forms in history.items():
        table.add_row(proto, *forms)

    console.print(table)


@conlang_app.command("tokenize")
def conlang_tokenize(
    word: str = typer.Argument(help="ASCIIPA word to tokenize"),
) -> None:
    """Show the token breakdown of an ASCIIPA word."""
    from conlang.phonology.asciipa import ASCIIPATokenizer

    tokenizer = ASCIIPATokenizer()
    tokens = tokenizer.tokenize(word)
    console.print(f"[cyan]ASCIIPA:[/cyan] {word}")
    console.print(f"[cyan]Tokens ({len(tokens)}):[/cyan]")
    for tok in tokens:
        console.print(f"  {tok.raw!r}  base={tok.base!r}  mods={tok.modifiers}")


# --- Terrain subcommands ---


def _load_terrain_config(
    world_dir: Path,
    planet: str | None,
    branch: str | None,
    config_path: Path | None,
) -> tuple[TerrainPipelineConfig, str, Path]:
    """Load terrain pipeline config from YAML or planet data.

    Returns (TerrainPipelineConfig, planet_id, output_dir).
    """
    import yaml as _yaml

    from dreamulator.io.loader import load_world
    from dreamulator.map.pipeline_types import TerrainPipelineConfig
    from dreamulator.resolver import LayerResolver

    resolver = LayerResolver(world_dir, branch)

    planets_path = resolver.find_input_file("geological", "planets.yaml")
    data = _yaml.safe_load(planets_path.read_text(encoding="utf-8")) if planets_path else {}
    bodies = (data or {}).get("planets") or [
        body for body in (data or {}).get("bodies", []) if body.get("type") == "planet"
    ]
    planet_id = planet or (bodies[0]["id"] if bodies else "earth")

    # Load config
    # An explicit file takes precedence over the branch-aware layer input.
    terrain_cfg_path = (
        config_path
        if config_path and config_path.exists()
        else resolver.find_input_file("geological", "terrain_config.yaml")
    )
    if terrain_cfg_path is not None:
        cfg = TerrainPipelineConfig.from_yaml(
            terrain_cfg_path, world_seed=load_world(world_dir).seed.seed
        )
    else:
        cfg = TerrainPipelineConfig()
        for body in bodies:
            if body.get("id") == planet_id:
                cfg = TerrainPipelineConfig.from_planet_config(body)
                break

    # Authored geography (continent anchoring) — same lookup as the geological
    # engine (engine/geological.py).  Without this `build --only geological`
    # silently ignores geography.yaml and falls back to random per-plate continents,
    # losing all named landmasses (regression of 2026-08-06).
    from dreamulator.map.geography import load_geography_spec

    cfg.geography = load_geography_spec(resolver.find_input_file("geological", "geography.yaml"))

    # Determine output directory — the canonical map registry (world maps/),
    # the same location the geological engine and MapManager read/write.
    # (Previously the legacy layers/geological/input/maps/, which the
    # frontend/API never consulted, so generated maps appeared to vanish.)
    if branch:
        output_dir = world_dir / "branches" / branch / "maps" / planet_id
    else:
        output_dir = world_dir / "maps" / planet_id

    return cfg, planet_id, output_dir


def _load_geography_raster(world_dir: Path, branch: str | None) -> np.ndarray | None:
    """Load the optional dense bias raster (geography_raster.png), if present."""
    from dreamulator.map.geography import load_geography_raster
    from dreamulator.resolver import LayerResolver

    path = LayerResolver(world_dir, branch).find_input_file("geological", "geography_raster.png")
    return load_geography_raster(path) if path else None


# terrain_generate removed (v0.25+): use `dreamulator build <world> --only geological`
# instead. The terrain subcommand group is now purely for inspection/export utilities.
# See docs/design/roadmap.md §七 (P2 "CLI 精简").


def _save_benchmark(
    result: object,  # TerrainPipelineResult
    config: object,  # TerrainPipelineConfig
    output_dir: Path,
) -> None:
    """Save a benchmark.json for regression testing."""
    import json

    import numpy as np

    # Collect elevation stats from mesh cells (same source as validate uses)
    mesh = getattr(result, "mesh", None)
    elev_stats = {}
    if mesh is not None:
        elevs = np.array([c.elevation for c in mesh.cells])
        sea = 0.0
        elev_stats = {
            "min_m": float(np.min(elevs)),
            "max_m": float(np.max(elevs)),
            "mean_m": round(float(np.mean(elevs)), 1),
            "land_pct": round(float(np.sum(elevs > sea) / elevs.size * 100), 1),
        }

    # Collect plate stats
    plates = getattr(result, "plates", [])
    plate_sizes = sorted([len(p.cell_ids) for p in plates], reverse=True)

    benchmark = {
        "seed": getattr(config, "seed", 0),
        "num_nodes": getattr(config, "num_nodes", 0),
        "num_plates": len(plates),
        "terrain_algorithm": getattr(config, "terrain_algorithm", ""),
        "tectonic_algorithm": getattr(config, "tectonic_algorithm", ""),
        "tectonic_steps": getattr(config, "tectonic_steps", 0),
        "elevation": elev_stats,
        "plate_sizes": plate_sizes,
        "stages_completed": getattr(result, "stages_completed", []),
        "elapsed_seconds": round(getattr(result, "elapsed_seconds", 0.0), 1),
    }

    bench_path = output_dir / "benchmark.json"
    bench_path.write_text(
        json.dumps(benchmark, indent=2, ensure_ascii=False),
        encoding="utf-8",
    )
    console.print(f"  [dim]Benchmark saved: {bench_path.name}[/dim]")


def _save_command_record(
    output_dir: Path,
    argv: list[str],
    *,
    world: str,
    planet_id: str,
    branch: str | None,
    data_dir: Path | None,
) -> None:
    """Save a small JSON recording the exact CLI command for reproducibility."""
    import json
    from datetime import datetime

    # Reconstruct a portable command (strip venv prefix)
    cmd_parts = []
    skip = True
    for a in argv:
        if skip and (
            "dreamulator" in a or a.endswith("/dreamulator") or a.endswith("\\dreamulator")
        ):
            cmd_parts.append("dreamulator")
            skip = False
        elif not skip:
            cmd_parts.append(a)
        elif a == "terrain":
            cmd_parts.append(a)
            skip = False
    record = {
        "generated_at": datetime.now(UTC).isoformat(),
        "world": world,
        "planet": planet_id,
        "branch": branch,
        "data_dir": str(data_dir.resolve()) if data_dir else "(default)",
        "command": " ".join(cmd_parts) if cmd_parts else " ".join(argv),
    }
    path = output_dir / "generation_command.json"
    path.write_text(json.dumps(record, indent=2, ensure_ascii=False), encoding="utf-8")
    console.print(f"  [dim]Command saved: {path.name}[/dim]")


@terrain_app.command("validate")
def terrain_validate(
    world: str = typer.Argument(help="World name"),
    planet: str | None = typer.Option(None, "--planet", "-p", help="Planet ID"),
    branch: str | None = typer.Option(None, "--branch", "-b", help="Branch name"),
    reference: Path | None = typer.Option(
        None,
        "--reference",
        help="Path to reference benchmark.json (auto-detect if omitted)",
    ),
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
) -> None:
    """Validate terrain output against a benchmark reference.

    Re-generates terrain with the parameters from the reference benchmark,
    then compares elevation stats and plate distribution.  Exits non-zero
    if the deviation exceeds tolerance.
    """
    import json

    _set_data_dir(data_dir)

    # Auto-detect reference benchmark
    if reference is None:
        mgr = WorldManager()
        try:
            world_dir = mgr.world_dir(world)
        except FileNotFoundError:
            console.print(f"[red]World '{world}' not found[/red]")
            raise typer.Exit(code=1) from None
        cfg, planet_id, output_dir = _load_terrain_config(world_dir, planet, branch, None)
        bench_path = output_dir / "benchmark.json"
    else:
        bench_path = reference

    if not bench_path.exists():
        console.print(
            f"[red]No benchmark found at {bench_path}[/red]\n"
            f"  Run [cyan]dreamulator build {world} --only geological[/cyan] first."
        )
        raise typer.Exit(code=1) from None

    ref = json.loads(bench_path.read_text(encoding="utf-8"))

    # Re-generate with same params
    from dreamulator.map.pipeline_types import TerrainPipelineConfig
    from dreamulator.map.terrain_pipeline import run_terrain_pipeline

    cfg = TerrainPipelineConfig(
        seed=ref["seed"],
        num_nodes=ref["num_nodes"],
        num_plates=ref["num_plates"],
        terrain_algorithm=ref.get("terrain_algorithm", "cortial2019_asymmetric"),
        tectonic_algorithm=ref.get("tectonic_algorithm", ""),
        tectonic_steps=ref.get("tectonic_steps", 0),
    )

    console.print(f"Validating against [cyan]{bench_path.name}[/cyan]...")
    console.print(f"  seed={cfg.seed}, nodes={cfg.num_nodes}, plates={cfg.num_plates}")

    result = run_terrain_pipeline(
        cfg,
        output_dir=None,
        stages=["mesh", "plates", "tectonics", "boundaries", "terrain"],
        geography_raster=_load_geography_raster(world_dir, branch),
    )

    # Compare — read from mesh cells (no export needed)
    import numpy as np

    if result.mesh is None:
        console.print("[red]Pipeline produced no mesh[/red]")
        raise typer.Exit(code=1) from None

    elevs = np.array([c.elevation for c in result.mesh.cells])
    cur = {
        "min_m": float(np.min(elevs)),
        "max_m": float(np.max(elevs)),
        "mean_m": float(np.mean(elevs)),
        "land_pct": round(float(np.sum(elevs > 0) / elevs.size * 100), 1),
    }
    ref_elev = ref.get("elevation", {})
    cur_plates = sorted(
        [len(p.cell_ids) for p in getattr(result, "plates", [])],
        reverse=True,
    )
    ref_plates = ref.get("plate_sizes", [])

    def _delta(label: str, ref_val: float, cur_val: float, tol_pct: float) -> bool:
        delta = abs(cur_val - ref_val) / max(abs(ref_val), 1.0) * 100
        ok = delta <= tol_pct
        status = "[green]OK[/green]" if ok else "[red]FAIL[/red]"
        console.print(f"  {status} {label}: ref={ref_val:.1f} cur={cur_val:.1f} ({delta:+.1f}%)")
        return ok

    all_ok = True
    all_ok &= _delta("elev_min", ref_elev.get("min_m", 0), cur["min_m"], 15)
    all_ok &= _delta("elev_max", ref_elev.get("max_m", 0), cur["max_m"], 15)
    all_ok &= _delta("elev_mean", ref_elev.get("mean_m", 0), cur["mean_m"], 10)
    all_ok &= _delta("land_pct", ref_elev.get("land_pct", 0), cur["land_pct"], 20)

    if len(cur_plates) == len(ref_plates):
        for i, (rc, cc) in enumerate(zip(ref_plates, cur_plates, strict=True)):
            delta = abs(cc - rc) / max(rc, 1) * 100
            if delta > 30:
                all_ok = False
                console.print(
                    f"  [red]FAIL[/red] plate_{i:02d} size: ref={rc} cur={cc} ({delta:+.0f}%)"
                )
        console.print(f"  Plate sizes: ref={ref_plates[:5]}..., cur={cur_plates[:5]}...")
    else:
        console.print(f"  [red]FAIL[/red] plate count: ref={len(ref_plates)} cur={len(cur_plates)}")
        all_ok = False

    if all_ok:
        console.print("\n[bold green]Validation passed[/bold green]")
    else:
        console.print("\n[bold red]Validation failed — see details above[/bold red]")
        raise typer.Exit(code=1) from None


@terrain_app.command("open")
def terrain_open(
    world: str = typer.Argument(help="World name"),
    planet: str | None = typer.Option(None, "--planet", "-p", help="Planet ID"),
    branch: str | None = typer.Option(None, "--branch", "-b", help="Branch name"),
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
) -> None:
    """Open the terrain output directory in the file explorer."""
    import subprocess

    _set_data_dir(data_dir)
    mgr = WorldManager()
    try:
        world_dir = mgr.world_dir(world)
    except FileNotFoundError:
        console.print(f"[red]World '{world}' not found[/red]")
        raise typer.Exit(code=1) from None

    cfg, planet_id, output_dir = _load_terrain_config(world_dir, planet, branch, None)

    if not output_dir.exists():
        console.print("[yellow]Output directory does not exist yet.[/yellow]")
        console.print(f"  Run [cyan]dreamulator build {world} --only geological[/cyan] first.")
        raise typer.Exit(code=1) from None

    console.print(f"Opening [cyan]{output_dir}[/cyan]")
    if sys.platform == "win32":
        subprocess.run(["explorer", str(output_dir)])
    elif sys.platform == "darwin":
        subprocess.run(["open", str(output_dir)])
    else:
        subprocess.run(["xdg-open", str(output_dir)])


def _write_branch_readme(
    output_dir: Path,
    world: str,
    planet_id: str,
    branch: str | None,
) -> None:
    """Auto-generate a README in the branch root explaining the layout."""
    p = output_dir
    # Walk up to the branch directory (contains branch.yaml)
    branch_root = None
    for _ in range(10):
        if (p / "branch.yaml").exists():
            branch_root = p
            break
        p = p.parent

    if branch_root is None:
        return

    readme = branch_root / "README.md"
    existing = ""
    if readme.exists():
        existing = readme.read_text(encoding="utf-8")

    # Only write if the terrain section isn't already there
    marker = "## 🗺️ Terrain Data"
    if marker in existing:
        return

    branch_name = branch or "main"

    new_section = f"""
{marker}

Terrain generation output for **{world}** · planet `{planet_id}` · branch `{branch_name}`.

```
{branch_root.name}/
└── maps/{planet_id}/
    ├── terrain/exchange.png     ← heightmap (16-bit PNG)
    ├── mesh/cvt_mesh.msgpack.gz ← simulation grid (gzip msgpack)
    ├── geology/plates.json      ← tectonic plate definitions
    ├── map.yaml                 ← pipeline parameters
    └── timeline/          ← time-evolution snapshots (when enabled)
```

### Quick access

```bash
# Open in file explorer
dreamulator terrain open {world} --planet {planet_id} --branch {branch_name}

# View info
dreamulator terrain info {world} --planet {planet_id} --branch {branch_name}
```
"""
    new_content = existing.rstrip() + "\n" + new_section
    readme.write_text(new_content, encoding="utf-8")
    logger = logging.getLogger("cli")
    logger.info("  Auto-generated README: %s", readme)


@terrain_app.command("info")
def terrain_info(
    world: str = typer.Argument(help="World name"),
    planet: str | None = typer.Option(None, "--planet", "-p", help="Planet ID"),
    branch: str | None = typer.Option(None, "--branch", "-b", help="Branch name"),
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
) -> None:
    """Show summary of generated terrain data."""
    import json

    _set_data_dir(data_dir)
    mgr = WorldManager()
    try:
        world_dir = mgr.world_dir(world)
    except FileNotFoundError:
        console.print(f"[red]World '{world}' not found[/red]")
        raise typer.Exit(code=1) from None

    from dreamulator.map.manager import MapManager

    planet_id = planet or "earth"

    # Same resolution order as the rest of the stack: branch maps → world
    # maps → legacy layer-based locations.
    map_dir = MapManager(world_dir, branch)._map_input_dir(planet_id)  # noqa: SLF001

    if map_dir is None:
        console.print(f"[yellow]No terrain data for planet '{planet_id}'[/yellow]")
        raise typer.Exit(code=1) from None

    # Read metadata from map.yaml (with fallback to legacy metadata.json)
    import yaml as _yaml_info

    map_yaml_file = map_dir / "map.yaml"
    meta: dict[str, Any] = {}
    if map_yaml_file.exists():
        with open(map_yaml_file, encoding="utf-8") as f:
            meta = _yaml_info.safe_load(f) or {}
    else:
        meta_file = map_dir / "metadata.json"
        if meta_file.exists():
            with open(meta_file, encoding="utf-8") as f:
                meta = json.load(f)

    if meta:
        console.print(f"[bold]Terrain Data: {world} / {planet_id}[/bold]")
        console.print(f"  Seed: {meta.get('voronoi_seed', meta.get('seed', 'N/A'))}")
        console.print(f"  Nodes: {meta.get('voronoi_num_cells', meta.get('num_nodes', 'N/A')):,}")
        console.print(f"  Plates: {meta.get('num_plates', 'N/A')}")
        console.print(f"  Pipeline: {meta.get('pipeline_version', 'unknown')}")
        elev_range = meta.get("elevation_range_m", [])
        if elev_range:
            console.print(f"  Elevation: [{elev_range[0]:.0f}, {elev_range[1]:.0f}] m")
        w = meta.get("width", "")
        h = meta.get("height", "")
        if w and h:
            console.print(f"  Resolution: {w}x{h}")
    else:
        console.print("[yellow]No map.yaml or metadata.json found[/yellow]")

    # List files
    table = Table(title="Output Files")
    table.add_column("File", style="cyan")
    table.add_column("Size", justify="right")

    import os

    for fname in sorted(os.listdir(map_dir)):
        size = os.path.getsize(map_dir / fname)
        if size > 1_000_000:
            size_str = f"{size / 1_000_000:.1f} MB"
        elif size > 1_000:
            size_str = f"{size / 1_000:.1f} KB"
        else:
            size_str = f"{size} B"
        table.add_row(fname, size_str)

    console.print(table)

    # ---- Land / sea ratio (from the mesh file) ----
    from dreamulator.map.export import find_mesh_file, load_surface_grid

    mesh_file = find_mesh_file(map_dir) if map_dir is not None else None
    if mesh_file is not None:
        console.print("[bold]Land / Sea Ratio[/bold]")
        mesh = load_surface_grid(mesh_file)
        cells = mesh.cells
        if cells:
            total = len(cells)
            from dreamulator.map.grid_columns import cell_column, cell_labels
            from dreamulator.map.water_bodies import resolve_land_mask

            elevs = cell_column(cells, "elevation")
            area = cell_column(cells, "area_km2")
            total_area = float(area.sum())
            land_area = float(area[resolve_land_mask(cells)].sum())
            continental_area = float(area[cell_labels(cells, "crust_type") == "continental"].sum())
            land_pct = land_area / total_area * 100
            crust_pct = continental_area / total_area * 100
            elev_min = min(elevs)
            elev_max = max(elevs)

            console.print(f"  Total cells:         {total:,}")
            console.print(f"  Total surface area:  {total_area:,.0f} km2")
            console.print(f"  Emergent land:       {land_area:,.0f} km2 ({land_pct:.1f}%)")
            console.print(
                f"  Ocean (<=0 m):       {total_area - land_area:,.0f} km2 ({100 - land_pct:.1f}%)"
            )
            console.print(f"  Continental crust:   {continental_area:,.0f} km2 ({crust_pct:.1f}%)")
            oceanic_area = total_area - continental_area
            console.print(
                f"  Oceanic crust:       {oceanic_area:,.0f} km2 ({100 - crust_pct:.1f}%)"
            )
            console.print(f"  Elevation range:     [{elev_min:.0f}, {elev_max:.0f}] m")

            # Quality metrics
            sea_level = 0.0
            peak_prominence = elev_max - sea_level
            abyss_depth = sea_level - elev_min
            console.print(f"  Peak prominence:     {peak_prominence:.0f} m above sea level")
            console.print(f"  Max ocean depth:     {abyss_depth:.0f} m below sea level")


@terrain_app.command("export")
def terrain_export(
    world: str = typer.Argument(help="World name"),
    planet: str | None = typer.Option(None, "--planet", "-p", help="Planet ID"),
    output: Path = typer.Option(Path("export/"), "--output", "-o", help="Output directory"),
    branch: str | None = typer.Option(None, "--branch", "-b", help="Branch name"),
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
) -> None:
    """Export terrain data to standard formats (PNG, JSON)."""
    import shutil

    _set_data_dir(data_dir)
    mgr = WorldManager()
    try:
        world_dir = mgr.world_dir(world)
    except FileNotFoundError:
        console.print(f"[red]World '{world}' not found[/red]")
        raise typer.Exit(code=1) from None

    from dreamulator.map.manager import MapManager

    planet_id = planet or "earth"

    # Same resolution order as the rest of the stack: branch maps → world
    # maps → legacy layer-based locations.
    map_dir = MapManager(world_dir, branch)._map_input_dir(planet_id)  # noqa: SLF001

    if map_dir is None:
        console.print(f"[red]No terrain data for planet '{planet_id}'[/red]")
        console.print("Run 'dreamulator build <world> --only geological' first.")
        raise typer.Exit(code=1) from None

    # Copy all files to output directory
    output.mkdir(parents=True, exist_ok=True)
    for f in map_dir.iterdir():
        if f.is_file():
            shutil.copy2(f, output / f.name)

    console.print(f"[green]Exported terrain data to {output}[/green]")
    for f in sorted(output.iterdir()):
        console.print(f"  {f.name}")


# Terrain inspection and data export now belong to the `map` group; registering
# the same callbacks there keeps one implementation for both paths.
for _name, _command in (
    ("info", terrain_info),
    ("export", terrain_export),
    ("validate", terrain_validate),
    ("open", terrain_open),
):
    map_app.command(_name)(_command)


if __name__ == "__main__":
    app()
