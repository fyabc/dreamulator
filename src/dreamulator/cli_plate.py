"""CLI for plate-boundary inference from a global heightmap."""

from __future__ import annotations

import os
from pathlib import Path

import typer
from rich.console import Console

console = Console()

_MAX_BYTES = 64 * 1024 * 1024
_MAX_WIDTH = 4096
_MAX_HEIGHT = 2048


def plates_command(
    heightmap: Path = typer.Argument(
        ..., exists=True, dir_okay=False, readable=True, help="Global 2:1 heightmap"
    ),
    output: Path | None = typer.Option(
        None,
        "--output",
        "-o",
        help="Artifact directory (default: $DREAMULATOR_EXPORT_DIR/plates/<stem>)",
    ),
    mapping_mode: str = typer.Option(
        "range", "--mapping", help="Elevation mapping: range | threshold | metres"
    ),
    mapping_file: Path | None = typer.Option(
        None, "--mapping-file", help="ElevationMapping YAML; overrides mapping flags"
    ),
    min_m: float = typer.Option(-11000.0, "--min-m", help="range: metres at value 0"),
    max_m: float = typer.Option(9000.0, "--max-m", help="range/threshold: metres at full scale"),
    sea_level: float = typer.Option(0.0, "--sea-level", help="threshold: sea fraction boundary"),
    sea_level_m: float = typer.Option(0.0, "--sea-level-m", help="range/metres: land threshold"),
    curve: str = typer.Option("linear", "--curve", help="threshold curve: linear | gamma"),
    gamma: float = typer.Option(1.0, "--gamma", help="threshold gamma exponent"),
    seafloor_m: float = typer.Option(-3800.0, "--seafloor-m", help="threshold assumed sea floor"),
    ocean_mode: str = typer.Option("auto", "--ocean-mode", help="auto | full | backfill"),
    cells: int = typer.Option(200_000, "--cells", help="Base CVT mesh cell count"),
    mesh: Path | None = typer.Option(
        None, "--mesh", help="Reuse a plate-mesh npz or cvt_mesh.msgpack.gz"
    ),
    seed: int = typer.Option(42, "--seed", help="Mesh seed"),
    lloyd_iterations: int = typer.Option(8, "--lloyd-iterations", help="Mesh Lloyd iterations"),
    radius_km: float = typer.Option(6371.0, "--radius-km", help="Planet radius for the mesh"),
    init_regions: int = typer.Option(2500, "--init-regions", help="Initial watershed regions"),
    boundary_threshold: float = typer.Option(
        0.58, "--boundary-threshold", help="Significance stop confidence"
    ),
    max_plate_share: float = typer.Option(
        0.40, "--max-plate-share", help="Maximum share of one plate"
    ),
    geojson: bool = typer.Option(False, "--geojson", help="Also write boundary GeoJSON"),
    force: bool = typer.Option(False, "--force", help="Allow an existing output directory"),
) -> None:
    """Infer plate boundaries from a global equirectangular heightmap."""

    if mapping_mode not in ("range", "threshold", "metres"):
        console.print("[red]--mapping must be range, threshold, or metres[/red]")
        raise typer.Exit(code=2)
    if ocean_mode not in ("auto", "full", "backfill"):
        console.print("[red]--ocean-mode must be auto, full, or backfill[/red]")
        raise typer.Exit(code=2)
    if heightmap.stat().st_size > _MAX_BYTES:
        console.print(f"[red]{heightmap.name} is larger than 64 MiB[/red]")
        raise typer.Exit(code=2)

    try:
        from PIL import Image

        with Image.open(heightmap) as image:
            width, height = image.size
    except Exception as exc:  # noqa: BLE001 - user-facing image validation
        console.print(f"[red]cannot read heightmap: {exc}[/red]")
        raise typer.Exit(code=2) from None
    if width != 2 * height:
        console.print(
            f"[red]heightmap is {width}x{height}; a global map must be 2:1 (e.g. 4096x2048)[/red]"
        )
        raise typer.Exit(code=2)
    if width > _MAX_WIDTH or height > _MAX_HEIGHT:
        console.print(
            f"[red]heightmap is {width}x{height}; maximum is {_MAX_WIDTH}x{_MAX_HEIGHT}[/red]"
        )
        raise typer.Exit(code=2)

    out = output or (
        Path(os.environ.get("DREAMULATOR_EXPORT_DIR", "exports")) / "plates" / heightmap.stem
    )
    if out.exists() and any(out.iterdir()) and not force:
        console.print(f"[red]{out} already exists; pass --force to overwrite[/red]")
        raise typer.Exit(code=2)

    from dreamulator.map.models import ElevationMapping

    try:
        if mapping_file is not None:
            import yaml

            mapping = ElevationMapping.model_validate(
                yaml.safe_load(mapping_file.read_text(encoding="utf-8"))
            )
            mapping_source = str(mapping_file)
        else:
            mapping_source = "flags"
            sibling = heightmap.with_name("map.yaml")
            defaults = (
                mapping_mode == "range"
                and min_m == -11000.0
                and max_m == 9000.0
                and sea_level_m == 0.0
                and sea_level == 0.0
                and curve == "linear"
                and gamma == 1.0
                and seafloor_m == -3800.0
            )
            if sibling.exists() and defaults:
                import yaml

                meta = yaml.safe_load(sibling.read_text(encoding="utf-8")) or {}
                if all(k in meta for k in ("elevation_min_m", "elevation_max_m")):
                    mapping = ElevationMapping(
                        mode="range",
                        min_m=float(meta["elevation_min_m"]),
                        max_m=float(meta["elevation_max_m"]),
                        sea_level_m=float(meta.get("sea_level_m", 0.0)),
                    )
                    mapping_source = str(sibling)
                else:
                    mapping = ElevationMapping(
                        mode=mapping_mode,
                        min_m=min_m,
                        max_m=max_m,
                        sea_level=sea_level,
                        sea_level_m=sea_level_m,
                        curve=curve,
                        gamma=gamma,
                        seafloor_m=seafloor_m,
                    )
            else:
                mapping = ElevationMapping(
                    mode=mapping_mode,
                    min_m=min_m,
                    max_m=max_m,
                    sea_level=sea_level,
                    sea_level_m=sea_level_m,
                    curve=curve,
                    gamma=gamma,
                    seafloor_m=seafloor_m,
                )
    except Exception as exc:  # noqa: BLE001 - user-facing mapping validation
        console.print(f"[red]invalid elevation mapping: {exc}[/red]")
        raise typer.Exit(code=2) from None
    if mapping_source != "flags":
        console.print(f"[dim]mapping: {mapping_source}[/dim]")

    from dreamulator.map.plate_inference import (
        SegmentationParams,
        infer_plates_from_heightmap,
        write_artifacts,
    )

    params = SegmentationParams(
        init_regions=init_regions,
        stop_confidence=boundary_threshold,
        max_plate_share=max_plate_share,
    )
    try:
        result = infer_plates_from_heightmap(
            heightmap.read_bytes(),
            filename=heightmap.name,
            mapping=mapping,
            ocean_mode=ocean_mode,
            cells=cells,
            mesh_path=mesh,
            seed=seed,
            lloyd_iterations=lloyd_iterations,
            radius_km=radius_km,
            params=params,
            progress=lambda message: console.print(f"[dim]{message}…[/dim]"),
        )
        written = write_artifacts(result, out, geojson=geojson)
    except ImportError as exc:
        console.print(f"[red]{exc}[/red]")
        raise typer.Exit(code=2) from None
    except MemoryError:
        console.print("[red]plate inference ran out of memory; try fewer --cells[/red]")
        raise typer.Exit(code=1) from None
    except Exception as exc:  # noqa: BLE001 - CLI boundary
        console.print(f"[red]plate inference failed: {exc}[/red]")
        raise typer.Exit(code=1) from None

    for warning in result.warnings:
        console.print(f"[yellow]warning: {warning}[/yellow]")
    console.print(
        f"[green]{len(result.plates)} plates[/green] "
        f"({result.variant} model, {result.mesh.num_cells} cells, "
        f"stop K={result.metrics['stop_k']}, "
        f"{result.timings_s.get('total_s', 0.0):.1f} s)"
    )
    for path in written:
        console.print(f"  [cyan]{path}[/cyan]")
