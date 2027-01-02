"""Headless map-layer export CLI — bake layers to colour PNGs.

Portable web layers run the shared TypeScript renderer. Explicit mesh layers
use the native model-grid renderer. PNG encoders may differ even when the
decoded RGBA samples are identical.

Usage:
    dreamulator map layers demo --layers terrain,koppen,biome,agriculture,habitability
"""

from __future__ import annotations

import functools
import json
import math
import os
import time
from pathlib import Path
from typing import TYPE_CHECKING, Any, TypeVar
from zipfile import ZipFile

import numpy as np
import typer
import yaml
from rich.console import Console
from rich.table import Table

if TYPE_CHECKING:
    from collections.abc import Callable

    from dreamulator.map.models import SurfaceGrid
    from dreamulator.media.atmosphere_render import AtmosphereModel
    from dreamulator.media.cloud_config import AtmosphereSettings

from dreamulator.map.export import (
    draw_graticule,
    export_cell_index_grid,
    render_categorical_layer,
    render_continuous_layer,
    render_plate_motion_layer,
    render_terrain_layer,
    render_value_layer,
    save_rgba_png,
)
from dreamulator.map.layer_contract import (
    CATALOG,
    CLI_LAYERS,
    LAYERS,
    LayerChoice,
    LayerRequest,
    cli_manifest,
    read_request,
)
from dreamulator.map.layer_contract import (
    DIFF_LAYERS as _DIFF_LAYERS,
)
from dreamulator.map.manager import MapManager
from dreamulator.map.palettes import (
    build_adaptive_terrain_lut,
    continuous_scale,
    koppen_colors,
    whittaker_colors,
)
from dreamulator.map.region_export import (
    RegionWindowError,
    export_region_pack,
    mesh_fingerprint,
    read_radius_km,
)
from dreamulator.media.terrain_blend import RefinementMode
from dreamulator.media.terrain_refine import TD_SEED
from dreamulator.world_manager import WorldManager

map_app = typer.Typer(
    help="Whole-planet map products: presentation images (layers, atlas, globe, display), "
    "plate inference, and data exports (info, export, validate, open).",
    no_args_is_help=True,
)
region_app = typer.Typer(
    help="Single-region packs from world terrain and climate: pack, build, render.",
    no_args_is_help=True,
)
#: Pre-2026-11 command paths (``dreamulator export …``), kept hidden for one release.
export_app = typer.Typer(
    help="Deprecated command paths; see `dreamulator map`, `region`, `canvas` and `render`.",
    no_args_is_help=True,
)
console = Console()

#: Köppen agreement colours: same class / same main group / different group.
_KOPPEN_AGREEMENT_COLORS = {"same": (46, 160, 67), "group": (234, 179, 8), "differ": (220, 38, 38)}


def _set_data_dir(data_dir: Path | None) -> None:
    import os

    if data_dir is not None:
        os.environ["DREAMULATOR_DATA_DIR"] = str(data_dir.resolve())


def _render_layer(
    name: str,
    mesh: SurfaceGrid,
    indices: np.ndarray,
    elev_min: float,
    elev_max: float,
    sea_level: float,
    omega_by_plate: dict[str, tuple[np.ndarray, float]] | None = None,
    radius_km: float = 6371.0,
    *,
    pixel_centers: bool = False,
) -> np.ndarray:
    if name == "terrain":
        lut = build_adaptive_terrain_lut(elev_min, elev_max, sea_level)
        return render_terrain_layer(mesh, indices, lut, elev_min, elev_max, sea_level)
    if name == "koppen":
        return render_categorical_layer(
            mesh, indices, "koppen_class", koppen_colors(), ocean_fallback="Ocean"
        )
    if name == "biome":
        return render_categorical_layer(mesh, indices, "biome", whittaker_colors())
    if name == "agriculture":
        return render_continuous_layer(
            mesh,
            indices,
            "agriculture_score",
            continuous_scale("agriculture"),
            normalize=lambda s: s / 100.0,
            land_only=True,
            sea_level=sea_level,
        )
    if name == "habitability":
        return render_continuous_layer(
            mesh,
            indices,
            "habitability_score",
            continuous_scale("habitability"),
            normalize=lambda s: s / 100.0,
            land_only=True,
            sea_level=sea_level,
        )
    if name == "plate_motion":
        if omega_by_plate is None:
            raise ValueError("plate_motion layer requires loaded plate Euler poles")
        return render_plate_motion_layer(
            mesh, indices, omega_by_plate, radius_km, pixel_centers=pixel_centers
        )
    # The CLI mesh renderer masks ocean for both annual fields.
    if name == "temperature":  # fixed −40…+40 °C, land only
        return render_continuous_layer(
            mesh,
            indices,
            "temperature_C",
            continuous_scale("temperature"),
            normalize=lambda t: (t + 40.0) / 80.0,
            land_only=True,
            sea_level=sea_level,
        )
    if name == "precipitation":  # log10(P + 1) / log10(30001), land only
        return render_continuous_layer(
            mesh,
            indices,
            "precipitation_mm",
            continuous_scale("precip"),
            normalize=lambda p: math.log10(p + 1.0) / math.log10(30001.0),
            land_only=True,
            sea_level=sea_level,
        )
    if name == "pressure":  # annual ΔP, ±5 hPa, land and ocean; ice-cap/high-terrain mask
        dp = _cell_array(mesh, "pressure_anomaly_annual_hpa")
        reliable = np.array([c.slp_reduction_unreliable is not True for c in mesh.cells])
        return render_value_layer(
            dp, indices, continuous_scale("temperature"), lambda d: (d + 5.0) / 10.0, reliable
        )
    if name == "slp":  # absolute sea-level pressure as its departure from the
        # zonal mean (±12 hPa): the centres of action are longitudinal features,
        # so the belts would otherwise swamp them at any usable colour range.

        slp = _cell_array(mesh, "slp_annual_hpa")
        lat = np.array([c.lat for c in mesh.cells], dtype=np.float64)
        # Masked where reducing pressure to sea level is unreliable (ice caps
        # and high terrain), the same guard the ΔP layer uses: over a 3 km
        # plateau the reduction is an extrapolation, not a measurement.
        reliable = np.array([c.slp_reduction_unreliable is not True for c in mesh.cells])
        return render_value_layer(
            _zonal_departure(slp, lat),
            indices,
            continuous_scale("temperature"),
            lambda d: (d + 12.0) / 24.0,
            reliable,
        )
    raise ValueError(f"Unknown layer: {name}")


def _zonal_departure(values: np.ndarray, lat: np.ndarray, step: float = 2.0) -> np.ndarray:
    """Departure of a field from its own zonal mean, band by band."""

    out = np.full(values.shape, np.nan)
    edges = np.arange(-90.0, 90.0 + step, step)
    for low, high in zip(edges[:-1], edges[1:], strict=True):
        band = (lat >= low) & (lat < high) & np.isfinite(values)
        if band.any():
            out[band] = values[band] - values[band].mean()
    return out


def _cell_array(mesh: SurfaceGrid, field: str) -> np.ndarray:

    return np.array(
        [
            np.nan if getattr(c, field, None) is None else float(getattr(c, field))
            for c in mesh.cells
        ]
    )


def _render_diff_layer(
    name: str, mesh: SurfaceGrid, ref: SurfaceGrid, indices: np.ndarray, sea_level: float
) -> np.ndarray:
    """Difference layers ``mesh − ref`` (same ranges as the frontend error layers)."""

    land = np.array([c.elevation >= sea_level for c in mesh.cells])
    # Which layers mask the sea is a statement about where the comparison means
    # something.  Precipitation and Köppen are land-only because the observed
    # precipitation's caliper differs over the sea and Köppen is a land
    # classification; temperature is not, because sea surface temperature has a
    # per-cell observation and is in fact the larger error — +1.74 K over the
    # ocean against −0.72 over land on Earth's climate-dev branch, with the
    # east-minus-west basin contrasts and the polar bias both living at sea
    # (2026-11-03).  Masking it hid exactly what wanted looking at.
    if name == "temperature_diff":  # ±20 K, global
        delta = _cell_array(mesh, "temperature_C") - _cell_array(ref, "temperature_C")
        return render_value_layer(
            delta,
            indices,
            continuous_scale("temperature"),
            lambda d: (d + 20.0) / 40.0,
            np.isfinite(delta),
        )
    if name == "slp_diff":  # ±8 hPa: both fields as departures from their own
        # zonal mean, so each one's reference cancels (the engine's absolute
        # field against the observations or another branch).

        lat = np.array([c.lat for c in mesh.cells], dtype=np.float64)
        delta = _zonal_departure(_cell_array(mesh, "slp_annual_hpa"), lat) - _zonal_departure(
            _cell_array(ref, "slp_annual_hpa"), lat
        )
        reliable = np.array(
            [
                a.slp_reduction_unreliable is not True and b.slp_reduction_unreliable is not True
                for a, b in zip(mesh.cells, ref.cells, strict=True)
            ]
        )
        return render_value_layer(
            delta, indices, continuous_scale("temperature"), lambda d: (d + 8.0) / 16.0, reliable
        )
    if name == "precipitation_diff":  # ±2000 mm/yr, land only
        delta = _cell_array(mesh, "precipitation_mm") - _cell_array(ref, "precipitation_mm")
        return render_value_layer(
            delta, indices, continuous_scale("temperature"), lambda d: (d + 2000.0) / 4000.0, land
        )
    if name == "koppen_agreement":  # same class / same main group / different, land only
        colors = np.zeros((mesh.num_cells, 4), dtype=np.uint8)
        for i, (a, b) in enumerate(zip(mesh.cells, ref.cells, strict=True)):
            ka, kb = a.koppen_class, b.koppen_class
            if not land[i] or not ka or not kb or "Ocean" in (ka, kb):
                continue
            key = "same" if ka == kb else ("group" if ka[0] == kb[0] else "differ")
            colors[i, :3] = _KOPPEN_AGREEMENT_COLORS[key]
            colors[i, 3] = 255
        return np.asarray(colors[indices])
    raise ValueError(f"Unknown diff layer: {name}")


@map_app.command("layer-catalog")
def layer_catalog() -> None:
    """List layer IDs, rendering modes and supported clients as JSON."""
    typer.echo(json.dumps(CATALOG, ensure_ascii=False, indent=2))


def export_layers(
    world: str = typer.Argument(help="World name"),
    layers: str | None = typer.Option(
        None,
        "--layers",
        "-l",
        help="Comma-separated layer names (see map layer-catalog). Default: "
        + ",".join(CATALOG["cli_default"]),
    ),
    mesh_path: Path | None = typer.Option(
        None,
        "--mesh",
        help="Render this mesh file instead of the world's built mesh (e.g. a GCM projection "
        "from scripts/climate/gcm/gcm_to_mesh.py); map metadata still comes from the world",
    ),
    compare_mesh: Path | None = typer.Option(
        None,
        "--compare-mesh",
        help="Reference mesh for the *_diff / koppen_agreement layers (rendered as mesh − "
        "reference); must share the cell geometry",
    ),
    grid: str | None = typer.Option(
        None,
        "--grid",
        "-g",
        help="Output resolution WxH (default: map.yaml width/height)",
    ),
    planet: str | None = typer.Option(None, "--planet", "-p", help="Planet ID"),
    branch: str | None = typer.Option(None, "--branch", "-b", help="Branch name"),
    output: Path = typer.Option(Path("export/"), "--output", "-o", help="Output directory"),
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
    graticule: float | None = typer.Option(
        None,
        "--graticule",
        help="Draw a labelled graticule every N degrees (default: off).",
    ),
    manifest: bool = typer.Option(
        False, "--manifest", help="Use pixel centers and write manifest.json alongside the PNGs."
    ),
    archive: bool = typer.Option(
        False, "--zip", help="Write pixel-centered PNGs and manifest.json in layers.zip."
    ),
    request: Path | None = typer.Option(
        None,
        "--request",
        help="Read a layer request or extracted manifest.json. Implies --manifest.",
    ),
    use_local_render: bool = typer.Option(
        False, "--use-local-render", help="Use mesh colours and masks instead of web rendering."
    ),
) -> None:
    """Render annual web layers at web sizes or use model-grid colours and masks.

    At 1024, 2048 or 4096 pixels wide, a 2:1 map with its original elevation
    raster uses the web renderer for terrain, temperature, precipitation and
    agriculture. A request file specifies its own renderer. Custom meshes,
    other sizes and labelled graticules use model-grid rendering.
    """
    _set_data_dir(data_dir)
    portable = manifest or archive or request is not None
    web_layers: list[str] = []
    if request is not None:
        if layers is not None or grid is not None or graticule is not None:
            raise typer.BadParameter("--request supplies --layers, --grid and --graticule")
        try:
            recipe = read_request(request)
        except (OSError, ValueError) as exc:
            raise typer.BadParameter(str(exc), param_hint="--request") from exc
        if recipe.world != world or recipe.branch != branch or (planet and recipe.planet != planet):
            raise typer.BadParameter("Match the request's world, --planet and --branch")
        local = recipe.native() if use_local_render else recipe
        if local != recipe:
            console.print(
                "[yellow]Using CLI mesh colours and masks for the imported selection.[/yellow]"
            )
        web_layers = [
            item.id for item in local.layers if item.render != LAYERS[item.id]["cli"]["render"]
        ]
        if web_layers and (
            mesh_path
            or compare_mesh
            or local.graticule_deg
            or local.width not in CATALOG["web_widths"]
        ):
            raise typer.BadParameter(
                "Web layers require a web grid without mesh overrides or graticules. "
                "Use --use-local-render for model mesh rendering."
            )
        planet = recipe.planet
        if not planet or planet in (".", "..") or any(c in planet for c in "/\\:\0"):
            raise typer.BadParameter("Invalid planet ID")
        layers = ",".join(item.id for item in local.layers)
        grid = f"{local.width}x{local.height}"
        graticule = local.graticule_deg
    if layers is None:
        layers = ",".join(CATALOG["cli_default"])
    graticule = graticule or 0.0
    requested = [name.strip() for name in layers.split(",") if name.strip()]
    if not requested:
        console.print("[red]No layers requested.[/red]")
        raise typer.Exit(code=2) from None
    invalid = [name for name in requested if name not in CLI_LAYERS]
    if invalid:
        console.print(f"[red]Unknown layer(s): {', '.join(invalid)}[/red]")
        console.print(f"  Valid layers: {', '.join(sorted(CLI_LAYERS))}")
        raise typer.Exit(code=2) from None
    if any(name in _DIFF_LAYERS for name in requested) and compare_mesh is None:
        console.print("[red]*_diff / koppen_agreement layers need --compare-mesh.[/red]")
        raise typer.Exit(code=2) from None

    mgr = WorldManager()
    try:
        world_dir = mgr.world_dir(world)
    except FileNotFoundError:
        console.print(f"[red]World '{world}' not found[/red]")
        raise typer.Exit(code=1) from None

    mm = MapManager(world_dir, branch)

    planet_id = planet
    if planet_id is None:
        planets = mm.list_planets_with_maps()
        if not planets:
            console.print("[red]No map data found for this world.[/red]")
            raise typer.Exit(code=1) from None
        planet_id = planets[0]

    mesh_file = mm.find_map_artifact(planet_id, "mesh_combined")
    if mesh_file is None:
        console.print(f"[red]No mesh file found for planet '{planet_id}'.[/red]")
        raise typer.Exit(code=1) from None

    meta = mm.get_map_metadata(planet_id)
    width = meta.width if meta else 4096
    height = meta.height if meta else 2048
    elev_min = meta.elevation_min_m if meta else -11_000.0
    elev_max = meta.elevation_max_m if meta else 9_000.0
    sea_level = meta.sea_level_m if meta else 0.0

    if grid is not None:
        try:
            w_str, h_str = grid.lower().split("x")
            width, height = int(w_str), int(h_str)
        except ValueError:
            console.print(f"[red]Invalid --grid '{grid}' (expected WxH, e.g. 4096x2048)[/red]")
            raise typer.Exit(code=2) from None

    if min(width, height) <= 0:
        raise typer.BadParameter("Both grid dimensions must be positive")
    elevation = mm.find_map_artifact(planet_id, "exchange_png") if mesh_path is None else None
    if (
        request is None
        and not use_local_render
        and not graticule
        and not compare_mesh
        and width in CATALOG["web_widths"]
        and width == 2 * height
        and elevation
        and meta
    ):
        web_layers = [name for name in requested if "web" in LAYERS[name]]
    if web_layers and (not elevation or not meta):
        raise typer.BadParameter(
            "Web rendering requires the map metadata and original elevation PNG. "
            "Rebuild the map or choose --use-local-render."
        )
    if portable:
        try:
            recipe = LayerRequest(
                schema=CATALOG["request_schema"],
                world=world,
                branch=branch,
                planet=planet_id,
                projection=CATALOG["projection"],
                registration=CATALOG["registration"],
                width=width,
                height=height,
                graticule_deg=graticule,
                layers=[
                    LayerChoice(
                        id=name,
                        render=LAYERS[name]["web" if name in web_layers else "cli"]["render"],
                        month=None,
                    )
                    for name in requested
                ],
            )
            recipe.check()
        except ValueError as exc:
            raise typer.BadParameter(str(exc)) from exc

    from dreamulator.map.export import load_surface_grid

    if mesh_path is not None:
        if not mesh_path.exists():
            console.print(f"[red]Mesh file not found: {mesh_path}[/red]")
            raise typer.Exit(code=1) from None
        mesh_file = mesh_path
    mesh = load_surface_grid(mesh_file)
    ref_mesh: SurfaceGrid | None = None
    if compare_mesh is not None:
        ref_mesh = load_surface_grid(compare_mesh)
        if getattr(ref_mesh, "grid_id", None) != getattr(
            mesh, "grid_id", None
        ) or not np.array_equal(mesh.cell_xyz, ref_mesh.cell_xyz):
            console.print("[red]--compare-mesh has a different cell geometry.[/red]")
            raise typer.Exit(code=1) from None

    console.print(
        f"Baking {len(requested)} layer(s) for {world}/{planet_id} "
        f"({width}×{height}, {mesh.num_cells:,} cells)…"
    )
    frames: dict[str, np.ndarray] = {}
    web_metadata: dict[str, dict[str, Any]] = {}
    if web_layers:
        from dreamulator.map.web_layers import render_web_layers

        assert meta is not None and elevation is not None
        try:
            console.print("Web rendering: " + ", ".join(web_layers))
            frames, web_metadata = render_web_layers(web_layers, width, mesh, meta, elevation)
        except (OSError, ValueError) as exc:
            raise typer.BadParameter(str(exc)) from exc
    native_layers = [name for name in requested if name not in frames]
    if native_layers:
        console.print("Model mesh rendering: " + ", ".join(native_layers))
    indices = (
        export_cell_index_grid(mesh, width, height, pixel_centers=portable or bool(frames))
        if native_layers
        else None
    )
    output.mkdir(parents=True, exist_ok=True)

    metadata = mm.find_map_artifact(planet_id, "map_yaml")
    radius_km = read_radius_km(metadata.parent) if metadata else 6371.0
    omega_by_plate: dict[str, tuple[np.ndarray, float]] | None = None
    if "plate_motion" in requested:
        plates = mm.get_plates(planet_id)
        if not plates:
            console.print("[red]plate_motion requires a map with tectonic plates.[/red]")
            raise typer.Exit(code=1) from None

        omega_by_plate = {
            p.id: (
                np.asarray([p.euler_pole.x, p.euler_pole.y, p.euler_pole.z], dtype=float),
                float(p.euler_pole.omega_rad_yr),
            )
            for p in plates
        }

    table = Table(title=f"Exported layers — {world}/{planet_id}")
    table.add_column("Layer", style="cyan")
    table.add_column("File", style="green")
    table.add_column("Size", style="dim")

    def render(name: str) -> np.ndarray:
        if name in frames:
            return frames[name]
        assert indices is not None
        if name in _DIFF_LAYERS:
            assert ref_mesh is not None
            rgba = _render_diff_layer(name, mesh, ref_mesh, indices, sea_level)
        else:
            rgba = _render_layer(
                name,
                mesh,
                indices,
                elev_min,
                elev_max,
                sea_level,
                omega_by_plate,
                radius_km,
                pixel_centers=portable,
            )
        if graticule > 0.0:
            rgba = draw_graticule(rgba, graticule, pixel_centers=portable)
        return rgba

    if portable:
        description = cli_manifest(
            recipe,
            radius_km=radius_km,
            mesh=mesh_file,
            compare=compare_mesh,
            elevation=elevation,
            web_metadata=web_metadata,
            cells=mesh.num_cells,
            sea_level=sea_level,
            elev_min=elev_min,
            elev_max=elev_max,
        )
        document = json.dumps(description, ensure_ascii=False, indent=2, allow_nan=False)
    if archive:
        from PIL import Image

        with ZipFile(output / "layers.zip", "w") as package:
            for name in requested:
                start = time.perf_counter()
                filename = f"{name}.png"
                with package.open(filename, "w") as stream:
                    Image.fromarray(render(name)).save(stream, format="PNG")
                size_kb = package.getinfo(filename).file_size / 1024
                table.add_row(
                    name, filename, f"{size_kb:.0f} KB · {time.perf_counter() - start:.1f}s"
                )
            package.writestr("manifest.json", document.encode("utf-8"))
        console.print(f"Saved {output / 'layers.zip'}")
    else:
        for name in requested:
            start = time.perf_counter()
            path = output / f"{name}.png"
            save_rgba_png(render(name), path)
            size_kb = path.stat().st_size / 1024
            table.add_row(name, str(path), f"{size_kb:.0f} KB · {time.perf_counter() - start:.1f}s")
        if portable:
            (output / "manifest.json").write_text(document, encoding="utf-8", newline="\n")
    console.print(table)


def export_region(
    world: str | None = typer.Argument(None, help="World name; omit with --from-image"),
    lat: float = typer.Option(0.0, "--lat", help="Region centre latitude (degrees)"),
    lon: float = typer.Option(0.0, "--lon", help="Region centre longitude (degrees)"),
    span_km: float | None = typer.Option(
        None, "--span-km", help="World window side (km; default 2500)"
    ),
    climate: bool = typer.Option(
        True,
        "--climate/--no-climate",
        help="Also export the climate channels (precipitation/temperature/ice/köppen/biome)",
    ),
    seafloor_clamp: float = typer.Option(
        -400.0,
        "--seafloor-clamp",
        help="Gaea-ready height.gaea.png: seafloor clamp depth in metres "
        "(Gaea 2.3 caps Terrain Definition Height at 10 km)",
    ),
    out_res: int = typer.Option(
        2048,
        "--out-res",
        help="Pack raster resolution (square N×N; does not change source resolution)",
    ),
    planet: str | None = typer.Option(None, "--planet", "-p", help="Planet ID"),
    branch: str | None = typer.Option(None, "--branch", "-b", help="Branch name"),
    output: Path | None = typer.Option(
        None,
        "--output",
        "-o",
        help="Pack ROOT dir (channels land in <root>/input/; "
        "default: <data-dir>/<world>/packs/<world>-<lat>_<lon>_<span>km)",
    ),
    from_image: Path | None = typer.Option(
        None, "--from-image", help="Standalone square heightmap"
    ),
    px_km: float | None = typer.Option(None, "--px-km", help="Source image pixel size in km"),
    z_range: str | None = typer.Option(
        None, "--z-range", help="Image full-scale min,max in metres"
    ),
    mapping_file: Path | None = typer.Option(None, "--mapping-file", help="ElevationMapping YAML"),
    climate_file: Path | None = typer.Option(
        None, "--climate-file", help="Twelve-month local climate YAML"
    ),
    radius_km: float | None = typer.Option(
        None, "--radius-km", help="Local placement radius (default 6371)"
    ),
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
) -> None:
    """Export a square region data pack for external renderers (Gaea/Blender chain)."""
    _set_data_dir(data_dir)

    if from_image is not None:
        if world is not None or planet is not None or branch is not None or span_km is not None:
            raise typer.BadParameter(
                "--from-image cannot combine with world, --planet, --branch or --span-km"
            )
        if px_km is None or climate_file is None or output is None or not climate:
            raise typer.BadParameter(
                "--from-image needs --px-km, --climate-file, --output and climate enabled"
            )
        if (z_range is None) == (mapping_file is None):
            raise typer.BadParameter("choose exactly one of --z-range or --mapping-file")
        from dreamulator.map.models import ElevationMapping
        from dreamulator.map.region_import import import_region_pack

        try:
            if mapping_file is not None:
                mapping = ElevationMapping.model_validate(
                    yaml.safe_load(mapping_file.read_text(encoding="utf-8"))
                )
            else:
                lo, hi = (float(x) for x in str(z_range).split(","))
                mapping = ElevationMapping(mode="range", min_m=lo, max_m=hi)
            pack_meta = import_region_pack(
                from_image,
                climate_file,
                mapping,
                px_km=px_km,
                out_dir=output / "input",
                out_res=out_res,
                center_lat=lat,
                center_lon=lon,
                radius_km=6371.0 if radius_km is None else radius_km,
                seafloor_clamp_m=seafloor_clamp,
            )
        except (ValueError, OSError) as exc:
            console.print(f"[red]Region import rejected: {exc}[/red]")
            raise typer.Exit(code=2) from None
        console.print(
            f"[green]Standalone region pack: {output}[/green] · "
            f"{out_res}×{out_res} px · {pack_meta['span_km']:g} km · "
            f"ocean {pack_meta['ocean_fraction'] * 100:.1f}%"
        )
        for warning in pack_meta["source"]["warnings"]:
            console.print(f"[yellow]{warning}[/yellow]")
        return
    if world is None:
        raise typer.BadParameter("provide a world or --from-image")
    if any(x is not None for x in (px_km, z_range, mapping_file, climate_file, radius_km)):
        raise typer.BadParameter("local image options require --from-image")
    span_km = 2500.0 if span_km is None else span_km

    mgr = WorldManager()
    try:
        world_dir = mgr.world_dir(world)
    except FileNotFoundError:
        console.print(f"[red]World '{world}' not found[/red]")
        raise typer.Exit(code=1) from None

    mm = MapManager(world_dir, branch)

    planet_id = planet
    if planet_id is None:
        planets = mm.list_planets_with_maps()
        if not planets:
            console.print("[red]No map data found for this world.[/red]")
            raise typer.Exit(code=1) from None
        planet_id = planets[0]

    from dreamulator.map.export import find_mesh_file, load_surface_grid

    map_dir = mm._maps_dir(planet_id)
    mesh_file = find_mesh_file(map_dir) if map_dir is not None else None
    if map_dir is None or mesh_file is None:
        console.print(f"[red]No mesh file found for planet '{planet_id}'.[/red]")
        raise typer.Exit(code=1) from None

    meta = mm.get_map_metadata(planet_id)
    width = meta.width if meta else 4096
    height = meta.height if meta else 2048
    elev_min = meta.elevation_min_m if meta else -11_000.0
    elev_max = meta.elevation_max_m if meta else 9_000.0
    sea_level = meta.sea_level_m if meta else 0.0
    radius_km = read_radius_km(map_dir, world_dir)

    mesh = load_surface_grid(mesh_file)

    # Monthly climate series → the runoff channel (Manabe-bucket annual land
    # runoff, the hydrology legs' accumulation weight).  Worlds whose build
    # products lack the series export without it; hydrology then falls back
    # to the precipitation weight with a notice at refine time.
    climate_monthly: tuple[np.ndarray, np.ndarray] | None = None
    if climate:
        from dreamulator.map.export import load_climate_monthly

        try:
            climate_monthly = load_climate_monthly(map_dir)
        except FileNotFoundError:
            console.print(
                "[yellow]no climate_monthly.msgpack under "
                f"{map_dir} — runoff.mm channel not written; hydrology legs "
                "will fall back to the precipitation weight[/yellow]"
            )

    # Orbit of the climate build: the lake-evaporation channel's insolation.
    from dreamulator.map.astronomy_inputs import load_astronomy

    astronomy = load_astronomy(map_dir) if climate_monthly is not None else None
    if climate_monthly is not None and astronomy is None:
        console.print(
            "[yellow]climate_metadata.json lacks the orbit: no lake_evaporation.mm channel; "
            "the terminal-lake verdict falls back to the Hamon demand[/yellow]"
        )

    # Default pack home: inside the world's data dir next to maps/ (both are
    # gitignored build outputs — one place for all bulk world data).  The
    # basename keeps the world prefix so pack names stay unique across worlds
    # (the /packs API and deep links key on the directory name).
    from dreamulator.world_manager import _data_dir

    out_dir = output or (_data_dir() / world / "packs" / f"{world}-{lat:g}_{lon:g}_{span_km:g}km")
    input_dir = out_dir / "input"  # pack layout: input/ + gaea-out/ + color/
    console.print(
        f"Exporting region pack for {world}/{planet_id} — "
        f"centre ({lat:g}, {lon:g}), span {span_km:g} km → {input_dir}"
    )
    try:
        from dreamulator.map.elevation_input import (
            native_elevation_spacing_km,
            read_elevation_source,
            world_elevation_source,
        )
        from dreamulator.map.region_inputs import file_sha256

        source: dict[str, Any] = {
            "world": world,
            "planet": planet_id,
            "branch": branch,
            **mesh_fingerprint(mesh_file),
        }
        from dreamulator.map.layout import PlanetLayout
        from dreamulator.map.terrain_truth import raster_row_spacing_km, read_truth

        truth = read_truth(map_dir)
        retained = world_elevation_source(world_dir, branch, planet_id)
        native_elevation = None
        if truth is not None:
            native_elevation = truth.metres()
            elev_min, elev_max = float(native_elevation.min()), float(native_elevation.max())
            source["px_km"] = raster_row_spacing_km(truth.width, truth.height, radius_km)
            source["elevation"] = {
                "kind": "terrain_truth",
                "sha256": truth.meta.get("sha256"),
                "resolution": [truth.width, truth.height],
                "sampling": "pixel_center_bilinear",
                "parent_truth_hash": truth.meta.get("parent_hash"),
            }
        elif retained is not None:
            elevation_source, blob = retained
            native_elevation = read_elevation_source(elevation_source, blob, native=True).metres
            elev_min, elev_max = float(native_elevation.min()), float(native_elevation.max())
            source["px_km"] = native_elevation_spacing_km(elevation_source, radius_km)
            source["elevation"] = {
                "kind": "imported_global_raster",
                "sha256": elevation_source.sha256,
                "resolution": list(native_elevation.shape[::-1]),
                "sampling": "pixel_center_bilinear",
            }
        if climate_monthly is not None:
            monthly_path = PlanetLayout.for_planet(map_dir, planet_id).read_path(
                "climate_monthly_msgpack"
            )
            if monthly_path is None:
                raise FileNotFoundError(f"monthly climate series missing under {map_dir}")
            source["climate_monthly"] = {
                "kind": "world_mesh",
                "sha256": file_sha256(monthly_path),
                "td_temperature_reference": (
                    "source_surface_lapse" if (retained or truth) else "mesh_surface"
                ),
            }
        pack_meta = export_region_pack(
            mesh,
            center_lat=lat,
            center_lon=lon,
            span_km=span_km,
            radius_km=radius_km,
            grid_width=width,
            grid_height=height,
            elev_min_m=elev_min,
            elev_max_m=elev_max,
            sea_level_m=sea_level,
            out_dir=input_dir,
            source=source,
            include_climate=climate,
            climate_monthly=climate_monthly,
            seafloor_clamp_m=seafloor_clamp,
            out_res=out_res,
            astronomy=astronomy,
            native_elevation_m=native_elevation,
        )
    except (RegionWindowError, ValueError) as exc:
        console.print(f"[red]Region rejected: {exc}[/red]")
        raise typer.Exit(code=2) from None

    table = Table(title=f"Region pack — {world}/{planet_id} ({out_dir})")
    table.add_column("File", style="green")
    table.add_column("Size", style="dim")
    for path in sorted(input_dir.iterdir()):
        if path.is_file():
            table.add_row(path.name, f"{path.stat().st_size / 1024:.0f} KB")
    console.print(table)
    console.print(
        f"Grid {pack_meta['grid']['w']}×{pack_meta['grid']['h']} px · "
        f"extent {pack_meta['extent_km']['x']}×{pack_meta['extent_km']['y']} km · "
        f"elev {pack_meta['elevation_m']['min']:.0f}…{pack_meta['elevation_m']['max']:.0f} m · "
        f"ocean {pack_meta['ocean_fraction'] * 100:.1f}%"
    )
    max_off = pack_meta["alignment_probe_max_offset_deg"]
    if max_off > 1.0:
        console.print(
            f"[red]Alignment probe failed (max offset {max_off}° > 1°) — "
            "pack is suspect, do not use.[/red]"
        )
        raise typer.Exit(code=3) from None
    console.print(f"[green]Alignment probe OK (max offset {max_off}°).[/green]")


def export_build(
    pack: Path = typer.Argument(
        help="Region pack ROOT dir (with input/ subdir), e.g. "
        "data/worlds/demo/packs/demo-15_-100_550km"
    ),
    td: Path | None = typer.Option(
        None,
        "--td",
        help="terrain-diffusion repo clone (with .venv); found automatically when omitted; "
        "required for redraw and blend (not needed with --reuse-height); see terrain-chain manual",
    ),
    mode: RefinementMode = typer.Option(
        RefinementMode.REDRAW,
        "--mode",
        help="redraw, source-preserving blend, or source hydrology",
    ),
    native_resolution_km: float | None = typer.Option(
        None,
        "--native-resolution-km",
        help="Blend source's effective native spacing; upscaling does not improve it",
    ),
    preserve_wavelength_km: float | None = typer.Option(
        None,
        "--preserve-wavelength-km",
        help="Blend trusted wavelength boundary (default four native pixels)",
    ),
    depth_cap: bool = typer.Option(
        False,
        "--cap-depression-depth",
        help="Explicit blend terrain edit: cap depressions at source depth",
    ),
    river_threshold: int | None = typer.Option(
        None,
        "--river-threshold",
        help="Channel onset in upstream cells (default scales with grid)",
    ),
    local_preview: bool = typer.Option(
        False, "--local-preview", help="Run non-authoritative local drainage after TD."
    ),
    coast_warp: bool = typer.Option(
        False, "--coast-warp", help="Warp conditioning sea-land edges before TD inference"
    ),
    reuse_height: bool = typer.Option(
        False,
        "--reuse-height",
        help="Validate the mode/input/scale cache and rebuild using the saved TD donor",
    ),
    debug: bool = typer.Option(
        False,
        "--debug",
        help="Also write flow-accum.png, the accumulation field nothing downstream reads "
        "(20-35 MB a pack; for tuning the drainage)",
    ),
    seed: int = typer.Option(
        TD_SEED,
        "--seed",
        help="Random seed of the diffusion inference; the same seed reproduces the same terrain",
    ),
    residual_gain: float = typer.Option(
        1.0,
        "--residual-gain",
        help="Scale of the decoder residual: 1 is a plain redraw, 2 doubles the fine relief "
        "(redraw only, 1 to 3)",
    ),
) -> None:
    """Build the high-resolution terrain of a region pack.

    Select redraw, source-preserving detail blend or original-terrain hydrology.
    Only --mode hydrology or --local-preview runs local drainage.
    """
    if not (pack / "input" / "meta.json").exists():
        console.print(f"[red]No input/meta.json in {pack} — is this a pack root?[/red]")
        raise typer.Exit(code=2) from None
    from dreamulator.media.terrain_refine import find_td_checkout, refine_region_pack

    if not local_preview and mode != RefinementMode.HYDROLOGY and (river_threshold or debug):
        raise typer.BadParameter("River controls require --local-preview or --mode hydrology")

    if td is None and not reuse_height and mode != RefinementMode.HYDROLOGY:
        # The web refinement uses the same lookup; see the terrain-chain manual.
        checkout = find_td_checkout()
        if checkout is None:
            console.print(
                "[red]No terrain-diffusion checkout found: pass --td, set DREAMULATOR_TD_DIR, "
                "or pass --reuse-height to re-extract from the cached refined DEM[/red]"
            )
            raise typer.Exit(code=2) from None
        td = checkout.path
        console.print(f"Terrain Diffusion checkout: {td} (found automatically)")
    console.print(f"Building {pack} in {mode.value} mode")
    try:
        td_info = refine_region_pack(
            pack,
            td,
            local_preview=local_preview,
            river_threshold=river_threshold,
            coast_warp=coast_warp,
            reuse_height=reuse_height,
            debug=debug,
            mode=mode,
            native_resolution_km=native_resolution_km,
            preserve_wavelength_km=preserve_wavelength_km,
            depth_cap=depth_cap,
            seed=seed,
            residual_gain=residual_gain,
        )
    except (ValueError, FileNotFoundError) as exc:
        console.print(f"[red]Region build rejected: {exc}[/red]")
        raise typer.Exit(code=2) from None
    if td_info.get("hydrology") == "not_requested":
        console.print(f"  refined-out/: res {td_info['res']}² · terrain preview only")
        return
    console.print(
        f"  Local preview {td_info['res']}² · lakes {td_info['lakes_pct']}% of land · "
        f"{td_info['river_segments']} river segments"
    )


def _canvas_sheet_home(pack: Path, kind: str) -> Path:
    """Default output home for pack-derived images: ``exports/canvas/<slug>/<kind>``.

    Canvas window packs land under ``<canvas>/<window>``, canvas roots under
    ``<canvas>``, legacy region packs under their pack name.  Generated sheets
    stay out of the canvas tree: that tree is transfer-owned chain data and is
    gitignored, while images are export products (repo discipline puts them
    under ``exports/``).
    """
    export_root = Path(os.environ.get("DREAMULATOR_EXPORT_DIR", "exports"))
    parts = pack.parts
    if "canvases" in parts:
        canvas = parts[parts.index("canvases") + 2]
        slug = f"{canvas}/{parts[-1]}" if "windows" in parts else canvas
    else:
        slug = pack.name
    return export_root / "canvas" / slug / kind


def _run_region_render(
    pack: Path,
    *,
    style: str,
    gaea: Path | None,
    output: Path | None,
    texture: bool,
    title: str | None,
    res: int,
    dpi: int,
    data_dir: Path | None,
    contour_labels: bool,
    contours: bool,
    hillshade_exaggeration: int,
    biome_legend: bool,
    vegetation_palette: Path | None,
    svg: bool,
) -> None:
    if style == "all":
        for each in ("survey", "relief", "biome"):
            _run_region_render(
                pack,
                style=each,
                gaea=gaea,
                output=output,
                texture=texture,
                title=title,
                res=res,
                dpi=dpi,
                data_dir=data_dir,
                contour_labels=contour_labels,
                contours=contours,
                hillshade_exaggeration=hillshade_exaggeration,
                biome_legend=biome_legend,
                vegetation_palette=vegetation_palette,
                svg=svg,
            )
        return
    if not (pack / "input" / "meta.json").exists():
        console.print(f"[red]No input/meta.json in {pack} — is this a pack root?[/red]")
        raise typer.Exit(code=2) from None
    build_dir = gaea or next(
        (pack / cand for cand in ("gaea-out", "refined-out") if (pack / cand).is_dir()),
        pack / "gaea-out",
    )
    if style == "satellite":
        from dreamulator.media.satellite_color import colorize_region

        if not build_dir.is_dir():
            console.print(f"[red]Build dir not found: {build_dir}[/red]")
            raise typer.Exit(code=2) from None
        out_dir = output or _canvas_sheet_home(pack, "color")
        console.print(f"Colorizing {pack}/input + {build_dir} → {out_dir}")
        try:
            paths = colorize_region(pack, build_dir, out_dir, texture=texture)
        except RuntimeError as exc:
            console.print(f"[red]{exc}[/red]")
            raise typer.Exit(code=1) from None
        for name, path in paths.items():
            console.print(f"  [green]{name}[/green] → {path} ({path.stat().st_size / 1024:.0f} KB)")
        return
    if style in ("survey", "hand", "medieval", "biome", "relief"):
        from dreamulator.media.biome_render import biome_region
        from dreamulator.media.carto_render import carto_region
        from dreamulator.media.medieval_render import medieval_region
        from dreamulator.media.relief_render import relief_region

        out_dir = output or _canvas_sheet_home(pack, "carto")
        if style in ("biome", "relief"):
            if style == "relief" and vegetation_palette is not None:
                info = relief_region(
                    pack,
                    out_dir,
                    gaea_dir=gaea,
                    res=res,
                    dpi=dpi,
                    data_dir=data_dir,
                    title=title,
                    svg=svg,
                    vegetation_palette=vegetation_palette,
                )
            else:
                fn = biome_region if style == "biome" else relief_region
                info = fn(
                    pack,
                    out_dir,
                    gaea_dir=gaea,
                    res=res,
                    dpi=dpi,
                    data_dir=data_dir,
                    title=title,
                    svg=svg,
                )
            name = f"{style}.png"
            path = out_dir / name
            console.print(f"  [green]{name}[/green] → {path} ({path.stat().st_size / 1024:.0f} KB)")
            console.print(f"  classes: {info['classes']}")
            return
        if not build_dir.is_dir():
            console.print(f"[red]Build dir not found: {build_dir}[/red]")
            raise typer.Exit(code=2) from None
        console.print(f'Rendering "{style}" sheet {pack} ({build_dir.name}) → {out_dir}')
        if style == "medieval":
            medieval_region(pack, out_dir, res=res, dpi=dpi, title=title, gaea_dir=build_dir)
        else:
            carto_region(
                pack,
                out_dir,
                gaea_dir=build_dir,
                res=res,
                dpi=dpi,
                data_dir=data_dir,
                contour_labels=contour_labels,
                contours=contours,
                hillshade_exaggeration=hillshade_exaggeration,
                hand=style == "hand",
                svg=svg,
                title=title,
            )
        exts = ("hand.png",) if style == "hand" else ("png", "svg") if svg else ("png",)
        for ext in exts:
            path = out_dir / f"topo.{ext}"
            console.print(
                f"  [green]topo.{ext}[/green] → {path} ({path.stat().st_size / 1024:.0f} KB)"
            )
        return
    console.print(
        f"[red]Unknown style '{style}' — use satellite | survey | hand | medieval | "
        "biome | relief | all[/red]"
    )
    raise typer.Exit(code=2) from None


def export_render(
    ctx: typer.Context,
    pack: Path = typer.Argument(
        help="Joint terrain/water snapshot JSON, or a legacy region pack directory."
    ),
    revision: str | None = typer.Option(None, "--revision", help="Pinned pyramid revision."),
    sha256: str | None = typer.Option(None, "--sha256", help="Pinned snapshot SHA-256."),
    profile: str | None = typer.Option(
        None,
        "--profile",
        help="渲染 profile：内置名（satellite / survey / hand / medieval / biome / relief）"
        "或 YAML 文件路径；未指定时若 <pack>/render.yaml 存在则自动读取",
    ),
    style: str = typer.Option(
        "satellite",
        "--style",
        help="satellite | survey | hand | medieval | biome | relief | all "
        "(all = the three user-facing HD sheets: survey topo + relief + biome)",
    ),
    gaea: Path | None = typer.Option(
        None, "--gaea", "-g", help="Build dir (default: <pack>/gaea-out; also refined-out)"
    ),
    output: Path | None = typer.Option(
        None, "--output", "-o", help="Output dir (default: <pack>/color or <pack>/carto)"
    ),
    texture: bool = typer.Option(
        True,
        "--texture/--no-texture",
        help="satellite only: per-biome vegetation/surface grain",
    ),
    title: str | None = typer.Option(None, "--title", help="Sheet title override (sheets)"),
    res: int = typer.Option(2048, "--res", help="Sheet grid resolution"),
    dpi: int = typer.Option(300, "--dpi", help="PNG output DPI"),
    data_dir: Path | None = typer.Option(
        None, "--data-dir", help="Worlds data dir (catalog body name in sheet titles)"
    ),
    contour_labels: bool = typer.Option(
        False, "--contour-labels", help="Inline elevation labels on index contours"
    ),
    hillshade_exaggeration: int = typer.Option(
        1,
        "--hillshade-exaggeration",
        min=1,
        max=20,
        help="Multiply slopes for survey and hand shading only (1–20).",
    ),
    contours: bool = typer.Option(
        False, "--contours/--no-contours", help="Draw contour lines (sheets)"
    ),
    biome_legend: bool = typer.Option(
        False, "--biome-legend/--no-biome-legend", help="relief only: append biome swatches"
    ),
    vegetation_palette: Path | None = typer.Option(
        None,
        "--vegetation-palette",
        help="relief only: JSON biome-name→colour overrides (#rrggbb or [r,g,b]); "
        "e.g. a world whose photosynthetic pigments are not green",
    ),
    svg: bool = typer.Option(False, "--svg/--no-svg", help="Also write the vector SVG sheet"),
) -> None:
    """Render a joint pyramid snapshot or a legacy region pack."""
    from dreamulator.render_profile import (
        RegionRenderProfile,
        describe_profile,
        load_region_profile,
        resolve_profile_path,
    )

    T = TypeVar("T")

    def _provided(name: str) -> bool:
        source = ctx.get_parameter_source(name)
        return source is not None and source.name == "COMMANDLINE"

    def _pick(name: str, cli_value: T, profile_value: T) -> T:
        return cli_value if _provided(name) else profile_value

    try:
        loaded = load_region_profile(profile, pack_dir=pack)
    except (FileNotFoundError, ValueError) as exc:
        console.print(f"[red]Error:[/red] {exc}")
        raise typer.Exit(code=1) from exc
    cfg = loaded.profile if loaded is not None else RegionRenderProfile()
    eff_style = _pick("style", style, cfg.style)
    eff_texture = _pick("texture", texture, cfg.texture)
    eff_title = _pick("title", title, cfg.title)
    eff_res = _pick("res", res, cfg.res)
    eff_dpi = _pick("dpi", dpi, cfg.dpi)
    eff_contour_labels = _pick("contour_labels", contour_labels, cfg.contour_labels)
    eff_contours = _pick("contours", contours, cfg.contours)
    exaggeration = _pick(
        "hillshade_exaggeration", hillshade_exaggeration, cfg.hillshade_exaggeration
    )
    eff_biome_legend = _pick("biome_legend", biome_legend, cfg.biome_legend)
    eff_svg = _pick("svg", svg, cfg.svg)
    eff_gaea = gaea if _provided("gaea") else resolve_profile_path(cfg.gaea, loaded)
    eff_output = output if _provided("output") else resolve_profile_path(cfg.output, loaded)
    eff_data_dir = data_dir if _provided("data_dir") else resolve_profile_path(cfg.data_dir, loaded)
    eff_palette = (
        vegetation_palette
        if _provided("vegetation_palette")
        else resolve_profile_path(cfg.vegetation_palette, loaded)
    )
    if loaded is not None:
        console.print(f"[dim]Render profile: {describe_profile(loaded)}[/dim]")
    if pack.is_file() or revision is not None or sha256 is not None:
        from dreamulator.map.water_snapshot import WaterSnapshot
        from dreamulator.media.carto_render import carto_snapshot

        if not revision or not sha256 or not pack.is_file():
            raise typer.BadParameter("A snapshot file, --revision and --sha256 are required")
        if not _provided("style") and loaded is None:
            eff_style = "survey"
        if eff_style not in {"survey", "hand"} or eff_gaea is not None:
            raise typer.BadParameter("Snapshots support survey or hand without --gaea")
        snapshot = WaterSnapshot(pack, revision=sha256, parent=revision)
        destination = eff_output or _canvas_sheet_home(pack, "carto")
        try:
            carto_snapshot(
                snapshot,
                destination,
                res=eff_res,
                dpi=eff_dpi,
                title=eff_title,
                contours=eff_contours,
                hillshade_exaggeration=exaggeration,
                contour_labels=eff_contour_labels,
                hand=eff_style == "hand",
                svg=eff_svg,
            )
        except (KeyError, ValueError, OSError) as exc:
            raise typer.BadParameter(str(exc)) from exc
        typer.echo(f"Source: {snapshot.spacing_m:.1f} m; display resampling only. {destination}")
        return
    if exaggeration != 1 and eff_style not in {"survey", "hand", "all"}:
        raise typer.BadParameter("--hillshade-exaggeration requires survey, hand or all")
    typer.echo("Legacy pack preview. Use a pyramid snapshot for authoritative terrain and water.")
    _run_region_render(
        pack,
        style=eff_style,
        gaea=eff_gaea,
        output=eff_output,
        texture=eff_texture,
        title=eff_title,
        res=eff_res,
        dpi=eff_dpi,
        data_dir=eff_data_dir,
        contour_labels=eff_contour_labels,
        contours=eff_contours,
        hillshade_exaggeration=exaggeration,
        biome_legend=eff_biome_legend,
        vegetation_palette=eff_palette,
        svg=eff_svg,
    )


def _host_star_temperature(
    stellar: dict[str, object], planet: dict[str, object] | None
) -> float | None:
    """Walk planet → host planet → star and return the star's effective temperature."""
    stars = stellar.get("stars")
    orbits = stellar.get("orbits")
    star_entries = stars if isinstance(stars, list) else []
    orbit_entries = orbits if isinstance(orbits, list) else []
    by_body = {
        str(entry.get("body_id")): entry for entry in orbit_entries if isinstance(entry, dict)
    }
    node = str(planet.get("orbits")) if planet and planet.get("orbits") else None
    seen: set[str] = set()
    while node is not None and node in by_body and node not in seen:
        seen.add(node)
        parent = by_body[node].get("parent_id")
        node = str(parent) if parent else None
    star = next(
        (entry for entry in star_entries if isinstance(entry, dict) and entry.get("id") == node),
        None,
    )
    if star is None and star_entries and isinstance(star_entries[0], dict):
        star = star_entries[0]
    if star is None:
        return None
    temperature = star.get("temperature")
    return float(temperature) if isinstance(temperature, (int, float)) else None


def _atmosphere_from_world(
    world_dir: Path,
    branch: str | None,
    planet_id: str,
    radius_km: float,
    cfg: AtmosphereSettings,
) -> AtmosphereModel:
    """Build the L5 atmosphere model from the world's stellar and planet inputs.

    Missing inputs fall back to Earth values; the star temperature and surface
    pressure can be overridden in the YAML block (QA and worlds without inputs).
    """
    from dreamulator.media.atmosphere_render import (
        EARTH_GRAVITY,
        AtmosphereModel,
        mean_molar_mass_kg_mol,
    )
    from dreamulator.resolver import LayerResolver

    resolver = LayerResolver(world_dir, branch)
    planets_data = resolver.load_layer_yaml("geological", "planets.yaml")
    stellar_data = resolver.load_layer_yaml("astronomy", "stellar.yaml")

    planet: dict[str, object] | None = None
    if isinstance(planets_data, dict):
        entries = planets_data.get("planets")
        candidates = entries if isinstance(entries, list) else []
        planet = next(
            (
                entry
                for entry in candidates
                if isinstance(entry, dict) and entry.get("id") == planet_id
            ),
            None,
        )
        if planet is None and candidates and isinstance(candidates[0], dict):
            planet = candidates[0]

    star_temperature = cfg.star_temperature_k
    if star_temperature is None and isinstance(stellar_data, dict):
        star_temperature = _host_star_temperature(stellar_data, planet)
    if star_temperature is None:
        star_temperature = 5772.0

    atmosphere_data: dict[str, object] = {}
    composition: dict[str, float] | None = None
    mass_earth: float | None = None
    radius_earth: float | None = None
    if planet is not None:
        atmosphere = planet.get("atmosphere")
        if isinstance(atmosphere, dict):
            atmosphere_data = atmosphere
            raw_composition = atmosphere.get("composition")
            if isinstance(raw_composition, dict):
                composition = {
                    str(key): float(value)
                    for key, value in raw_composition.items()
                    if isinstance(value, (int, float))
                }
        mass = planet.get("mass")
        radius = planet.get("radius")
        mass_earth = float(mass) if isinstance(mass, (int, float)) else None
        radius_earth = float(radius) if isinstance(radius, (int, float)) else None

    surface_pressure = cfg.surface_pressure_atm
    if surface_pressure is None:
        raw_pressure = atmosphere_data.get("surface_pressure_atm")
        surface_pressure = float(raw_pressure) if isinstance(raw_pressure, (int, float)) else 1.0

    gravity = EARTH_GRAVITY
    if mass_earth is not None and radius_earth is not None and radius_earth > 0.0:
        gravity = mass_earth / (radius_earth * radius_earth) * EARTH_GRAVITY

    ground_albedo = 0.3
    if planet is not None:
        raw_albedo = planet.get("albedo")
        if isinstance(raw_albedo, (int, float)):
            ground_albedo = float(raw_albedo)

    return AtmosphereModel(
        planet_radius_km=radius_km,
        gravity_m_s2=gravity,
        surface_pressure_atm=surface_pressure,
        atmosphere_temperature_k=cfg.atmosphere_temperature_k,
        mean_molar_mass_kg_mol=mean_molar_mass_kg_mol(composition),
        star_temperature_k=star_temperature,
        mie_scale=cfg.mie_scale,
        ozone_scale=cfg.ozone_scale,
        ground_albedo=ground_albedo,
    )


def export_clouds(
    ctx: typer.Context,
    world: str = typer.Argument(help="World name"),
    planet: str | None = typer.Option(None, "--planet", "-p", help="Planet ID"),
    branch: str | None = typer.Option(None, "--branch", "-b", help="Branch name"),
    config: Path | None = typer.Option(
        None,
        "--config",
        help="YAML settings file (see cli.md); explicit CLI flags override it",
    ),
    grid: str = typer.Option(
        "4096x2048",
        "--grid",
        "-g",
        help="Equirect cloud texture resolution WxH (default 4K suits videos and "
        "share-grade stills; pass 8192x4096 for print-grade stills — the cyclone "
        "template pass there can peak above 20 GB of RAM)",
    ),
    seed: int = typer.Option(7, "--seed", help="Noise seed (same fields + seed = same image)"),
    output: Path | None = typer.Option(
        None,
        "--output",
        "-o",
        help="Output dir (default: <export-dir>/globe/<world>[-<branch>]/; "
        "export-dir = $DREAMULATOR_EXPORT_DIR or ./exports)",
    ),
    globe_res: int = typer.Option(1600, "--globe-res", help="Globe preview resolution"),
    center_lon: float = typer.Option(90.0, "--center-lon", help="Globe view centre longitude"),
    center_lat: float = typer.Option(15.0, "--center-lat", help="Globe view centre latitude"),
    sun_lon: float | None = typer.Option(
        None, "--sun-lon", help="Sub-solar longitude (default: centre − 25°)"
    ),
    sun_lat: float = typer.Option(20.0, "--sun-lat", help="Sub-solar latitude"),
    cover_scale: float = typer.Option(
        1.0,
        "--cover-scale",
        help="Multiplier on the conditioning cover field; 0 skips texture "
        "synthesis entirely (surface/biome QA: surface.png + cloud-free globe)",
    ),
    cyclones: bool = typer.Option(
        False,
        "--cyclones",
        help="Overlay L3 cyclone templates: with --weather-pack the pack's real moving "
        "extratropical tracks plus parametric tropical storms; otherwise the "
        "synthetic placeholder set",
    ),
    cyclone_seed: int = typer.Option(
        31,
        "--cyclone-seed",
        help="Cyclone seed (synthetic set, or the tropical parametric sampler)",
    ),
    debug: bool = typer.Option(
        False,
        "--debug",
        help="Also write the diagnostic images nothing else reads: the cloud cover field and "
        "the two cyclone stages (tens of MB a run; for tuning the cloud or cyclone parameters)",
    ),
    weather_pack: Path | None = typer.Option(
        None,
        "--weather-pack",
        help="GCM weather pack dir (meta.json + fields/, e.g. exports/weather/<name>): "
        "per-frame cloud conditioning and sub-solar point from the model's own weather",
    ),
    weather_frame: int = typer.Option(
        0, "--frame", help="Weather-pack frame index (with --weather-pack; default 0)"
    ),
    stationary_lows: bool = typer.Option(
        False,
        "--stationary-lows",
        help="QA only: also draw the weather pack's quasi-stationary lows "
        "(hidden by default — land heat lows and basin lows, not storms)",
    ),
    atmosphere: bool = typer.Option(
        True,
        "--atmosphere/--no-atmosphere",
        help="L5 physical atmosphere shell (Rayleigh/Mie/ozone, star spectrum); "
        "disable for the legacy limb-glow preview",
    ),
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
) -> None:
    """Orbital space-view shot: surface/cloud layers + L3 cyclones + L5 atmosphere globe.

    ``globe`` is the primary command name; ``clouds`` is the historical alias.
    The output is the complete space-view shot (equirect surface/cloud layers
    and an orthographic globe), not just a cloud texture; the rotation and
    cloud-evolution videos are separate media scripts documented in cli.md.

    The large-scale cover field is the frozen GCM total cloud fraction when the
    branch carries ``cloud_total_frac``; engine worlds without cloud fields
    fall back to the precipitation + SLP-anomaly placeholder.  The
    noise/warp/streak machinery is the permanent part.  ``--cyclones`` adds L3
    cyclone templates — with ``--weather-pack`` the set is the pack's real
    moving extratropical tracks at that frame plus parametric tropical
    storms (the pack's quasi-stationary lows stay hidden unless
    ``--stationary-lows``), without a pack it is the synthetic placeholder.
    ``--weather-pack`` switches the conditioning to the model's
    own weather: the cover field and the two-shell cloud split come from one
    6-hourly pack frame (3-frame centred mean, then Gaussian smoothing at
    sigma = 1 native grid unit), and the sun follows the pack's sub-solar
    point — the view centre longitude defaults to it too, so the lit
    hemisphere faces the camera; explicit flags override.  Needs the 'media'
    extra (numba noise kernel).
    """
    _set_data_dir(data_dir)

    # Precedence: explicit CLI flag > YAML config > built-in default.
    from dreamulator.media.cloud_config import CloudRenderConfig

    cfg = CloudRenderConfig.from_yaml(config) if config is not None else CloudRenderConfig()
    T = TypeVar("T")

    def _pick(name: str, cli_value: T, cfg_value: T) -> T:
        source = ctx.get_parameter_source(name)
        if source is not None and source.name == "COMMANDLINE":
            return cli_value
        return cfg_value

    grid = _pick("grid", grid, cfg.grid)
    seed = _pick("seed", seed, cfg.seed)
    globe_res = _pick("globe_res", globe_res, cfg.globe_res)
    center_lon = _pick("center_lon", center_lon, cfg.center_lon)
    center_lat = _pick("center_lat", center_lat, cfg.center_lat)
    sun_lon = _pick("sun_lon", sun_lon, cfg.sun_lon)
    sun_lat = _pick("sun_lat", sun_lat, cfg.sun_lat)
    cover_scale = _pick("cover_scale", cover_scale, cfg.cover_scale)
    cyclones = _pick("cyclones", cyclones, cfg.cyclones.enabled)
    cyclone_seed = _pick("cyclone_seed", cyclone_seed, cfg.cyclones.seed)
    atmosphere = _pick("atmosphere", atmosphere, cfg.atmosphere.enabled)

    try:
        w_str, h_str = grid.lower().split("x")
        width, height = int(w_str), int(h_str)
    except ValueError:
        console.print(f"[red]Invalid --grid '{grid}' (expected WxH, e.g. 4096x2048)[/red]")
        raise typer.Exit(code=2) from None

    mgr = WorldManager()
    try:
        world_dir = mgr.world_dir(world)
    except FileNotFoundError:
        console.print(f"[red]World '{world}' not found[/red]")
        raise typer.Exit(code=1) from None

    mm = MapManager(world_dir, branch)
    planet_id = planet
    if planet_id is None:
        planets = mm.list_planets_with_maps()
        if not planets:
            console.print("[red]No map data found for this world.[/red]")
            raise typer.Exit(code=1) from None
        planet_id = planets[0]

    from dreamulator.map.export import find_mesh_file, load_surface_grid

    map_dir = mm._maps_dir(planet_id)
    mesh_file = find_mesh_file(map_dir) if map_dir is not None else None
    if map_dir is None or mesh_file is None:
        console.print(f"[red]No mesh file found for planet '{planet_id}'.[/red]")
        raise typer.Exit(code=1) from None
    mesh = load_surface_grid(mesh_file)

    meta = mm.get_map_metadata(planet_id)
    sea_level = meta.sea_level_m if meta else 0.0
    radius_km = read_radius_km(map_dir, world_dir)

    import os

    export_root = Path(os.environ.get("DREAMULATOR_EXPORT_DIR", "exports"))
    out_dir = output or (
        export_root
        / "globe"
        / (
            world
            + (f"-{branch}" if branch else "")
            + (f"-f{weather_frame}" if weather_pack is not None else "")
        )
    )

    weather = None
    if weather_pack is not None:
        if not (weather_pack / "meta.json").is_file():
            console.print(f"[red]No meta.json in {weather_pack} — is this a weather pack?[/red]")
            raise typer.Exit(code=2) from None
        from dreamulator.media.weather_conditioning import load_weather_frame

        weather = load_weather_frame(weather_pack, weather_frame, width, height)
        # The pack's own sub-solar point drives the sun (and the view-centre
        # longitude, so the lit hemisphere faces the camera) unless the user
        # pinned them on the command line or in a config file.
        if config is None:

            def _cli_flag(name: str) -> bool:
                source = ctx.get_parameter_source(name)
                return source is not None and source.name == "COMMANDLINE"

            if not _cli_flag("center_lon"):
                center_lon = weather.subsolar_lon_deg
            if not _cli_flag("sun_lon"):
                sun_lon = weather.subsolar_lon_deg
            if not _cli_flag("sun_lat"):
                sun_lat = weather.subsolar_lat_deg
        console.print(
            f"  weather pack: frame {weather_frame}/{weather.meta['frames_total'] - 1} "
            f"(t +{weather.hours:.0f} h), sub-solar "
            f"({weather.subsolar_lat_deg:+.1f}°, {weather.subsolar_lon_deg:+.1f}°)"
        )

    console.print(
        f"Synthesising cloud texture for {world}/{planet_id} "
        f"({width}×{height}, branch={branch or 'root'}, seed={seed})…"
    )
    start = time.perf_counter()

    from dreamulator.media.cloud_render import clouds_globe
    from dreamulator.media.cyclone_render import Cyclone, synthetic_cyclones

    cyclone_source_label: str | None = None
    ocean_fraction = None
    if weather_pack is not None:
        from dreamulator.gcm.weather_pack import load_pack as _load_pack
        from dreamulator.media.cloud_render import pack_ocean_fraction

        _pack_obj = _load_pack(weather_pack)
        ocean_fraction = pack_ocean_fraction(mesh, _pack_obj.lat, _pack_obj.lon, sea_level)
    if cfg.cyclones.tracks:
        cyclone_set: list[Cyclone] | None = [
            Cyclone(**track.model_dump()) for track in cfg.cyclones.tracks
        ]
        cyclone_source_label = "explicit config tracks"
    elif cyclones and weather_pack is not None:
        from dreamulator.media.cyclone_tracks import weather_cyclones_at_frame

        cyclone_set = weather_cyclones_at_frame(
            _pack_obj,
            weather_frame,
            seed=cyclone_seed,
            include_stationary=stationary_lows,
            radius_km=radius_km,
            ocean_fraction=ocean_fraction,
        )
        cyclone_source_label = "weather pack tracks (moving extratropical) + parametric tropical"
        n_extra = sum(c.kind == "extratropical" for c in cyclone_set)
        console.print(
            f"  cyclones: {len(cyclone_set)} from weather pack "
            f"({n_extra} extratropical, {len(cyclone_set) - n_extra} tropical, "
            f"seed {cyclone_seed})"
        )
    elif cyclones:
        cyclone_set = synthetic_cyclones(
            cyclone_seed,
            tropical_per_hemisphere=cfg.cyclones.tropical_per_hemisphere,
            extratropical_per_hemisphere=cfg.cyclones.extratropical_per_hemisphere,
            tropical_scale=cfg.cyclones.tropical_scale,
            extratropical_scale=cfg.cyclones.extratropical_scale,
        )
    else:
        cyclone_set = None

    atmosphere_model = (
        _atmosphere_from_world(world_dir, branch, planet_id, radius_km, cfg.atmosphere)
        if atmosphere
        else None
    )
    if atmosphere_model is not None:
        console.print(
            f"  atmosphere: star {atmosphere_model.star_temperature_k:.0f} K, "
            f"p {atmosphere_model.surface_pressure_atm:g} atm, "
            f"H {atmosphere_model.scale_height_km:.1f} km, "
            f"{cfg.atmosphere.exposure}"
        )
    eclipse_shadow = None
    if cfg.eclipse.enabled:
        from dreamulator.media.atmosphere_render import EclipseShadow

        eclipse_shadow = EclipseShadow(
            center_lon_deg=cfg.eclipse.center_lon_deg,
            center_lat_deg=cfg.eclipse.center_lat_deg,
            umbra_radius_deg=cfg.eclipse.umbra_radius_deg,
            penumbra_radius_deg=cfg.eclipse.penumbra_radius_deg,
            depth=cfg.eclipse.depth,
        )
        console.print(
            f"  eclipse: centre {cfg.eclipse.center_lat_deg:g}N "
            f"{cfg.eclipse.center_lon_deg:g}E, umbra {cfg.eclipse.umbra_radius_deg:g}°, "
            f"penumbra {cfg.eclipse.penumbra_radius_deg:g}°, depth {cfg.eclipse.depth:g}"
        )
    paths = clouds_globe(
        mesh,
        out_dir,
        radius_km=radius_km,
        sea_level_m=sea_level,
        width=width,
        height=height,
        seed=seed,
        globe_res=globe_res,
        center_lon_deg=center_lon,
        center_lat_deg=center_lat,
        sun_lon_deg=sun_lon,
        sun_lat_deg=sun_lat,
        cover_scale=cover_scale,
        cyclones=cyclone_set,
        cyclone_seed=cyclone_seed,
        cyclone_source=cyclone_source_label,
        weather=weather,
        atmosphere=atmosphere_model,
        cloud_altitude_km=cfg.atmosphere.cloud_altitude_km,
        cirrus_altitude_km=cfg.atmosphere.cirrus_altitude_km,
        cirrus_shadow_strength=cfg.atmosphere.cirrus_shadow_strength,
        eclipse_shadow=eclipse_shadow,
        cloud_shadows=cfg.atmosphere.cloud_shadows,
        sun_glint=cfg.atmosphere.sun_glint,
        water_roughness=cfg.atmosphere.water_roughness,
        multiple_scattering=cfg.atmosphere.multiple_scattering,
        atmosphere_exposure=cfg.atmosphere.exposure,
        debug=debug,
        provenance={
            "world": world,
            "branch": branch or "root",
            "planet": planet_id,
            "mesh": str(mesh_file),
        },
    )
    elapsed = time.perf_counter() - start
    for name, path in paths.items():
        console.print(f"  [green]{name}[/green] → {path} ({path.stat().st_size / 1024:.0f} KB)")
    if ocean_fraction is not None:
        # Ocean mask on the weather pack's grid: the video chain's tropical
        # genesis reads it so cyclones are born over water, not on continents.
        np.save(out_dir / "ocean_fraction.npy", ocean_fraction.astype(np.float32))
    console.print(f"  done in {elapsed:.1f}s")


def export_migrate_layout(
    world: str = typer.Argument(..., help="World name"),
    branch: str | None = typer.Option(
        None, "--branch", "-b", help="Only migrate this branch (default: all)"
    ),
    dry_run: bool = typer.Option(False, "--dry-run", help="Report moves without changing files"),
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
) -> None:
    """Move flat map artifacts into the canonical terrain/mesh/geology/climate layout."""
    from dreamulator.map.layout import migrate_maps_tree, write_world_layout_version

    _set_data_dir(data_dir)
    mgr = WorldManager()
    try:
        world_dir = mgr.world_dir(world)
    except FileNotFoundError:
        console.print(f"[red]World '{world}' not found[/red]")
        raise typer.Exit(code=1) from None

    roots = [world_dir / "maps"]
    branches_root = world_dir / "branches"
    if branch is not None:
        roots.append(branches_root / branch / "maps")
    elif branches_root.is_dir():
        roots.extend(sorted(child / "maps" for child in branches_root.iterdir() if child.is_dir()))

    moved = conflicts = 0
    for root in roots:
        if not root.is_dir():
            continue
        report = migrate_maps_tree(root, dry_run=dry_run)
        for planet, result in sorted(report.items()):
            moved += len(result["moved"])
            conflicts += len(result["conflicts"])
            for line in result["moved"]:
                console.print(f"[dim]{root.parent.name}/{planet}: {line}[/dim]")
            for line in result["conflicts"]:
                console.print(f"[yellow]conflict[/yellow] {root.parent.name}/{planet}: {line}")
    if not dry_run:
        write_world_layout_version(world_dir)
    verb = "would move" if dry_run else "moved"
    console.print(f"[green]{verb} {moved} file(s)[/green]; {conflicts} conflict(s)")
    if conflicts:
        raise typer.Exit(code=1)


def export_atlas(
    world: str = typer.Argument(help="World name"),
    maps: str = typer.Option(
        "boundary-types,crust,elevation,plates",
        "--maps",
        "-m",
        help="Comma-separated atlas sheets: boundary-types,crust,elevation,plates",
    ),
    planet: str | None = typer.Option(None, "--planet", "-p", help="Planet ID"),
    branch: str | None = typer.Option(None, "--branch", "-b", help="Branch name"),
    output: Path | None = typer.Option(
        None,
        "--output",
        "-o",
        help="Output directory (default: exports/map-atlas/<world>-<planet>)",
    ),
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
    dpi: int = typer.Option(180, "--dpi", help="Raster resolution"),
    font: Path | None = typer.Option(
        None, "--font", help="Optional CJK font file for titles and legends"
    ),
) -> None:
    """Render the standard geological atlas (GPlates-style reference sheets)."""
    _set_data_dir(data_dir)
    from dreamulator.map.atlas import ATLAS_MAPS, render_atlas
    from dreamulator.map.export import find_mesh_file, load_surface_grid

    requested = [name.strip() for name in maps.split(",") if name.strip()]
    invalid = [name for name in requested if name not in ATLAS_MAPS]
    if not requested or invalid:
        console.print(f"[red]Unknown atlas sheet(s): {', '.join(invalid) or '(none)'}[/red]")
        console.print(f"  Valid sheets: {', '.join(ATLAS_MAPS)}")
        raise typer.Exit(code=2) from None

    mgr = WorldManager()
    try:
        world_dir = mgr.world_dir(world)
    except FileNotFoundError:
        console.print(f"[red]World '{world}' not found[/red]")
        raise typer.Exit(code=1) from None
    mm = MapManager(world_dir, branch)
    planet_id = planet
    if planet_id is None:
        planets = mm.list_planets_with_maps()
        if not planets:
            console.print("[red]No map data found for this world.[/red]")
            raise typer.Exit(code=1) from None
        planet_id = planets[0]
    map_dir = mm._maps_dir(planet_id)
    mesh_file = find_mesh_file(map_dir) if map_dir is not None else None
    if mesh_file is None:
        console.print(f"[red]No mesh file found for planet '{planet_id}'.[/red]")
        raise typer.Exit(code=1) from None
    mesh = load_surface_grid(mesh_file)
    out = output or (Path("exports") / "map-atlas" / f"{world}-{planet_id}")
    console.print(
        f"Rendering {len(requested)} atlas sheet(s) for {world}/{planet_id} "
        f"({mesh.num_cells:,} cells) → {out}"
    )
    paths = render_atlas(
        mesh,
        f"{world}/{planet_id}",
        out,
        maps=tuple(requested),
        dpi=dpi,
        font_path=font,
    )
    for path in paths:
        console.print(f"  [green]{path}[/green]")


map_app.command("layers")(export_layers)
map_app.command("atlas")(export_atlas)
map_app.command("globe")(export_clouds)
map_app.command("migrate-layout")(export_migrate_layout)
from dreamulator.cli_region_grid import (  # noqa: E402
    region_export,
    region_hydrology,
    region_hydrology_build,
    region_hydrology_export,
    region_hydrology_join,
    region_hydrology_query,
    region_hydrology_refine,
    region_index,
    region_minecraft,
    region_prepare,
    region_refine,
    region_status,
)

region_app.command("pack")(export_region)
region_app.command("build")(export_build)
region_app.command("prepare")(region_prepare)
region_app.command("refine")(region_refine)
region_app.command("status")(region_status)
region_app.command("export")(region_export)
region_app.command("minecraft")(region_minecraft)
region_app.command("hydrology")(region_hydrology)
region_app.command("index")(region_index)
region_app.command("hydrology-build")(region_hydrology_build)
region_app.command("hydrology-refine")(region_hydrology_refine)
region_app.command("hydrology-join")(region_hydrology_join)
region_app.command("hydrology-export")(region_hydrology_export)
region_app.command("hydrology-query")(region_hydrology_query)


def _deprecated(fn: Callable[..., Any], new: str) -> Callable[..., Any]:
    """The same command under its old path, with a pointer to the new one."""

    @functools.wraps(fn)
    def wrapper(*args: Any, **kwargs: Any) -> Any:
        console.print(f"[yellow]deprecated path: use `dreamulator {new}`[/yellow]")
        return fn(*args, **kwargs)

    return wrapper


from dreamulator.cli_export_canvas import (  # noqa: E402
    backfill_mesh_sea_lake,
    canvas_app,
)

for _old, _fn, _new in (
    ("layers", export_layers, "map layers"),
    ("globe", export_clouds, "map globe"),
    ("clouds", export_clouds, "map globe"),
    ("region", export_region, "region pack"),
    ("build", export_build, "region build"),
    ("render", export_render, "render"),
):
    export_app.command(_old, hidden=True)(_deprecated(_fn, _new))

_legacy_canvas = typer.Typer(help="Deprecated: `dreamulator canvas`.", no_args_is_help=True)
for _cmd in canvas_app.registered_commands:
    _name = _cmd.name or ""
    assert _cmd.callback is not None
    _legacy_canvas.command(_name, hidden=True)(_deprecated(_cmd.callback, f"canvas {_name}"))


def _legacy_mesh_sea_lake(
    canvas: Path = typer.Argument(help="Canvas directory (canvas.json)"),
    data_dir: Path | None = typer.Option(None, "--data-dir", help="Worlds data directory"),
) -> None:
    """Backfill the mesh sea-class lake field on one planned canvas."""
    backfill_mesh_sea_lake(canvas, data_dir)


_legacy_canvas.command("mesh-sea-lake", hidden=True)(
    _deprecated(_legacy_mesh_sea_lake, "canvas plan <world> --backfill mesh-sea-lake")
)
export_app.add_typer(_legacy_canvas, name="canvas", hidden=True)
