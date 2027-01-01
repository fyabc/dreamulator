"""CLI commands for city block plans (G4 phase 2 M1)."""

from __future__ import annotations

import json
from typing import Annotated, TypeVar

import typer
from rich.console import Console

from dreamulator.world_manager import WorldManager

city_app = typer.Typer(
    help="City block plans: use a settlement and its registered joint 30m window.",
    no_args_is_help=True,
)
console = Console()
_T = TypeVar("_T")


def _resolve_planet_dir(
    world_dir: object,
    planet: str | None,
    branch: str | None,
) -> object:
    from pathlib import Path

    base = Path(str(world_dir))
    maps_dir = base / "branches" / branch / "maps" if branch else base / "maps"
    if not maps_dir.is_dir():
        raise FileNotFoundError(f"Maps directory not found: {maps_dir}")
    if planet is not None:
        target = maps_dir / planet
        if not target.is_dir():
            raise FileNotFoundError(f"Planet directory not found: {target}")
        return target
    candidates = sorted(p for p in maps_dir.iterdir() if p.is_dir())
    if not candidates:
        raise FileNotFoundError(f"No planet maps found under {maps_dir}")
    return candidates[0]


@city_app.command("build")
def city_build(
    world: Annotated[str, typer.Argument(help="World name.")],
    settlement: Annotated[
        str, typer.Option("--settlement", help="Settlement ID from settlements.json.")
    ],
    profile: Annotated[
        str,
        typer.Option(
            "--profile",
            help="城市生成 profile（必填）：内置名（voronoi / planned_grid）或 YAML 文件路径。",
        ),
    ],
    window: Annotated[
        str | None, typer.Option("--window", help="Registered joint 30m window SHA-256.")
    ] = None,
    local_preview: Annotated[bool, typer.Option("--local-preview")] = False,
) -> None:
    """Generate a city plan with matching fine water, or explicitly request a local preview."""
    from pathlib import Path

    from dreamulator.build_origin import check_write
    from dreamulator.city.plan import build_city_plan, write_city_plan
    from dreamulator.city_profile import (
        describe_city_build_profile,
        load_city_build_profile,
        resolve_city_profile_path,
    )
    from dreamulator.entity_ids import entity_url_key
    from dreamulator.resolver import LayerResolver

    try:
        loaded = load_city_build_profile(profile)
        cfg = loaded.profile
        world_manager = WorldManager(resolve_city_profile_path(cfg.data_dir, loaded))
        world_dir = world_manager.world_dir(world)
        planet_dir = _resolve_planet_dir(world_dir, cfg.planet, cfg.branch)
        check_write(world_dir, cfg.branch, "city")
        resolver = LayerResolver(world_dir, cfg.branch)
        derived_dir = resolver.find_derived_dir("civilization")
        if derived_dir is None:
            raise FileNotFoundError(
                "Civilization derived directory not found; build the civilization layer first."
            )
        settlement_path = derived_dir / "settlements.json"
        if not settlement_path.is_file():
            raise FileNotFoundError(f"settlements.json not found: {settlement_path}")
        document = json.loads(settlement_path.read_text(encoding="utf-8"))
        if window is not None:
            source_planet = (document.get("planet") or {}).get("id")
            if source_planet and source_planet != Path(str(planet_dir)).name:
                raise ValueError("Settlement catalog and city window belong to different planets")
        records = {
            str(item.get("id")): item
            for item in document.get("settlements", [])
            if isinstance(item, dict)
        }
        record = records.get(settlement)
        if record is None:
            raise ValueError(f"Settlement '{settlement}' not found in {settlement_path}")
        settlement_list = [
            item for item in document.get("settlements", []) if isinstance(item, dict)
        ]
        # Gate bearings follow actual land connections when a network exists.
        key = (document.get("grid") or {}).get("network_key")
        if key:
            roads = json.loads((derived_dir / "roads.json").read_bytes())
            if not roads or roads.get("key") != key:
                raise ValueError("Rebuild civilization before planning this city")
            destinations = {
                route["to"] if route["from"] == settlement else route["from"]
                for route in roads["routes"]
                if settlement in (route["from"], route["to"])
            }
            settlement_list = [r for r in settlement_list if r["id"] in destinations]
        plan = build_city_plan(
            Path(str(planet_dir)),
            record,
            local_preview=local_preview,
            window=window,
            style_name=cfg.style,
            seed=cfg.seed,
            tier_id=cfg.tier_id,
            planet_id=cfg.planet or Path(str(planet_dir)).name,
            world=world,
            river_min_q_m3s=cfg.river_min_q_m3s,
            settlements=settlement_list,
            rural_transition=cfg.rural_transition,
            water_influence=cfg.water_influence,
            commercial_share=cfg.commercial_share,
            public_share=cfg.public_share,
            industrial_share=cfg.industrial_share,
            port_industrial_share=cfg.port_industrial_share,
            park_share=cfg.park_share,
            plaza_share=cfg.plaza_share,
            municipal_share=cfg.municipal_share,
        )
        if not local_preview and not plan["checks"]["passed"]:
            raise ValueError(f"City geometry checks failed: {plan['checks']['violations']}")
        profile_output = resolve_city_profile_path(cfg.output, loaded)
        # An inherited settlement catalog is read-only for the child.
        scope = resolver.iter_scope_dirs()[0]
        destination = scope / "layers" / "civilization" / "derived" / "cities"
        if cfg.branch and not profile_output and derived_dir != destination.parent:
            raise ValueError("Build civilization in this branch before saving a city here")
        if local_preview:
            destination = destination / "local-preview"
            console.print("[yellow]Local hydrology preview; not authoritative.[/yellow]")
        out_path = profile_output or destination / f"{entity_url_key(settlement)}.json"
        check_write(world_dir, cfg.branch, "city")
        write_city_plan(out_path, plan)
    except (OSError, ValueError) as exc:
        console.print(f"[red]Error:[/red] {exc}")
        raise typer.Exit(code=1) from exc
    console.print(f"[dim]City profile: {describe_city_build_profile(loaded)}[/dim]")
    anchor = plan["anchor"]
    checks = plan["checks"]
    console.print(
        f"City plan {plan['settlement_id']} ({plan['recipe']['style']}, seed={cfg.seed}): "
        f"anchor {anchor['lat']:.4f}°N {anchor['lon']:.4f}°E "
        f"(moved {anchor['moved_m']} m, {anchor['water_kind']} "
        f"{anchor['distance_to_water_m']} m) | "
        f"blocks={checks['block_count']} parcels={checks['parcel_count']} "
        f"buildings={checks['building_count']} rivers={checks['river_count']} "
        f"-> [bold]{out_path}[/bold]"
    )


@city_app.command("render")
def city_render(
    ctx: typer.Context,
    plan_path: Annotated[str, typer.Argument(help="City plan JSON path (city-plan-v1).")],
    output: Annotated[
        str | None,
        typer.Option(
            "-o", "--output", help="Output image path (.png or .svg); default next to plan."
        ),
    ] = None,
    profile: Annotated[
        str | None,
        typer.Option(
            "--profile",
            help="渲染 profile：内置名（zh_plan / zh_topo / zh_street / osm）或 YAML 文件路径。",
        ),
    ] = None,
    style: Annotated[
        str,
        typer.Option("--style", help="地图样式：zh_plan | zh_topo | zh_street | osm。"),
    ] = "zh_plan",
    dpi: Annotated[int, typer.Option("--dpi", help="PNG resolution (dots per inch).")] = 200,
    svg: Annotated[bool, typer.Option("--svg", help="Also write an SVG next to the PNG.")] = False,
    title: Annotated[str | None, typer.Option("--title", help="Override the map title.")] = None,
    hillshade: Annotated[
        bool,
        typer.Option(
            "--hillshade",
            help="叠加 30 米瓦片山体阴影地形底图（默认关闭；需要世界与瓦片）。",
        ),
    ] = False,
    exit_labels: Annotated[
        bool,
        typer.Option(
            "--exit-labels/--no-exit-labels",
            help="在地图边界标注通向图外的主干道去向（默认开启）。",
        ),
    ] = True,
    block_outlines: Annotated[
        bool,
        typer.Option(
            "--block-outlines/--no-block-outlines",
            help="绘制街块轮廓线（默认关闭；开启后描出街块深色外边界）。",
        ),
    ] = False,
    road_level: Annotated[
        str | None,
        typer.Option(
            "--road-level",
            help="最低显示道路等级：street（街道，全部道路）、collector（次干路及以上，默认）、main（仅主干路）。",
        ),
    ] = None,
    world: Annotated[
        str | None,
        typer.Option("--world", help="World name for optional terrain/water basemap."),
    ] = None,
    planet: Annotated[
        str | None, typer.Option("--planet", help="Planet ID for optional terrain/water basemap.")
    ] = None,
    branch: Annotated[
        str | None, typer.Option("--branch", help="Branch name for optional terrain/water basemap.")
    ] = None,
    data_dir: Annotated[
        str | None,
        typer.Option("--data-dir", help="Override worlds directory for optional basemap."),
    ] = None,
) -> None:
    """Export a formal city plan map (PNG and/or SVG) from a generated plan JSON."""
    from pathlib import Path

    from dreamulator.city.render import load_plan, render_city_map
    from dreamulator.render_profile import (
        CityRenderProfile,
        describe_profile,
        load_city_profile,
        resolve_profile_path,
    )

    def _provided(name: str) -> bool:
        source = ctx.get_parameter_source(name)
        return source is not None and source.name == "COMMANDLINE"

    def _pick(name: str, cli_value: _T, profile_value: _T) -> _T:
        return cli_value if _provided(name) else profile_value

    try:
        loaded = load_city_profile(profile)
        cfg = loaded.profile if loaded is not None else CityRenderProfile()
        eff_style = _pick("style", style, cfg.style)
        eff_dpi = _pick("dpi", dpi, cfg.dpi)
        eff_svg = _pick("svg", svg, cfg.svg)
        eff_title = _pick("title", title, cfg.title)
        eff_hillshade = _pick("hillshade", hillshade, cfg.hillshade)
        eff_exit_labels = _pick("exit_labels", exit_labels, cfg.exit_labels)
        eff_block_outlines = _pick("block_outlines", block_outlines, cfg.block_outlines)
        eff_road_level = (
            road_level if _provided("road_level") and road_level is not None else cfg.road_level
        )
        eff_world = _pick("world", world, cfg.world)
        eff_planet = _pick("planet", planet, cfg.planet)
        eff_branch = _pick("branch", branch, cfg.branch)
        eff_output = (
            (Path(output) if output else None)
            if _provided("output")
            else resolve_profile_path(cfg.output, loaded)
        )
        eff_data_dir = (
            (Path(data_dir) if data_dir else None)
            if _provided("data_dir")
            else resolve_profile_path(cfg.data_dir, loaded)
        )
        plan_file = Path(plan_path)
        plan = load_plan(plan_file)
        out_path = eff_output if eff_output is not None else plan_file.with_suffix(".png")
        written = render_city_map(
            plan,
            out_path,
            style=eff_style,
            dpi=eff_dpi,
            also_svg=eff_svg,
            title=eff_title,
            hillshade=eff_hillshade,
            exit_labels=eff_exit_labels,
            block_outlines=eff_block_outlines,
            road_level=eff_road_level,
            world=eff_world,
            planet=eff_planet,
            branch=eff_branch,
            data_dir=eff_data_dir,
        )
    except (FileNotFoundError, ValueError, RuntimeError) as exc:
        console.print(f"[red]Error:[/red] {exc}")
        raise typer.Exit(code=1) from exc
    if loaded is not None:
        console.print(f"[dim]Render profile: {describe_profile(loaded)}[/dim]")
    console.print("City map written to " + ", ".join(f"[bold]{path}[/bold]" for path in written))
