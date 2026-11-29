"""Summarise an ExoPlaSim NetCDF run into comparable diagnostics.

Extracts the quantities the offline-oracle comparisons need (jet latitude and
strength, Hadley-cell poleward boundary via the mass streamfunction, thermal
gradients, eddy variance) from a postprocessed ``MOST.?????.nc`` file.  Pure
netCDF4 + numpy; no ExoPlaSim import.

Conventions:

- ``ua``/``va`` are (time, lev, lat, lon) in m/s on the model's sigma levels;
  the *lowest* model level is the last ``lev`` index (sigma closest to 1).
- The Hadley boundary is the first sign change of the Eulerian mass
  streamfunction poleward of the cell core at the level of maximum
  overturning (ported from the PoC ``analyse_streamfunction.py`` fix —
  the velocity-potential ``psi`` variable must not be used; its zero line
  tracks the ITCZ, not the cell boundary).
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from pathlib import Path

import netCDF4
import numpy as np

_G = 9.80665  # m/s²; only affects streamfunction *magnitude*, not its sign
_2PI = 2.0 * np.pi

# A wind field whose maximum stays below this is "dead" — the signature of a
# unit/config bug (the 2026-10-05 radius bug produced ~1e-5 m/s).
WIND_ALIVE_THRESHOLD_MS = 1.0


def _tail(a: np.ndarray, n: int, axis: int = 0) -> np.ndarray:
    n = min(n, a.shape[axis])
    return a[-n:]


def surface_height_m(ds: Any, gravity_m_s2: float) -> np.ndarray:
    """GCM surface height (m) from an output's ``sg`` geopotential, in file row order.

    The model's orography is fixed, but the first record of a run continued from
    a restart does not carry it: on the demo world the first monthly record of a warm
    start differs from the true orography by up to 105 m while every later record
    matches it to the bit (a cold start's first record is already correct). So the
    last record is read, after checking that all records past the first agree, and
    a warm start's first record is never used.
    """
    sg = ds["sg"]
    last = np.asarray(sg[-1], dtype=float)
    if sg.shape[0] > 2:
        second = np.asarray(sg[1], dtype=float)
        if not np.array_equal(second, last):
            raise ValueError(
                "GCM orography changes after the first record; it is expected to be fixed"
            )
    return last / gravity_m_s2


def mass_streamfunction(
    va: np.ndarray,
    ps: np.ndarray,
    lat_deg: np.ndarray,
    levp: np.ndarray,
    radius_m: float,
    gravity: float = _G,
) -> np.ndarray:
    """Eulerian meridional mass streamfunction ``Psi(lev, lat)`` in kg/s.

    ``va`` (t, lev, lat, lon) m/s and ``ps`` (t, lat, lon) hPa are time-means
    or single records; ``levp`` are the half-level sigmas (nlev+1 values).
    """
    vbar = np.mean(va, axis=2)  # (lev, lat)
    psbar = np.mean(ps, axis=1) * 100.0  # (lat,) Pa
    dsigma = np.diff(levp)  # (lev,)
    cosphi = np.cos(np.radians(lat_deg))
    flux = vbar * psbar[None, :] * dsigma[:, None]
    psi = (2.0 * _2PI * radius_m / gravity) * cosphi[None, :] * np.cumsum(flux, axis=0)
    return np.asarray(psi)


def hadley_boundary_deg(lat_deg: np.ndarray, psi: np.ndarray) -> float:
    """Poleward Hadley-cell edge (degrees) in the northern hemisphere.

    Returns 90.0 when the streamfunction keeps one sign all the way to the
    pole (single-cell regime expected for slow rotators).
    """
    north = lat_deg > 0
    lat_n = lat_deg[north]
    psi_n = psi[:, north]
    core = int(np.argmin(np.abs(lat_n - 15.0)))
    lev = int(np.argmax(np.abs(psi_n[:, core])))
    psi_core = psi_n[lev]
    s = float(np.sign(psi_core[core]))
    if s == 0.0:
        return 90.0
    for i in range(core - 1, -1, -1):  # scan poleward (lat descending)
        if np.sign(psi_core[i]) != s:
            return abs(float(lat_n[i + 1]))
    return 90.0


def orbital_phase_of_records(
    time_axis: np.ndarray,
    *,
    orbital_year_days: float,
    steps_per_model_day: float = 32.0,
    perihelion_day: float = 0.0,
) -> np.ndarray:
    """Orbital (seasonal) phase in [0, 1) for each NetCDF output record.

    ExoPlaSim's model calendar can drift against the true orbital year:
    ``configure()`` derives ``N_DAYS_PER_YEAR`` from the rotation period
    (the demo world: 120 model days) while insolation follows ``SIDEREAL_YEAR``
    (the demo world: 99.8 Earth days).  A model day is a sidereal rotation, about
    3.09 Earth days on the demo moon, so each model year spans about 370 Earth days,
    roughly 3.7 orbital years; the record index therefore aliases through the
    seasons and a "month k" climatology mixes seasons.  Seasonal analysis
    (e.g. the C5 ITCZ-migration criterion) must bin records by orbital phase
    instead.

    The phase is computed in Earth days, which is why ``steps_per_model_day``
    is the number of steps per 24 hours (``1440 / MPSTEP``), not per model day,
    despite its name.

    Args:
        time_axis: the NetCDF ``time`` variable (units: timesteps).
        orbital_year_days: true sidereal/orbital year in days.
        steps_per_model_day: integration steps per 24 hours, ``1440 / MPSTEP``
            (45 min gives 32). Do not take the run's ``Timesteps / day`` diag
            line: that counts steps per sidereal model day (about 100 on
            the demo moon at 45 min) and would scale every phase wrongly.
        perihelion_day: day-of-year of perihelion passage (phase origin;
            0 keeps the raw orbital angle).
    """
    days = np.asarray(time_axis, dtype=float) / steps_per_model_day
    return ((days - perihelion_day) % orbital_year_days) / orbital_year_days


def equinox_day_from_declination(
    time_axis: np.ndarray,
    declination_deg: np.ndarray,
    *,
    orbital_year_days: float,
    steps_per_model_day: float = 32.0,
) -> float:
    """Day (on the :func:`orbital_phase_of_records` clock) of the northern vernal equinox.

    Fits the records' declination ``zdec`` with its first annual harmonic
    ``A·sin(2πd/P) + B·cos(2πd/P) + C`` and returns the day of its ascending
    zero crossing.  Passing it as ``perihelion_day`` to
    :func:`orbital_phase_of_records` gives phase 0 at the equinox, the engine's
    month origin.  The first harmonic ignores the equation of centre, so the
    origin can be off by up to ``e·P/π`` (2.2 days for the demo world, a quarter of a
    month bin) — an approximate-derivation closure, adequate for monthly bins.
    """
    days = np.asarray(time_axis, dtype=float) / steps_per_model_day
    ang = _2PI * days / orbital_year_days
    design = np.stack([np.sin(ang), np.cos(ang), np.ones_like(ang)], axis=1)
    (a, b, _), *_ = np.linalg.lstsq(design, np.asarray(declination_deg, dtype=float), rcond=None)
    # A·sin x + B·cos x = R·sin(x + δ), δ = atan2(B, A); ascending zero at x = −δ.
    delta = float(np.arctan2(b, a))
    return float((-delta / _2PI) % 1.0 * orbital_year_days)


def summarize(
    nc_path: str | Path,
    *,
    radius_m: float = 6.37122e6,
    gravity: float = _G,
    tail_records: int = 12,
    orbital_year_days: float | None = None,
    steps_per_model_day: float = 32.0,
) -> dict[str, Any]:
    """Extract the oracle-comparison diagnostics from one run.

    ``radius_m``/``gravity`` should match the mapped ExoPlaSim parameters
    (they set physical units of the streamfunction only).  ``tail_records``
    defaults to 12 output records. With an orbital year, records are averaged
    in twelve equal orbital-phase bins; callers should provide a multi-year
    tail when the model calendar differs from the orbital year. Global
    surface temperatures use Gaussian quadrature areas, rather than equal
    latitude-row weights. Column temperatures remain separate diagnostics.
    """
    ds = netCDF4.Dataset(str(nc_path))
    try:
        lat = np.asarray(ds.variables["lat"])  # already degrees (units: deg)
        ua = np.asarray(ds.variables["ua"][:])
        va = np.asarray(ds.variables["va"][:])
        ta = np.asarray(ds.variables["ta"][:])
        out: dict[str, Any] = {
            "nc": str(nc_path),
            "n_records": int(ua.shape[0]),
        }

        ua_t = _tail(ua, tail_records)
        va_t = _tail(va, tail_records)
        ta_t = _tail(ta, tail_records)
        record_weight = np.full(len(ta_t), 1.0 / len(ta_t))
        if orbital_year_days is not None:
            clock = np.asarray(ds.variables["time"][:])
            equinox = (
                equinox_day_from_declination(
                    clock,
                    np.asarray(ds.variables["zdec"][:]),
                    orbital_year_days=orbital_year_days,
                    steps_per_model_day=steps_per_model_day,
                )
                if "zdec" in ds.variables
                else 0.0
            )
            phase = orbital_phase_of_records(
                _tail(clock, tail_records),
                orbital_year_days=orbital_year_days,
                steps_per_model_day=steps_per_model_day,
                perihelion_day=equinox,
            )
            bins = np.minimum((phase * 12).astype(int), 11)
            counts = np.bincount(bins, minlength=12)
            record_weight = 1.0 / (np.count_nonzero(counts) * counts[bins])
            out["phase_counts"] = counts.tolist()
            out["complete_seasonal_coverage"] = bool(np.all(counts > 0))
        out["temperature_time_mean"] = (
            "equal occupied orbital-phase bins"
            if orbital_year_days is not None
            else "output records"
        )
        _, area = np.polynomial.legendre.leggauss(len(lat))
        area /= area.sum()

        out["max_abs_ua_ms"] = float(np.abs(ua).max())
        out["max_abs_va_ms"] = float(np.abs(va).max())
        out["eddy_std_ua_ms"] = float(ua_t.std(axis=0).max())

        u_zm = np.mean(ua_t, axis=(0, 3))  # (lev, lat)
        jlev, jlat = np.unravel_index(np.argmax(u_zm), u_zm.shape)
        out["jet_speed_ms"] = float(u_zm[jlev, jlat])
        out["jet_lat_deg"] = float(lat[jlat])

        # Surface temperature: prefer tas (2m air temp) over ta column mean.
        # ta includes the stratosphere (−100°C+) which dominates a 3D average
        # and gives a misleading "global temperature" (the 2026-10-06 bug:
        # reported −45.6°C when the actual surface was −2°C).
        if "tas" in ds.variables:
            tas_t = _tail(np.asarray(ds.variables["tas"][:]), tail_records)
            out["surface_temperature_source"] = "tas"
        else:
            # Fallback: bottom level of ta (sigma closest to 1)
            tas_t = ta_t[:, -1, :, :]
            out["surface_temperature_source"] = "lowest model level of ta"
        surface_zonal = np.average(tas_t.mean(axis=-1), axis=0, weights=record_weight)
        out["t_global_c"] = float(surface_zonal @ area - 273.15)
        out["t_eq_c"] = float(surface_zonal[np.argmin(np.abs(lat))] - 273.15)
        out["t_pole_c"] = float((surface_zonal[0] + surface_zonal[-1]) / 2 - 273.15)
        column_zonal = np.average(ta_t.mean(axis=(1, 3)), axis=0, weights=record_weight)
        out["t_global_column_c"] = float(column_zonal @ area - 273.15)
        out["temperature_area_mean"] = "Gaussian quadrature"

        if "levp" in ds.variables and "ps" in ds.variables:
            levp = np.asarray(ds.variables["levp"][:])
            ps_t = _tail(np.asarray(ds.variables["ps"][:]), tail_records)
            psi = mass_streamfunction(
                np.mean(va_t, axis=0),
                np.mean(ps_t, axis=0),
                lat,
                levp,
                radius_m,
                gravity,
            )
            out["hadley_boundary_deg"] = hadley_boundary_deg(lat, psi)
            out["psi_max_kgs"] = float(np.abs(psi).max())

        out["wind_alive"] = out["max_abs_ua_ms"] > WIND_ALIVE_THRESHOLD_MS
        return out
    finally:
        ds.close()


__all__ = [
    "WIND_ALIVE_THRESHOLD_MS",
    "equinox_day_from_declination",
    "hadley_boundary_deg",
    "mass_streamfunction",
    "orbital_phase_of_records",
    "summarize",
]
