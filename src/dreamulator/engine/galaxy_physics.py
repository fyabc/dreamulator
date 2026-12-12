"""Pure deterministic generation of host galaxy context and local stellar neighborhood.

Produces a host galaxy specification (spiral arms, disk/bulge radii, host
position) and a 3D catalog of nearby stars in light-years centered on the
world's host star, including celestial coordinates ``(ra_deg, dec_deg)`` and
apparent magnitudes for sky-map integration.
"""

from __future__ import annotations

import math
from typing import Literal

import numpy as np
from pydantic import BaseModel, Field

SCHEMA_VERSION = "galaxy-neighborhood-v1"
SpectralLetter = Literal["O", "B", "A", "F", "G", "K", "M"]

# Spectral class physical tables: (weight, mass_range_solar, abs_mag_range, hex_color)
_SPECTRAL_TABLE: dict[
    SpectralLetter, tuple[float, tuple[float, float], tuple[float, float], str]
] = {
    "O": (0.002, (16.0, 40.0), (-5.8, -4.0), "#9bb0ff"),
    "B": (0.008, (2.5, 15.0), (-3.5, -0.5), "#aabfff"),
    "A": (0.025, (1.4, 2.4), (0.0, 2.2), "#cad7ff"),
    "F": (0.045, (1.05, 1.4), (2.4, 4.0), "#f8f7ff"),
    "G": (0.080, (0.8, 1.05), (4.2, 5.8), "#fff4ea"),
    "K": (0.150, (0.45, 0.8), (6.0, 8.8), "#ffd2a1"),
    "M": (0.690, (0.08, 0.45), (9.0, 15.5), "#ffcc6f"),
}

# Real bright solar-neighborhood anchors for the Earth reference world:
# (name, spectral, mass_solar, abs_mag, ra_deg, dec_deg, dist_ly)
_SOLAR_ANCHORS: tuple[tuple[str, SpectralLetter, float, float, float, float, float], ...] = (
    ("Proxima Centauri", "M", 0.12, 15.6, 217.43, -62.68, 4.24),
    ("Alpha Centauri A", "G", 1.10, 4.38, 219.90, -60.83, 4.37),
    ("Alpha Centauri B", "K", 0.91, 5.71, 219.90, -60.84, 4.37),
    ("Barnard's Star", "M", 0.14, 13.22, 269.45, 4.69, 5.96),
    ("Sirius A", "A", 2.06, 1.42, 101.29, -16.72, 8.60),
    ("Epsilon Eridani", "K", 0.82, 6.19, 53.23, -9.46, 10.52),
    ("Procyon A", "F", 1.50, 2.66, 114.83, 5.22, 11.46),
    ("Tau Ceti", "G", 0.78, 5.69, 26.02, -15.94, 11.91),
    ("Altair", "A", 1.79, 2.22, 297.70, 8.87, 16.73),
    ("Vega", "A", 2.14, 0.58, 279.23, 38.78, 25.04),
    ("Fomalhaut", "A", 1.92, 1.72, 344.41, -29.62, 25.13),
    ("Pollux", "K", 1.91, 1.09, 116.33, 28.03, 33.78),
)


class GalaxyContext(BaseModel):
    """Macroscopic structure of the host galaxy and the system's location in it."""

    name: str
    morphology: Literal["barred_spiral", "spiral", "elliptical"] = "barred_spiral"
    arm_count: int = Field(default=4, ge=2, le=6)
    disk_radius_kpc: float = Field(default=15.0, gt=0.0)
    bulge_radius_kpc: float = Field(default=2.5, gt=0.0)
    host_galactocentric_kpc: float = Field(default=8.2, gt=0.0)
    host_azimuth_deg: float = 270.0
    host_z_kpc: float = 0.02
    arm_pitch_deg: float = 12.5


class NeighborStar(BaseModel):
    """One star in the local 3D stellar neighborhood around the host system."""

    id: str
    name: str
    spectral_class: SpectralLetter
    mass_solar: float
    luminosity_solar: float
    abs_magnitude: float
    apparent_magnitude: float
    distance_ly: float
    x_ly: float
    y_ly: float
    z_ly: float
    ra_deg: float
    dec_deg: float
    color_hex: str


class GalaxyNeighborhood(BaseModel):
    """Combined galaxy + local stellar neighborhood payload."""

    schema_version: str = SCHEMA_VERSION
    seed: int
    radius_ly: float
    galaxy: GalaxyContext
    host_star_name: str
    host_spectral_class: str
    neighbors: list[NeighborStar]


def _apparent_mag(abs_mag: float, dist_ly: float) -> float:
    dist_pc = max(dist_ly / 3.26156, 0.01)
    return abs_mag + 5.0 * (math.log10(dist_pc) - 1.0)


def _luminosity_from_abs_mag(abs_mag: float) -> float:
    return float(10.0 ** ((4.83 - abs_mag) / 2.5))


def _star_from_spherical(
    star_id: str,
    name: str,
    spectral: SpectralLetter,
    mass_solar: float,
    abs_mag: float,
    ra_deg: float,
    dec_deg: float,
    dist_ly: float,
) -> NeighborStar:
    ra_r = math.radians(ra_deg)
    dec_r = math.radians(dec_deg)
    x = dist_ly * math.cos(dec_r) * math.cos(ra_r)
    y = dist_ly * math.cos(dec_r) * math.sin(ra_r)
    z = dist_ly * math.sin(dec_r)
    return NeighborStar(
        id=star_id,
        name=name,
        spectral_class=spectral,
        mass_solar=round(mass_solar, 3),
        luminosity_solar=round(_luminosity_from_abs_mag(abs_mag), 4),
        abs_magnitude=round(abs_mag, 2),
        apparent_magnitude=round(_apparent_mag(abs_mag, dist_ly), 2),
        distance_ly=round(dist_ly, 2),
        x_ly=round(x, 3),
        y_ly=round(y, 3),
        z_ly=round(z, 3),
        ra_deg=round(ra_deg % 360.0, 2),
        dec_deg=round(dec_deg, 2),
        color_hex=_SPECTRAL_TABLE[spectral][3],
    )


def generate_galaxy_neighborhood(
    seed: int,
    *,
    host_star_name: str = "Host Star",
    host_spectral_class: str = "G",
    count: int = 120,
    radius_ly: float = 35.0,
    is_earth: bool = False,
) -> GalaxyNeighborhood:
    """Deterministically generate a host galaxy and 3D local stellar neighborhood."""
    rng = np.random.default_rng(int(seed) + 9137)

    if is_earth:
        galaxy = GalaxyContext(
            name="Milky Way",
            morphology="barred_spiral",
            arm_count=4,
            disk_radius_kpc=15.0,
            bulge_radius_kpc=2.6,
            host_galactocentric_kpc=8.18,
            host_azimuth_deg=270.0,
            host_z_kpc=0.02,
            arm_pitch_deg=12.5,
        )
    else:
        disk_r = float(rng.uniform(12.0, 22.0))
        galaxy = GalaxyContext(
            name=f"Spiral-{int(seed) % 997:03d}",
            morphology="barred_spiral" if rng.random() < 0.65 else "spiral",
            arm_count=int(rng.choice([2, 4])),
            disk_radius_kpc=round(disk_r, 2),
            bulge_radius_kpc=round(disk_r * float(rng.uniform(0.14, 0.22)), 2),
            host_galactocentric_kpc=round(disk_r * float(rng.uniform(0.45, 0.65)), 2),
            host_azimuth_deg=round(float(rng.uniform(0.0, 360.0)), 1),
            host_z_kpc=round(float(rng.uniform(-0.08, 0.08)), 3),
            arm_pitch_deg=round(float(rng.uniform(10.0, 16.0)), 1),
        )

    neighbors: list[NeighborStar] = []
    if is_earth:
        for idx, (name, sp, mass, absmag, ra, dec, dist) in enumerate(_SOLAR_ANCHORS, start=1):
            if dist <= radius_ly:
                neighbors.append(
                    _star_from_spherical(f"sol_{idx:03d}", name, sp, mass, absmag, ra, dec, dist)
                )

    letters: list[SpectralLetter] = list(_SPECTRAL_TABLE.keys())
    weights = np.array([_SPECTRAL_TABLE[k][0] for k in letters], dtype=np.float64)
    weights /= weights.sum()

    remaining = max(0, count - len(neighbors))
    min_dist = 3.5
    for idx in range(remaining):
        # Uniform volume density in spherical shell [min_dist, radius_ly]
        u = float(rng.random())
        dist = (min_dist**3 + u * (radius_ly**3 - min_dist**3)) ** (1.0 / 3.0)
        ra = float(rng.uniform(0.0, 360.0))
        dec = math.degrees(math.asin(float(rng.uniform(-1.0, 1.0))))
        sp = letters[int(rng.choice(len(letters), p=weights))]
        _, (m_lo, m_hi), (mag_lo, mag_hi), _ = _SPECTRAL_TABLE[sp]
        mass = float(rng.uniform(m_lo, m_hi))
        absmag = float(rng.uniform(mag_lo, mag_hi))
        num = len(neighbors) + 1
        star_name = f"HD {10000 + (int(seed) * 37 + idx * 131) % 89000}"
        neighbors.append(
            _star_from_spherical(f"nb_{num:03d}", star_name, sp, mass, absmag, ra, dec, dist)
        )

    neighbors.sort(key=lambda s: s.distance_ly)
    return GalaxyNeighborhood(
        seed=int(seed),
        radius_ly=radius_ly,
        galaxy=galaxy,
        host_star_name=host_star_name,
        host_spectral_class=host_spectral_class,
        neighbors=neighbors,
    )
