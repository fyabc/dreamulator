#!/usr/bin/env python
"""Generate an ExoPlaSim ``.sra`` land mask from a dreamulator world mesh.

Nearest-cell regrid of the mesh land/ocean classification onto the model's
Gaussian grid (see dreamulator.gcm.surface for the .sra format notes).
With ``--topo-out`` it also writes the surface-geopotential file (code 129):
grid-box mean land elevation × the planet's gravity, which is taken from the
world inputs (``--planet``) so it cannot drift from the run's gravity.
With ``--eps-boundary-json``, it also exports the same T21 inputs for OurWebEPS.

Examples:
    python scripts/climate/gcm/make_landmap.py --world earth \
        --mesh data/worlds/earth/maps/planet_earth/mesh/cvt_mesh.msgpack.gz \
        --out gcm_surf/earth_N032_surf_0172.sra
    python scripts/climate/gcm/make_landmap.py --world demo \
        --mesh data/worlds/demo/maps/satellite_demo/mesh/cvt_mesh.msgpack.gz \
        --out gcm_surf/demo_N032_surf_0172.sra
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import sys
from pathlib import Path

SRC = Path(__file__).resolve().parents[3] / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from dreamulator.gcm.surface import (  # noqa: E402
    KCODE_GEOPOTENTIAL,
    KCODE_LAND_MASK,
    gaussian_latitudes,
    make_landmap,
    make_topomap,
    uniform_longitudes,
)

RESOLUTIONS = {
    "T21": (32, 64),
    "T42": (64, 128),
    "T63": (96, 192),
    "T85": (128, 256),
    "T106": (160, 320),
    "T127": (192, 384),
    "T170": (256, 512),
}


def _sha256(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _read_generated_t21_sra(path: Path, field_code: int) -> list[float]:
    nlat, nlon = RESOLUTIONS["T21"]
    with path.open(encoding="utf-8") as stream:
        header = [int(value) for value in stream.readline().split()]
        if len(header) != 8 or header[0] != field_code or header[4:6] != [nlon, nlat]:
            raise ValueError(f"Expected a generated T21 .sra with field code {field_code}")
        values = [float(value) for line in stream for value in line.split()]
    if len(values) != nlat * nlon or not all(map(math.isfinite, values)):
        raise ValueError("T21 surface file does not cover the grid with finite values")
    return values


def write_eps_boundary(
    output: Path, mesh: Path, native_mask: Path, native_topography: Path, gravity_m_s2: float
) -> None:
    """Serialize the generated native boundary values without rounding them again."""
    nlat, nlon = RESOLUTIONS["T21"]
    mask = _read_generated_t21_sra(native_mask, KCODE_LAND_MASK)
    geopotential = _read_generated_t21_sra(native_topography, KCODE_GEOPOTENTIAL)
    if not all(
        is_land in (0, 1) and height >= 0 and (is_land == 1 or height == 0)
        for is_land, height in zip(mask, geopotential, strict=True)
    ):
        raise ValueError("Expected a binary land mask with zero ocean geopotential")
    payload = {
        "format": "dreamulator-eps-t21-surface-v1",
        "latitudesDeg": gaussian_latitudes(nlat)[::-1].tolist(),
        "longitudesDeg": uniform_longitudes(nlon).tolist(),
        "gravityMPerS2": gravity_m_s2,
        "landMask": list(map(int, mask)),
        "surfaceGeopotentialM2PerS2": geopotential,
        "sha256": {
            "mesh": _sha256(mesh),
            "nativeMask": _sha256(native_mask),
            "nativeTopography": _sha256(native_topography),
        },
    }
    with output.open("w", encoding="utf-8") as stream:
        json.dump(payload, stream, separators=(",", ":"), allow_nan=False)
        stream.write("\n")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument(
        "--world",
        required=True,
        help="world name or directory (log label; resolved for gravity with --topo-out)",
    )
    ap.add_argument("--mesh", required=True, help="path to cvt_mesh.msgpack.gz")
    ap.add_argument("--resolution", default="T21", choices=sorted(RESOLUTIONS))
    ap.add_argument("--out", required=True, type=Path, help="output .sra path")
    ap.add_argument("--topo-out", type=Path, help="also write the code-129 geopotential .sra")
    ap.add_argument("--eps-boundary-json", type=Path, help="export the same T21 grid for OurWebEPS")
    ap.add_argument("--planet", default=None, help="planet id for gravity (needed by --topo-out)")
    args = ap.parse_args(argv)
    if args.eps_boundary_json and (args.resolution != "T21" or not args.topo_out):
        ap.error("--eps-boundary-json needs T21 and --topo-out")
    if args.topo_out and not args.planet:
        ap.error("--topo-out needs --planet (gravity comes from the world inputs)")
    paths = [Path(args.mesh), args.out, args.topo_out, args.eps_boundary_json]
    destinations = [path.resolve() for path in paths if path is not None]
    if len(set(destinations)) != len(destinations):
        ap.error("The mesh and each output must use different paths")

    nlat, nlon = RESOLUTIONS[args.resolution]
    out, frac = make_landmap(args.mesh, args.out, nlat=nlat, nlon=nlon)
    print(f"[{args.world}] {args.resolution} land mask -> {out} (land fraction {frac:.3f})")
    if args.topo_out:
        from dreamulator.gcm.mapping import map_world

        world = Path(args.world)
        if not world.is_dir():
            world = Path(__file__).resolve().parents[3] / "data" / "worlds" / args.world
        gravity = map_world(world, args.planet).gravity
        topo, stats = make_topomap(args.mesh, args.topo_out, gravity, nlat=nlat, nlon=nlon)
        print(
            f"[{args.world}] {args.resolution} geopotential -> {topo} (g={gravity:.3f} m/s², "
            f"mean land {stats['mean_land_elevation_m']:.0f} m, "
            f"max {stats['max_elevation_m']:.0f} m)"
        )
        if args.eps_boundary_json:
            write_eps_boundary(args.eps_boundary_json, Path(args.mesh), out, topo, gravity)
            print(f"[{args.world}] Shared T21 EPS boundary -> {args.eps_boundary_json}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
