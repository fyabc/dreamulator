"""Pure deterministic generation of host galaxy context and local stellar neighborhood.

Produces a host galaxy specification (spiral arms, disk/bulge radii, host
position) and a 3D catalog of nearby stars in light-years centered on the
world's host star, including celestial coordinates ``(ra_deg, dec_deg)`` and
apparent magnitudes for sky-map integration.
"""

from __future__ import annotations

import json
import math
from functools import lru_cache
from pathlib import Path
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


# Real distant bright sky-map anchors for Earth (beyond 35 ly):
# (name, spectral, mass_solar, abs_mag, ra_deg, dec_deg, dist_ly)
_EARTH_DISTANT_BRIGHT: tuple[tuple[str, SpectralLetter, float, float, float, float, float], ...] = (
    ("Arcturus", "K", 1.08, -0.31, 213.92, 19.18, 36.7),
    ("Capella", "G", 2.57, -0.48, 79.17, 46.00, 42.9),
    ("Aldebaran", "K", 1.16, -0.64, 68.98, 16.51, 65.3),
    ("Regulus", "B", 3.80, -0.52, 152.09, 11.97, 79.3),
    ("Achernar", "B", 6.70, -2.77, 24.43, -57.24, 139.0),
    ("Spica", "B", 11.43, -3.55, 201.30, -11.16, 250.0),
    ("Canopus", "A", 8.00, -5.71, 95.99, -52.70, 310.0),
    ("Acrux", "B", 17.80, -4.19, 186.65, -63.10, 320.0),
    ("Hadar", "B", 10.70, -5.42, 210.96, -60.37, 390.0),
    ("Polaris", "F", 5.40, -3.64, 37.95, 89.26, 433.0),
    ("Alioth", "A", 2.90, -0.21, 193.51, 55.96, 82.6),
    ("Dubhe", "K", 4.20, -1.08, 165.93, 61.75, 123.0),
    ("Alkaid", "B", 6.10, -0.60, 206.89, 49.31, 104.0),
    ("Bellatrix", "B", 8.60, -2.78, 81.28, 6.35, 250.0),
    ("Alnilam", "B", 40.0, -6.89, 84.05, -1.20, 1340.0),
    ("Alnitak", "O", 33.0, -6.00, 85.19, -1.94, 1260.0),
    ("Mirfak", "F", 8.50, -4.50, 51.08, 49.86, 510.0),
    ("Kaus Australis", "B", 3.50, -1.41, 276.04, -34.38, 143.0),
    ("Wezen", "F", 16.9, -6.86, 107.10, -26.39, 1600.0),
    ("Betelgeuse", "M", 16.50, -5.85, 88.79, 7.41, 548.0),
    ("Antares", "M", 12.00, -5.28, 247.35, -26.43, 550.0),
    ("Rigel", "B", 21.00, -7.84, 78.63, -8.20, 860.0),
    ("Deneb", "A", 19.00, -8.38, 310.36, 45.28, 2615.0),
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
    bright_sky_stars: list[NeighborStar] = Field(default_factory=list)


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


_SPECTRAL_TEMP_K: dict[SpectralLetter, float] = {
    "O": 35000.0,
    "B": 18000.0,
    "A": 9000.0,
    "F": 6800.0,
    "G": 5750.0,
    "K": 4500.0,
    "M": 3200.0,
}


@lru_cache(maxsize=1)
def _load_earth_bsc5_catalog() -> tuple[tuple[str, str, float, float, float, int, str], ...]:
    """Load bundled public-domain Yale Bright Star Catalog (BSC5, V <= 5.8)."""
    path = Path(__file__).parent / "data" / "earth_bsc5.json"
    if not path.is_file():
        return ()
    raw = json.loads(path.read_text(encoding="utf-8"))
    return tuple(
        (str(r[0]), str(r[1]), float(r[2]), float(r[3]), float(r[4]), int(r[5]), str(r[6]))
        for r in raw
    )


@lru_cache(maxsize=1)
def load_earth_constellations() -> dict[str, object] | None:
    """Load bundled IAU 88 constellations matched to the Earth star catalog."""
    path = Path(__file__).parent / "data" / "earth_constellations.json"
    if not path.is_file():
        return None
    data = json.loads(path.read_text(encoding="utf-8"))
    return data if isinstance(data, dict) else None


def sky_background_from_neighborhood(nb: GalaxyNeighborhood) -> dict[str, object]:
    """Convert a GalaxyNeighborhood into the SkyBackground payload consumed by Sky Map."""
    stars: list[dict[str, object]] = []
    for star in (*nb.bright_sky_stars, *nb.neighbors):
        ra_r = math.radians(star.ra_deg)
        dec_r = math.radians(star.dec_deg)
        ux = math.cos(dec_r) * math.cos(ra_r)
        uy = math.cos(dec_r) * math.sin(ra_r)
        uz = math.sin(dec_r)
        stars.append(
            {
                "id": star.id,
                "name": star.name,
                "magnitude": star.apparent_magnitude,
                "abs_magnitude": star.abs_magnitude,
                "temperature_k": _SPECTRAL_TEMP_K[star.spectral_class],
                "spectral_class": star.spectral_class,
                "distance_ly": star.distance_ly,
                "mass_solar": star.mass_solar,
                "luminosity_solar": star.luminosity_solar,
                "ra_deg": star.ra_deg,
                "dec_deg": star.dec_deg,
                "unit": [round(ux, 6), round(uy, 6), round(uz, 6)],
                "source": "authored",
                "variability": None,
            }
        )

    # Earth (Milky Way) uses the bundled public-domain Yale BSC5 real star catalog (4,103 stars,
    # V <= 5.8). Match BSC5 entries against named anchor/bright stars (< 0.25 deg) to enrich
    # them with full MK spectral types (e.g. M1.5Iab instead of bare 'M') and skip duplicates.
    if nb.galaxy.name == "Milky Way":
        named_units = np.array([s["unit"] for s in stars], dtype=np.float64)
        cos_dup = math.cos(math.radians(0.25))
        for hr, label, ra_deg, dec_deg, mag, temp_k, sp_type in _load_earth_bsc5_catalog():
            ra_r = math.radians(ra_deg)
            dec_r = math.radians(dec_deg)
            ux = math.cos(dec_r) * math.cos(ra_r)
            uy = math.cos(dec_r) * math.sin(ra_r)
            uz = math.sin(dec_r)
            if len(named_units) > 0:
                dots = named_units[:, 0] * ux + named_units[:, 1] * uy + named_units[:, 2] * uz
                best_idx = int(np.argmax(dots))
                if float(dots[best_idx]) >= cos_dup:
                    if sp_type:
                        stars[best_idx]["spectral_class"] = sp_type
                    continue
            stars.append(
                {
                    "id": f"hr_{hr}",
                    "name": label,
                    "magnitude": mag,
                    "temperature_k": temp_k,
                    "spectral_class": sp_type or None,
                    "ra_deg": round(ra_deg, 2),
                    "dec_deg": round(dec_deg, 2),
                    "unit": [round(ux, 6), round(uy, 6), round(uz, 6)],
                    "source": "catalog",
                    "variability": None,
                }
            )
    else:
        pole = np.array([-0.8676, -0.1980, 0.4560], dtype=np.float64)
        pole /= np.linalg.norm(pole)
        ref = np.array([0.0, 0.0, 1.0], dtype=np.float64)
        e1 = np.cross(pole, ref)
        e1 /= np.linalg.norm(e1)
        e2 = np.cross(pole, e1)

        rng = np.random.default_rng(int(nb.seed) + 41017)
        n_field = 650
        temps = (3600, 4400, 5600, 6600, 8200, 10500)
        temp_probs = (0.14, 0.22, 0.28, 0.18, 0.12, 0.06)
        for i in range(n_field):
            lon = float(rng.uniform(0.0, 2.0 * math.pi))
            if i < int(n_field * 0.45):
                # Concentrated near galactic plane
                lat = float(np.clip(rng.normal(0.0, math.radians(14.0)), -1.4, 1.4))
            else:
                lat = math.asin(float(rng.uniform(-1.0, 1.0)))
            c_lat = math.cos(lat)
            vec = c_lat * math.cos(lon) * e1 + c_lat * math.sin(lon) * e2 + math.sin(lat) * pole
            # Power-law magnitude distribution (many more faint stars than bright)
            mag = round(3.4 + 2.9 * (float(rng.random()) ** 0.45), 2)
            temp_k = int(rng.choice(temps, p=temp_probs))
            stars.append(
                {
                    "id": f"field_{i}",
                    "name": None,
                    "magnitude": mag,
                    "temperature_k": temp_k,
                    "unit": [
                        round(float(vec[0]), 6),
                        round(float(vec[1]), 6),
                        round(float(vec[2]), 6),
                    ],
                    "source": "procedural",
                    "variability": None,
                }
            )

    return {
        "frame": "ecliptic",
        "starfield": {"seed": nb.seed, "count": len(stars), "magnitude_limit": 6.5},
        "stars": stars,
        "deep_sky": [],
        "galactic_band": {
            "pole_unit": [-0.8676, -0.1980, 0.4560],
            "width_deg": 14.0,
            "brightness": 0.45,
        },
        "transient_events": [],
    }


def world_galaxy_neighborhood(
    world_dir: Path, *, branch: str | None = None, count: int = 120
) -> GalaxyNeighborhood:
    """Generate the deterministic host galaxy context for a world or branch."""
    from dreamulator.build_origin import astronomy_seed
    from dreamulator.io.loader import load_world
    from dreamulator.resolver import LayerResolver

    config = load_world(world_dir)
    resolver = LayerResolver(world_dir, branch)
    seed = astronomy_seed(resolver.find_derived_dir("astronomy"), config.seed.seed)
    stellar = resolver.load_layer_yaml("astronomy", "stellar.yaml")
    host_name = world_dir.name
    host_spectral = "G"
    if isinstance(stellar, dict):
        stars = stellar.get("stars")
        if isinstance(stars, list) and stars and isinstance(stars[0], dict):
            host_name = str(stars[0].get("name") or host_name)
            host_spectral = str(stars[0].get("spectral_class") or host_spectral)
    return generate_galaxy_neighborhood(
        seed,
        host_star_name=host_name,
        host_spectral_class=host_spectral,
        count=max(20, min(300, count)),
        is_earth=world_dir.name == "earth",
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
    else:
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

    # Distant luminous stars (giants/supergiants) for full sky-map completeness
    bright_sky: list[NeighborStar] = []
    if is_earth:
        for idx, (name, sp, mass, absmag, ra, dec, dist) in enumerate(
            _EARTH_DISTANT_BRIGHT, start=1
        ):
            bright_sky.append(
                _star_from_spherical(f"sky_{idx:03d}", name, sp, mass, absmag, ra, dec, dist)
            )
    else:
        giant_specs: list[SpectralLetter] = ["O", "B", "A", "F", "K", "M"]
        for idx in range(40):
            dist = float(10.0 ** rng.uniform(math.log10(40.0), math.log10(1500.0)))
            ra = float(rng.uniform(0.0, 360.0))
            dec = math.degrees(math.asin(float(rng.uniform(-1.0, 1.0))))
            sp = giant_specs[int(rng.integers(0, len(giant_specs)))]
            # Target bright apparent magnitude (-0.5 to +2.8) so they anchor constellations
            target_app = float(rng.uniform(-0.5, 2.8))
            dist_pc = dist / 3.26156
            absmag = target_app - 5.0 * (math.log10(dist_pc) - 1.0)
            mass = float(rng.uniform(2.0, 18.0))
            star_name = f"HIP {20000 + (int(seed) * 53 + idx * 257) % 79000}"
            bright_sky.append(
                _star_from_spherical(
                    f"sky_{idx + 1:03d}", star_name, sp, mass, absmag, ra, dec, dist
                )
            )
    bright_sky.sort(key=lambda s: s.apparent_magnitude)

    return GalaxyNeighborhood(
        seed=int(seed),
        radius_ly=radius_ly,
        galaxy=galaxy,
        host_star_name=host_star_name,
        host_spectral_class=host_spectral_class,
        neighbors=neighbors,
        bright_sky_stars=bright_sky,
    )
