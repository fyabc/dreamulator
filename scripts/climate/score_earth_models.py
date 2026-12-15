"""Screen saved Earth EBM and paired EPS climates against the same NOAA references."""

from __future__ import annotations

import argparse
import calendar
import json
import platform
import time
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Literal

import msgpack
import numpy as np
from netCDF4 import Dataset, num2date

from dreamulator.gcm import earth_evaluation
from dreamulator.gcm.cvt_area import CvtPrecipitationCoverage, cvt_precipitation_coverage
from dreamulator.gcm.earth_evaluation import (
    CONTINENTS,
    OCEAN_BASINS,
    box_mask,
    march_equinox_means,
    observation_to_t21,
    orbit_phase_weights,
    score_error,
    t21_evaluation_grid,
    time_overlap,
)
from dreamulator.gcm.fields import file_sha256
from dreamulator.gcm.seasonal_validation import DAY_S, seasonal_windows
from dreamulator.map.export import decode_mesh_payload, load_climate_monthly
from dreamulator.map.layout import PlanetLayout
from dreamulator.map.mesh_columns import MESH_FORMAT, unpack_columns
from dreamulator.result_contract import REFERENCE_MONTH_DAYS
from scripts.climate.gcm import earth_surface_reports
from scripts.climate.gcm.earth_surface_reports import read_paired_browser_surface

if TYPE_CHECKING:
    from dreamulator.gcm.native_partition import GaussianParentPartition

PERIOD = (1981, 2010)
NCEP = "https://downloads.psl.noaa.gov/Datasets/ncep.reanalysis.derived/surface_gauss/air.2m.mon.mean.nc"
GPCP = "https://downloads.psl.noaa.gov/Datasets/gpcp/precip.mon.ltm.1981-2010.nc"
NCEP_SLP = "https://downloads.psl.noaa.gov/Datasets/ncep.reanalysis.derived/surface/slp.mon.mean.nc"
SCORED_FIELDS = ("temperature_c", "precipitation_mm_day")


@dataclass(frozen=True)
class NativeObservation:
    """Calendar-month climatology on the observation product's own footprints."""

    monthly: np.ndarray
    latitude_edges: np.ndarray
    longitude_edges: np.ndarray
    source: Path
    units: str


def read_field(field: np.ndarray) -> np.ndarray:
    """Require full coverage and decode every supplied sample to float64."""
    values = np.asarray(field, dtype=np.float64)
    if np.ma.getmaskarray(field).any() or not np.isfinite(values).all():
        raise ValueError("Scored fields must contain finite values over the full grid")
    return values


def read_native_observations(
    ncep: Path, gpcp: Path, slp: Path | None = None
) -> tuple[dict[str, NativeObservation], np.ndarray]:
    """Read the verified 1981–2010 climatologies before any spatial remapping."""
    years = range(PERIOD[0], PERIOD[1] + 1)
    dates = [(year, month) for year in years for month in range(1, 13)]
    days = np.array([calendar.monthrange(year, month)[1] for year, month in dates]).reshape(-1, 12)
    with Dataset(ncep) as ds:
        air = ds["air"]
        clock = ds["time"]
        stamps = num2date(clock[:], clock.units, getattr(clock, "calendar", "standard"))
        keep = [i for i, stamp in enumerate(stamps) if PERIOD[0] <= stamp.year <= PERIOD[1]]
        if (
            [(stamps[i].year, stamps[i].month) for i in keep] != dates
            or air.units != "degK"
            or air.level_desc != "2 m"
            or air.dimensions != ("time", "lat", "lon")
        ):
            raise ValueError("Expected complete NCEP/NCAR Reanalysis 1 monthly 2 m air temperature")
        lat, lon = read_field(ds["lat"][:]), read_field(ds["lon"][:])
        mu, weights = np.polynomial.legendre.leggauss(len(lat))
        np.testing.assert_allclose(lat[::-1], np.degrees(np.arcsin(mu)), atol=1e-4, rtol=0)
        step = 360 / len(lon)
        np.testing.assert_allclose(lon, np.arange(len(lon)) * step, atol=1e-8, rtol=0)
        lat_edges = np.degrees(np.arcsin(np.clip(np.r_[-1, -1 + np.cumsum(weights)], -1, 1)))
        lat_edges[-1] = 90.0
        lon_edges = (np.arange(len(lon) + 1) - 0.5) * step
        data = read_field(air[keep, ::-1, :]).reshape(len(years), 12, len(lat), len(lon))
        air_monthly = np.einsum("ymij,ym->mij", data, days) / days.sum(axis=0)[:, None, None]
        temperature = NativeObservation(air_monthly - 273.15, lat_edges, lon_edges, ncep, "degC")
    with Dataset(gpcp) as ds:
        clock = ds["time"]
        months = num2date(ds[clock.climatology][:], clock.units)
        if (
            ds.version != "V2.3"
            or ds["precip"].units != "mm/day"
            or [(a.year, a.month, b.year, b.month) for a, b in months]
            != [(PERIOD[0], m, PERIOD[1], m) for m in range(1, 13)]
        ):
            raise ValueError("Expected January-first GPCP V2.3 for the same reference period")
        np.testing.assert_array_equal(ds["lat"][:], np.arange(-88.75, 90, 2.5))
        np.testing.assert_array_equal(ds["lon"][:], np.arange(1.25, 360, 2.5))
        np.testing.assert_array_equal(ds["valid_yr_count"][:], 30)
        rain = NativeObservation(
            read_field(ds["precip"][:]),
            np.arange(-90, 91, 2.5),
            np.arange(0, 361, 2.5),
            gpcp,
            "mm/day",
        )
    fields = {"temperature_c": temperature, "precipitation_mm_day": rain}
    if slp is not None:
        fields["slp_annual_hpa"] = read_native_slp(slp, dates, days)
    return fields, days.mean(axis=0)


def read_native_slp(
    path: Path, dates: list[tuple[int, int]], days: np.ndarray
) -> NativeObservation:
    """Read calendar-month normals of sea-level pressure on the NCEP grid."""
    with Dataset(path) as ds:
        var, time = ds["slp"], ds["time"]
        stamps = num2date(time[:], time.units, getattr(time, "calendar", "standard"))
        keep = [i for i, stamp in enumerate(stamps) if PERIOD[0] <= stamp.year <= PERIOD[1]]
        if (
            [(stamps[i].year, stamps[i].month) for i in keep] != dates
            or var.units not in ("Pa", "Pascals", "millibars", "hPa")
            or var.dimensions != ("time", "lat", "lon")
        ):
            raise ValueError("Expected NOAA sea-level pressure for all 360 reference months")
        np.testing.assert_array_equal(ds["lat"][:], np.arange(90, -91, -2.5))
        np.testing.assert_array_equal(ds["lon"][:], np.arange(0, 360, 2.5))
        pressure_to_hpa = 0.01 if var.units in ("Pa", "Pascals") else 1.0
        values = read_field(var[keep, ::-1, :]).reshape(days.shape[0], 12, 73, 144)
        monthly = np.einsum("ymij,ym->mij", values, days) * (
            pressure_to_hpa / days.sum(axis=0)[:, None, None]
        )
        latitude_edges = np.r_[-90, np.arange(-88.75, 90, 2.5), 90]
        longitude_edges = np.arange(-1.25, 360, 2.5)
    return NativeObservation(monthly, latitude_edges, longitude_edges, path, "hPa")


def observations_on_t21(
    grid: GaussianParentPartition, fields: dict[str, NativeObservation], month_days: np.ndarray
) -> dict[str, np.ndarray]:
    """Use the same observed values for area-overlap scoring and equinox-relative months."""
    mapped = {}
    for name, source in fields.items():
        monthly = observation_to_t21(
            grid, source.monthly, source.latitude_edges, source.longitude_edges
        )
        seasonal = march_equinox_means(monthly, month_days)
        if name == "slp_annual_hpa":
            mapped[name] = seasonal.mean(axis=0)
            mapped["slp_monthly_hpa"] = seasonal
        else:
            mapped[name] = seasonal
    return mapped


def _mesh_columns(path: Path) -> dict[str, list]:
    payload = decode_mesh_payload(path.read_bytes())
    if payload.get("format") == MESH_FORMAT:
        return unpack_columns(payload)
    cells = payload["cells"]
    if not cells:
        raise ValueError("Empty climate evaluation mesh")
    return {key: [cell.get(key) for cell in cells] for key in cells[0]}


def ebm_climate(
    grid: GaussianParentPartition,
    map_dir: Path,
    earth_geometry: Path,
    cache: Path,
    *,
    include_slp: bool = False,
) -> tuple[dict[str, np.ndarray], np.ndarray, dict[str, object]]:
    """Read float32 climate and area-aggregate the exact Earth CVT footprints."""
    layout = PlanetLayout.for_planet(map_dir)
    model_path = layout.read_path("mesh_combined") or layout.path("mesh_combined")
    model = _mesh_columns(model_path)
    root = _mesh_columns(earth_geometry)
    for name in ("lat", "lon", "id", "elevation"):
        np.testing.assert_array_equal(root[name], model[name])
    lat, lon = read_field(root["lat"]), read_field(root["lon"])
    water_class = np.asarray(root["water_class"])
    model_water_class = np.asarray(model["water_class"])
    if not np.isin([water_class, model_water_class], ("ocean", "land")).all():
        raise ValueError("Earth geometry must define the reference surface mask")
    monthly_path = layout.read_path("climate_monthly_msgpack") or layout.path(
        "climate_monthly_msgpack"
    )
    with monthly_path.open("rb") as stream:
        metadata = msgpack.unpack(stream)
        if metadata.get("month_0") != "vernal_equinox":
            raise ValueError("Expected twelve Earth EBM months starting at the vernal equinox")
    temp, rain = load_climate_monthly(map_dir)
    if (
        temp.shape != (len(lat), 12)
        or rain.shape != temp.shape
        or (rain < 0).any()
        or not np.isfinite(temp).all()
        or not np.isfinite(rain).all()
    ):
        raise ValueError("Invalid Earth EBM monthly fields")
    if cache.is_file():
        coverage = CvtPrecipitationCoverage.load(cache, grid, lat, lon)
    else:
        coverage = cvt_precipitation_coverage(grid, lat, lon)
        coverage.save(cache)
    area = coverage.cells.area_km2
    overlap = coverage.cells.overlap_km2.T
    stacked = np.column_stack((temp, rain / REFERENCE_MONTH_DAYS, water_class == "land"))
    transferred = overlap @ stacked
    np.testing.assert_allclose(transferred.sum(axis=0), area @ stacked, rtol=1e-11, atol=1e-5)
    np.testing.assert_allclose(area.sum(), grid.area_km2.sum(), rtol=1e-12, atol=0)
    fields = transferred / grid.area_km2[:, None]
    mask_difference = water_class != model_water_class
    result = {"temperature_c": fields[:, :12].T, "precipitation_mm_day": fields[:, 12:24].T}
    if include_slp:
        pressure = model.get("slp_annual_hpa")
        if pressure is not None:
            valid = np.isfinite(values := np.asarray(pressure, dtype=float))
            covered = overlap @ valid.astype(float)
            result["slp_annual_hpa"] = np.divide(
                overlap @ np.where(valid, values, 0.0),
                covered,
                out=np.full_like(covered, np.nan),
                where=covered > 0,
            )
    return (
        result,
        np.clip(fields[:, 24], 0, 1),
        {
            **coverage.metadata,
            "ebm_land_mask_different_cells": int(mask_difference.sum()),
            "ebm_land_mask_different_area_fraction": float(
                area[mask_difference].sum() / area.sum()
            ),
        },
    )


def stock_orbit_weights(
    manifest: dict,
    count: int,
    orbit_count: int,
    *,
    orbit_start: Literal["vernal", "restart"] = "vernal",
) -> tuple[np.ndarray, list[list[float]]]:
    """Select complete orbits and keep all monthly bins anchored to the equinox."""
    clock = manifest["stockCalendar"]
    step_s = clock["stepS"]
    if (
        step_s <= 0
        or DAY_S % step_s
        or manifest.get("format") != "dreamulator-eps-seasonal-comparison-v6"
    ):
        raise ValueError("Expected the verified native T21 clock and complete reporting days")
    edges = np.arange(count + 1) * DAY_S
    windows = seasonal_windows(
        start_step=clock["startStep"],
        step_s=step_s,
        steps_per_orbit=clock["stepsPerOrbit"],
        eccentricity=manifest["eccentricity"],
        periapsis_longitude_deg=manifest["periapsisSolarLongitudeDeg"],
        epoch_mean_anomaly_deg=manifest["epochMeanAnomalyDeg"],
        covered_from_s=0,
        covered_until_s=float(edges[-1]),
    )
    period_s = step_s * clock["stepsPerOrbit"]
    equinoxes = [window.start_s for window in windows if window.longitude_deg == 0]
    if orbit_start == "restart":
        starts = [i * period_s for i in range(int(edges[-1]) // period_s)]
    else:
        starts = [start for start in equinoxes if 0 <= start <= edges[-1] - period_s]
    if orbit_count < 1 or len(starts) < orbit_count:
        raise ValueError(f"Requested {orbit_count} orbits, found {len(starts)} complete orbits")
    starts = starts[-orbit_count:]
    if orbit_start == "restart":
        by_orbit = np.stack(
            [orbit_phase_weights(edges, start, period_s, equinoxes[0]) for start in starts]
        )
    else:
        by_orbit = np.stack(
            [time_overlap(edges, np.linspace(start, start + period_s, 13)) for start in starts]
        )
    return by_orbit, [[start / DAY_S, (start + period_s) / DAY_S] for start in starts]


def native_climate(
    grid: GaussianParentPartition,
    path: Path,
    manifest: dict,
    orbit_count: int = 1,
    *,
    paired_days: int | None = None,
    orbit_start: Literal["vernal", "restart"] = "vernal",
) -> tuple[dict[str, np.ndarray], np.ndarray, dict[str, object]]:
    """Read the saved native grid and average the same complete orbits used by its pair."""
    clock = manifest["stockCalendar"]
    with np.load(path, allow_pickle=False) as data:
        mu, _ = np.polynomial.legendre.leggauss(grid.shape[0])
        np.testing.assert_allclose(data["lat"][::-1], np.degrees(np.arcsin(mu)), atol=1e-5, rtol=0)
        np.testing.assert_allclose(data["lon"], grid.longitude[: grid.shape[1]], atol=1e-8, rtol=0)
        archive_days = len(data["time"])
        count = archive_days if paired_days is None else min(archive_days, paired_days)
        by_orbit, windows = stock_orbit_weights(
            manifest, count, orbit_count, orbit_start=orbit_start
        )
        stride = DAY_S // clock["stepS"]
        np.testing.assert_array_equal(data["time"], np.arange(1, archive_days + 1) * stride - 1)
        weights = by_orbit.mean(axis=0)

        def field(name: str) -> np.ndarray:
            values = data[name]
            if values.shape != (archive_days, *grid.shape):
                raise ValueError(f"Native {name} does not cover the daily T21 grid")
            return read_field(values[:count, ::-1, :]).reshape(count, -1)

        rain = (field("prc") + field("prl")) * (1_000 * DAY_S)
        if (rain < 0).any():
            raise ValueError("Unexpected negative native total precipitation")
        temperature = field("tas") - 273.15
        land = field("lsm")
        if not ((land[0] >= 0) & (land[0] <= 1)).all() or not (land == land[0]).all():
            raise ValueError("Native land fraction is invalid or varies during the archive")
        area_weight = grid.area_km2 / grid.area_km2.sum()
        diagnostic_fields = {
            "air_temperature_c": temperature,
            "precipitation_mm_day": rain,
            "net_toa_w_m2": field("rst") + field("rlut"),
            "sea_ice_fraction": field("sic"),
        }
        history = {
            name: by_orbit @ (field_values @ area_weight)
            for name, field_values in diagnostic_fields.items()
        }
        result = {"temperature_c": weights @ temperature, "precipitation_mm_day": weights @ rain}
        if "psl" in data:
            # Pyburn's SLP diagnostic retains Pa even when its metadata says hPa.
            result["slp_annual_hpa"] = (weights.mean(axis=0) @ field("psl")) / 100
    return (
        result,
        land[0],
        {
            "reported_days": count,
            "archive_reported_days": archive_days,
            "archive_start_stock_step": clock["startStep"],
            "orbit_start": orbit_start,
            "scored_orbits_elapsed_days": windows,
            "monthly_global_net_toa_w_m2": history["net_toa_w_m2"].mean(axis=0).tolist(),
            "monthly_global_sea_ice_fraction": history["sea_ice_fraction"].mean(axis=0).tolist(),
            "monthly_global_diagnostics_by_orbit": {k: v.tolist() for k, v in history.items()},
        },
    )


def score_regions(
    grid: GaussianParentPartition,
    land: np.ndarray,
    fields: dict[str, np.ndarray],
    refs: dict[str, np.ndarray],
) -> dict[str, object]:
    """Score every arm on identical Earth land, ocean and coastal footprints."""
    lat, lon, area = grid.latitude, (grid.longitude + 180) % 360 - 180, grid.area_km2
    interior, ocean = land >= 0.9, land <= 0.1
    masks = {
        "global": np.ones_like(interior),
        "land_interior": interior,
        "open_ocean": ocean,
        "coast": ~(interior | ocean),
    }
    land_regions = {name: interior & box_mask(lat, lon, box) for name, box in CONTINENTS.items()}
    ocean_regions = {name: ocean & box_mask(lat, lon, box) for name, box in OCEAN_BASINS.items()}
    scores = {}
    for name, mask in (masks | land_regions | ocean_regions).items():
        scores[name] = {
            "area_fraction": float(area[mask].sum() / area.sum()),
            **{
                field: asdict(score_error(fields[field], refs[field], area * mask))
                for field in SCORED_FIELDS
            },
        }
    averages = {}
    for label, regions in (
        ("continents_equal_weight", land_regions),
        ("basins_equal_weight", ocean_regions),
    ):
        averages[label] = {
            field: {
                metric: float(np.mean([scores[r][field][metric] for r in regions]))
                for metric in ("bias", "annual_rmse", "monthly_rmse", "amplitude_rmse")
            }
            for field in SCORED_FIELDS
        }
    return {"regions": scores, **averages}


def main() -> None:
    """Run a read-only comparison and write the scorecard and mapped fields."""
    parser = argparse.ArgumentParser(description=__doc__)
    for name in (
        "ebm-map",
        "earth-geometry",
        "native-daily",
        "native-manifest",
        "ncep",
        "gpcp",
        "output-dir",
    ):
        parser.add_argument(f"--{name}", type=Path, required=True)
    parser.add_argument(
        "--plot",
        action=argparse.BooleanOptionalAction,
        default=True,
        help="export per-model images (requires Matplotlib and a Chinese font)",
    )
    parser.add_argument("--ncep-slp", type=Path, help="monthly NCEP sea-level pressure")
    parser.add_argument(
        "--reference-layers", type=Path, help="Earth terrain and observed Köppen PNGs"
    )
    parser.add_argument("--native-orbits", type=int, default=1, help="latest complete EPS orbits")
    parser.add_argument(
        "--orbit-start",
        choices=("vernal", "restart"),
        default="vernal",
        help="align complete orbits to spring equinox or the first report's start",
    )
    parser.add_argument("--browser-checkpoints", type=Path)
    parser.add_argument("--stock-request", type=Path)
    parser.add_argument("--native-pair", type=Path, help="receipt from prepare_earth_eps_pair")
    args = parser.parse_args()
    pair_inputs = (args.browser_checkpoints, args.stock_request, args.native_pair)
    if any(pair_inputs) and not all(pair_inputs):
        parser.error(
            "--browser-checkpoints, --stock-request and --native-pair must be supplied together"
        )
    started = time.perf_counter()
    out = args.output_dir
    out.mkdir(parents=True, exist_ok=True)
    grid = t21_evaluation_grid()
    native_refs, month_days = read_native_observations(args.ncep, args.gpcp, args.ncep_slp)
    refs = observations_on_t21(grid, native_refs, month_days)
    print("Aligned the 1981–2010 Earth references", flush=True)
    manifest = json.loads(args.native_manifest.read_text(encoding="utf-8"))
    daily_browser = browser_source = None
    if args.browser_checkpoints is not None:
        daily_browser, browser_source = read_paired_browser_surface(
            grid,
            args.browser_checkpoints,
            args.stock_request,
            args.native_pair,
            args.native_manifest,
            args.native_daily,
        )
    browser_days = len(daily_browser["temperature_c"]) if daily_browser is not None else None
    eps, eps_land, eps_window = native_climate(
        grid,
        args.native_daily,
        manifest,
        args.native_orbits,
        paired_days=browser_days,
        orbit_start=args.orbit_start,
    )
    warm = manifest.get("nativeWarmRestartSha256") or (
        browser_source and browser_source["native_pair"].get("nativeWarmRestartSha256")
    )
    native_status = "restart_complete_orbits" if warm else "cold_start_complete_orbit"
    print(f"Aligned {args.native_orbits} complete native EPS orbit(s)", flush=True)
    ebm, land, geometry = ebm_climate(
        grid,
        args.ebm_map,
        args.earth_geometry,
        out / "cvt-to-t21.npz",
        include_slp=args.ncep_slp is not None,
    )
    print("Area-aggregated the saved Earth EBM", flush=True)
    arms = {"ebm": ebm, "native_eps_t21": eps}
    browser_score: dict[str, object] = {
        "status": "unavailable",
        "reason": "Needs a full orbit with matched Earth forcing and both scored fields",
    }
    if daily_browser is not None and browser_days is not None:
        count = int(eps_window["reported_days"])
        by_orbit, _ = stock_orbit_weights(
            manifest, count, args.native_orbits, orbit_start=args.orbit_start
        )
        weights = by_orbit.mean(axis=0)
        browser = {name: weights @ daily_browser[name][:count] for name in SCORED_FIELDS}
        if "slp_hpa" in daily_browser:
            browser["slp_annual_hpa"] = weights.mean(axis=0) @ daily_browser["slp_hpa"][:count]
        arms["browser_eps_t21"] = browser
        browser_score = {
            "status": "paired_complete_orbits",
            "source": browser_source,
            "archive_reported_days": browser_days,
            "orbit_start": args.orbit_start,
            "scored_orbits_elapsed_days": eps_window["scored_orbits_elapsed_days"],
            **score_regions(grid, land, browser, refs),
            "paired_native_difference": score_regions(grid, land, browser, eps),
        }
    np.savez_compressed(
        out / "fields.npz",
        lat_bounds=np.degrees(np.arcsin(grid.mu_edges)),
        lon_bounds=(np.arange(65) - 0.5) * 360 / 64,
        area_km2=grid.area_km2.reshape(grid.shape),
        reference_land_fraction=land.reshape(grid.shape),
        native_land_fraction=eps_land.reshape(grid.shape),
        **{
            f"{arm}_{name}": value.reshape(*value.shape[:-1], *grid.shape)
            for arm, fields in ({"reference": refs} | arms).items()
            for name, value in fields.items()
        },
    )
    input_paths = [
        args.earth_geometry,
        args.native_daily,
        args.native_manifest,
        args.ncep,
        args.gpcp,
    ]
    if args.browser_checkpoints is not None:
        input_paths.extend([args.stock_request, args.native_pair])
    layout = PlanetLayout.for_planet(args.ebm_map)
    if args.ncep_slp is not None:
        input_paths.append(args.ncep_slp)
    if args.reference_layers is not None:
        input_paths.extend(
            args.reference_layers / filename for filename in ("terrain.png", "koppen.png")
        )
    input_paths.extend(
        path
        for key in (
            "climate_monthly_msgpack",
            "climate_monthly_npz",
            "mesh_combined",
            "climate_metadata_json",
        )
        if (path := layout.read_path(key)) is not None
    )
    ebm_metadata = layout.read_path("climate_metadata_json")
    report = {
        "format": "dreamulator-earth-climate-screen-v1",
        "status": "screening",
        "reference": {
            "period": PERIOD,
            "temperature": NCEP,
            "precipitation": GPCP,
            "sea_level_pressure": NCEP_SLP if args.ncep_slp is not None else None,
            "calendar_month_days": month_days.tolist(),
        },
        "conventions": {
            "grid": "T21 Gaussian cell footprints (32 latitudes × 64 longitudes, south first)",
            "season": "12 equal bins from vernal equinox, approximated by March 20 UTC for NOAA",
            "surface_mask": "Earth CVT water_class, >=90% land, <=10% ocean, otherwise coastal",
            "temperature": "Reference and EPS measure 2 m. EBM diagnoses near-surface air.",
            "precipitation": "total liquid-water equivalent rate, mm/day",
            "sea_level_pressure": "Annual absolute SLP in hPa where supplied, for visualization",
        },
        "earth_surface": {
            "radius_km": grid.radius_km,
            "cvt_transfer": geometry,
            "eps_mean_absolute_land_fraction_difference": float(
                np.average(abs(eps_land - land), weights=grid.area_km2)
            ),
        },
        "arms": {
            "ebm": {
                "status": "saved_parametric_climatology",
                "effective_metadata": json.loads(ebm_metadata.read_text(encoding="utf-8"))
                if ebm_metadata is not None
                else None,
                **score_regions(grid, land, ebm, refs),
            },
            "native_eps_t21": {
                "status": native_status,
                "effective_manifest": manifest,
                "window": eps_window,
                **score_regions(grid, land, eps, refs),
            },
            "browser_eps_t21": browser_score,
        },
        "inputs_sha256": {str(path): file_sha256(path) for path in input_paths},
        "code_sha256": {
            "score_earth_models.py": file_sha256(Path(__file__)),
            "earth_evaluation.py": file_sha256(Path(earth_evaluation.__file__)),
            "earth_surface_reports.py": file_sha256(Path(earth_surface_reports.__file__)),
        },
        "mapped_fields_sha256": file_sha256(out / "fields.npz"),
        "runtime": {
            "python": platform.python_version(),
            "platform": platform.platform(),
            "numpy": np.__version__,
            "evaluation_wall_s": time.perf_counter() - started,
        },
    }
    (out / "report.json").write_text(
        json.dumps(report, indent=2, allow_nan=False) + "\n", encoding="utf-8"
    )
    if args.plot:
        from scripts.climate.gcm.render_earth_evaluation import (
            TITLE,
            draw_climate_comparison,
            export_climate_pngs,
            export_native_references,
        )

        export_climate_pngs(out, grid, land, {"reference": refs} | arms, args.reference_layers)
        export_native_references(out, native_refs, month_days, PERIOD)
        experiment = "续跑" if warm else "冷启动"
        labels = {
            **TITLE,
            "native_eps_t21": f"原生 EPS T21 · {experiment} · {args.native_orbits} 轨道",
        }
        for name, fields in arms.items():
            draw_climate_comparison(
                out / name / "comparison.png", grid, land, refs, fields, labels[name]
            )


if __name__ == "__main__":
    main()
