"""Monthly temperature & wind validation against NCEP monthly climatology.

Reads the saved climate on the Earth validation mesh and compares the
model's monthly surface temperature / zonal wind (u) / meridional wind (v)
against the NCEP Reanalysis monthly long-term means (sigma 0.995 surface level,
``<workdir>/climatology/ncep_{air,uwnd,vwnd}.mon.ltm.nc``).  This fills the
"monthly accuracy" gap the annual metrics cannot see: the seasonal cycle shape,
the monsoon wind reversal, and the mid-latitude westerly belt.

Two apertures, combined:

- **Global (zonal-mean)** — model vs NCEP per 2.5° latitude band, 12 months:
  RMSE, R2, and spatial correlation for T / u / v.
- **Station** — the 26 reference stations' monthly T (annual-mean / amplitude /
  phase errors), reusing ``station_diagnostics.py``.

Usage::

    uv run python scripts/climate/diagnose_monthly_validation.py
    uv run python scripts/climate/diagnose_monthly_validation.py --world-dir data/worlds
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from station_diagnostics import STATIONS  # noqa: E402

from dreamulator.map.export import load_climate_monthly  # noqa: E402
from dreamulator.map.layout import PlanetLayout  # noqa: E402
from dreamulator.validate_climate import load_saved_model_climate  # noqa: E402

_NCEP_DIR = Path(__file__).resolve().parents[2] / "private" / "tmp" / "climatology"


def _load_ncep_zonal(directory: Path, var: str) -> tuple[np.ndarray, np.ndarray]:
    """Return (zonal_mean, lat) from the NCEP monthly file for ``var``.

    ``var`` is the NCEP variable name (air / uwnd / vwnd); zonal_mean shape
    (12, 73) = month × latitude (90 … -90, 2.5° steps).
    """
    import xarray as xr

    # decode_times=False: we index months by array position (0 = January), not
    # by the calendar time axis, and the pre-1582 cftime decoding warns.
    ds = xr.open_dataset(directory / f"ncep_{var}.mon.ltm.nc", decode_times=False)
    lat = np.asarray(ds["lat"].values, dtype=np.float64)
    zm = ds[var].mean(dim="lon").values  # (12, 73)
    ds.close()
    return np.asarray(zm, dtype=np.float64), lat


def _model_zonal(field: np.ndarray, lat: np.ndarray, n_lat: int) -> np.ndarray:
    """Bin a model monthly field (N, 12) into 2.5° latitude bands → (12, n_lat).

    Bands match the NCEP grid (90 … -90). The input is already in calendar order.
    """
    idx = np.clip(((90.0 - lat) / 2.5).astype(int), 0, n_lat - 1)
    out = np.zeros((12, n_lat), dtype=np.float64)
    for m in range(12):
        np.add.at(out[m], idx, field[:, m])
    counts = np.bincount(idx, minlength=n_lat).astype(np.float64)
    return np.divide(out, counts[None, :], out=np.full_like(out, np.nan), where=counts[None, :] > 0)


def _rmse_r2(a: np.ndarray, b: np.ndarray) -> tuple[float, float]:
    a = a.ravel()
    b = b.ravel()
    m = np.isfinite(a) & np.isfinite(b)
    a, b = a[m], b[m]
    rmse = float(np.sqrt(np.mean((a - b) ** 2)))
    r2 = float(np.corrcoef(a, b)[0, 1] ** 2)
    return rmse, r2


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--world", default="earth")
    parser.add_argument("--planet", default="planet_earth")
    parser.add_argument("--branch", default="climate-dev", help="empty string for root world")
    parser.add_argument("--world-dir", default="data/worlds")
    parser.add_argument(
        "--observations", type=Path, default=_NCEP_DIR, help="NCEP climatology directory"
    )
    args = parser.parse_args()

    import msgpack

    root = Path(__file__).resolve().parents[2]
    world_dir = root / args.world_dir / args.world
    try:
        mesh, map_dir, scope, metadata = load_saved_model_climate(
            world_dir, args.planet, args.branch or None
        )
        t_model, _ = load_climate_monthly(map_dir)
    except (OSError, ValueError) as error:
        parser.error(str(error))
    monthly = PlanetLayout.for_planet(map_dir).read_path("climate_monthly_msgpack")
    if monthly is None:
        parser.error("The saved climate does not contain a monthly bundle.")
    pack = msgpack.unpackb(monthly.read_bytes())
    if t_model.shape != (mesh.num_cells, 12) or pack.get("num_cells") != mesh.num_cells:
        parser.error("The monthly climate bundle does not match the mesh.")
    # The model bundle bins the year starting at the northern spring equinox.
    month_zero = pack.get("month_0", "vernal_equinox")
    if month_zero not in {"vernal_equinox", "january"}:
        parser.error(f"Unknown monthly climate calendar: {month_zero}")
    january = 10 if month_zero == "vernal_equinox" else 0
    calendar_order = (np.arange(12) + january) % 12
    t_model = t_model[:, calendar_order]
    comparisons = [("temperature", t_model, "air")]
    if all(f"wind_{direction}_monthly" in pack for direction in ("east", "north")):
        for direction, name, var in (
            ("east", "zonal wind u", "uwnd"),
            ("north", "meridional wind v", "vwnd"),
        ):
            key = f"wind_{direction}"
            raw = np.frombuffer(pack[f"{key}_monthly"], dtype="<i2").reshape(mesh.num_cells, 12)
            wind = raw * pack[f"{key}_scale"] + pack[f"{key}_offset"]
            comparisons.append((name, wind[:, calendar_order], var))
    else:
        print("The saved climate has no monthly wind fields. Scoring temperature.")
    solver = metadata.get("climate_solver") or "unknown solver"
    print(f"Saved climate from {scope.name} ({solver}).")
    lat = np.array([c.lat for c in mesh.cells], dtype=np.float64)

    n_lat = 73
    print("\n=== Monthly zonal-mean vs NCEP (RMSE | R2) ===")
    for name, model, var in comparisons:
        try:
            obs, _ = _load_ncep_zonal(args.observations, var)
        except OSError as error:
            parser.error(str(error))
        mdl = _model_zonal(model, lat, n_lat)
        rmse, r2 = _rmse_r2(mdl, obs)
        print(f"  {name:<16} RMSE={rmse:>8.2f}  R2={r2:.3f}")

    # Per-month RMSE for temperature (the seasonal-cycle shape).
    obs_t, _ = _load_ncep_zonal(args.observations, "air")
    mdl_t = _model_zonal(t_model, lat, n_lat)
    print("\n=== Monthly temperature RMSE by month (model vs NCEP) ===")
    months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
    for j in range(12):
        r, _ = _rmse_r2(mdl_t[j], obs_t[j])
        print(f"  {months[j]:<3} RMSE={r:>6.2f} C", end="")
    print()

    # Station aperture (annual-mean / amplitude / phase of monthly T).
    print("\n=== Station monthly T (26 stations, model - observed) ===")
    xyz = np.array([[c.x, c.y, c.z] for c in mesh.cells])
    rows = []
    for s in STATIONS:
        p = np.array(
            [
                np.cos(np.radians(s["lat"])) * np.cos(np.radians(s["lon"])),
                np.sin(np.radians(s["lat"])),
                np.cos(np.radians(s["lat"])) * np.sin(np.radians(s["lon"])),
            ]
        )
        gi = int(np.argmax(xyz @ p))
        mcal = t_model[gi]
        obs = np.array(s["t"])
        rows.append(
            (
                s["koppen"][0],
                mcal.mean() - obs.mean(),
                (mcal.max() - mcal.min()) / 2 - (obs.max() - obs.min()) / 2,
            )
        )
    for g in "ABCDE":
        sel = [r for r in rows if r[0] == g]
        if sel:
            print(
                f"  {g}: n={len(sel):>2}  meanE={np.mean([r[1] for r in sel]):>6.1f} "
                f"ampE={np.mean([r[2] for r in sel]):>6.1f}"
            )


if __name__ == "__main__":
    main()
