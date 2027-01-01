#!/usr/bin/env python3
"""Geological timeline G3, step 2: compare an earth solve with a published reconstruction.

Export a point sample for an independent reconstruction or compare the solve
with its returned positions. Positions are aligned by a best-fit global rotation
before area-weighted errors are computed.

Usage::

    python paleo_earth_compare.py MAP --out-dir OUT --write-points
    python paleo_earth_compare.py MAP --out-dir OUT --reference positions.npz --solve-dir SOLVE
"""

from __future__ import annotations

import argparse
import json
from dataclasses import replace
from pathlib import Path

import numpy as np
from paleo_rewind import World

from dreamulator.map.paleo_blocks import build_blocks, finite_rotations
from dreamulator.map.paleo_kinematics import (
    continental_speed_poles,
    no_net_rotation,
    rotation_matrices,
)
from dreamulator.map.paleo_walk import continental_rifts

PLATES = ("NA", "SA", "EU", "AF", "IN", "AU", "AN")
EPOCHS = (30.0, 60.0, 90.0, 120.0, 150.0)


def to_lonlat(xyz: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Engine convention: y north, lon = atan2(z, x)."""
    lon = np.degrees(np.arctan2(xyz[:, 2], xyz[:, 0]))
    lat = np.degrees(np.arcsin(np.clip(xyz[:, 1], -1.0, 1.0)))
    return lon, lat


def read_reference(
    path: Path, lon: np.ndarray, lat: np.ndarray
) -> tuple[np.ndarray, dict[float, np.ndarray]]:
    """Require the same ordered sample and epochs, even across different maps of equal size."""
    with np.load(path, allow_pickle=False) as archive:
        for key, expected in (
            ("longitude_deg", lon),
            ("latitude_deg", lat),
            ("epochs_myr", EPOCHS),
        ):
            if not np.array_equal(archive[key], expected):
                raise ValueError(f"Reference {key} does not match the requested sample")
        pid, xyz = archive["plate_id"], archive["positions_xyz"]
    if pid.shape != lon.shape or pid.dtype.kind != "i" or not (pid >= 0).any():
        raise ValueError("Expected a signed plate ID per point and at least one assigned point")
    if xyz.shape != (len(EPOCHS), lon.size, 3) or xyz.dtype.kind != "f":
        raise ValueError("Expected floating-point positions indexed by epoch, point and axis")
    if not np.allclose(np.linalg.norm(xyz, axis=2), 1.0, atol=1e-7, rtol=0):
        raise ValueError("Reference positions must be finite unit vectors")
    return pid, dict(zip(EPOCHS, xyz, strict=True))


def best_fit(a: np.ndarray, b: np.ndarray, w: np.ndarray) -> np.ndarray:
    """Rotation R minimising Σ w |R a − b|² (Kabsch)."""
    h = (a * w[:, None]).T @ b
    u, _, vt = np.linalg.svd(h)
    d = np.sign(np.linalg.det(vt.T @ u.T))
    r: np.ndarray = vt.T @ np.diag([1.0, 1.0, d]) @ u.T
    return r


def misfit_deg(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    out: np.ndarray = np.degrees(np.arccos(np.clip(np.sum(a * b, axis=1), -1.0, 1.0)))
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("map_dir", type=Path)
    mode = ap.add_mutually_exclusive_group(required=True)
    mode.add_argument("--write-points", action="store_true", help="Write points.npz and exit")
    mode.add_argument("--reference", type=Path, help="Reconstructed positions for this sample")
    ap.add_argument("--solve-dir", type=Path, help="Required when comparing positions")
    ap.add_argument("--out-dir", type=Path, required=True)
    ap.add_argument("--points", type=int, default=6000)
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--plot", action="store_true", help="earth_compare.png: solved over published")
    args = ap.parse_args()

    if args.reference and not args.solve_dir:
        ap.error("--reference requires --solve-dir")
    if args.points < 1:
        ap.error("--points must be positive")
    args.out_dir.mkdir(parents=True, exist_ok=True)
    w = World(args.map_dir)
    # absolute speeds refer to the no-net-rotation frame (PB2002 holds the Pacific fixed)
    w.kin = replace(w.kin, omega=no_net_rotation(w.kin))
    kin = replace(w.kin, omega=continental_speed_poles(w.kin))
    # rift onsets from the engine's own relative motion (the continental-share
    # rescaling distorts relative motions; the rift-kinematics prior uses these)
    _, onsets = continental_rifts(w.kin, 300.0)
    blocks = build_blocks(kin, [], onsets)

    rng = np.random.default_rng(args.seed)
    cont = np.flatnonzero(blocks.block >= 0)
    pick = np.sort(rng.choice(cont, size=min(args.points, cont.size), replace=False))
    x0 = kin.xyz[pick]
    area = kin.area_km2[pick]
    lon, lat = to_lonlat(x0)
    if args.write_points:
        np.savez(
            args.out_dir / "points.npz", longitude_deg=lon, latitude_deg=lat, epochs_myr=EPOCHS
        )
        return
    pid, pub = read_reference(args.reference, lon, lat)
    summary = json.loads((args.solve_dir / "summary.json").read_text(encoding="utf-8"))
    stage = summary["config"]["stage_myr"]
    stage_omega = np.load(args.solve_dir / "solve.npz")["stage_omega"]
    ok = pid >= 0
    plate_codes = w.plate_ids
    code = np.array([plate_codes[i] for i in w.kin.plate[pick]])

    t_max = stage * stage_omega.shape[0]
    rows = []
    frames: list[tuple[float, np.ndarray, np.ndarray]] = []
    for t in EPOCHS:
        if t > t_max + 1e-9:
            continue
        solved = np.einsum(
            "pij,pj->pi", finite_rotations(stage_omega, stage, t)[blocks.block[pick]], x0
        )
        fixed = np.einsum(
            "pij,pj->pi", rotation_matrices(w.kin.omega, -t * 1.0e6)[w.kin.plate[pick]], x0
        )
        row: dict[str, object] = {"t_myr": t}
        r_fit = best_fit(solved[ok], pub[t][ok], area[ok])
        frames.append((t, solved @ r_fit.T, pub[t]))
        for name, pos in (("solver", solved), ("fixed_present_poles", fixed), ("no_motion", x0)):
            r = best_fit(pos[ok], pub[t][ok], area[ok])
            err = misfit_deg(pos @ r.T, pub[t])
            row[name] = {
                "mean_deg": round(float(np.average(err[ok], weights=area[ok])), 1),
                **{
                    c: round(
                        float(np.average(err[ok & (code == c)], weights=area[ok & (code == c)])), 1
                    )
                    for c in PLATES
                    if (ok & (code == c)).any()
                },
            }

        def centroid(pos: np.ndarray, c: str) -> np.ndarray:
            m = ok & (code == c)
            v = (pos[m] * area[m, None]).sum(axis=0)
            out: np.ndarray = v / np.linalg.norm(v)
            return out

        row["SA_AF_centroid_deg"] = {
            "solver": round(
                float(misfit_deg(centroid(solved, "SA")[None], centroid(solved, "AF")[None])[0]), 1
            ),
            "published": round(
                float(misfit_deg(centroid(pub[t], "SA")[None], centroid(pub[t], "AF")[None])[0]), 1
            ),
        }
        rows.append(row)
        print(json.dumps(row, ensure_ascii=False))
    if args.plot:
        _plot(frames, code, ok, args.out_dir)
    welds = [
        c
        for c in summary.get("contact_welds", [])
        if any(
            f"p{plate_codes.index(x)}" in (c["a"].split("+")[0], c["b"].split("+")[0])
            for x in ("SA", "AF")
        )
    ]
    out = {
        "epochs": rows,
        "contact_welds_SA_AF": welds,
        "all_contact_welds": summary.get("contact_welds", []),
    }
    print(json.dumps({"contact_welds_SA_AF": welds}, ensure_ascii=False))
    (args.out_dir / "earth_compare.json").write_text(
        json.dumps(out, indent=2, ensure_ascii=False), encoding="utf-8"
    )


def _plot(
    frames: list[tuple[float, np.ndarray, np.ndarray]],
    code: np.ndarray,
    ok: np.ndarray,
    out: Path,
) -> None:
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    colours = dict(
        zip(
            PLATES,
            (
                "tab:red",
                "tab:orange",
                "tab:blue",
                "tab:green",
                "tab:purple",
                "tab:brown",
                "tab:cyan",
            ),
            strict=True,
        )
    )
    rows = len(frames)
    fig, axes = plt.subplots(rows, 1, figsize=(13, 6.2 * rows), squeeze=False)
    for ax, (t, solved, pub) in zip(axes[:, 0], frames, strict=True):
        lon_p, lat_p = to_lonlat(pub[ok])
        ax.scatter(lon_p, lat_p, s=7, c="0.72", lw=0, label="published reconstruction")
        lon_s, lat_s = to_lonlat(solved[ok])
        col = [colours.get(c, "0.35") for c in code[ok]]
        ax.scatter(lon_s, lat_s, s=2, c=col, lw=0)
        for c, colour in colours.items():
            ax.scatter([], [], s=20, c=colour, label=f"solver {c}")
        ax.set(xlim=(-180, 180), ylim=(-90, 90), aspect="equal", xticks=range(-180, 181, 60))
        ax.grid(alpha=0.3)
        ax.set_title(
            f"−{t:g} Myr: grey = published continents,"
            " colour = solver (best-fit frame rotation removed)"
        )
        ax.legend(loc="lower left", fontsize=7, ncol=4, markerscale=1.5)
    fig.tight_layout()
    fig.savefig(out / "earth_compare.png", dpi=80)
    plt.close(fig)


if __name__ == "__main__":
    main()
