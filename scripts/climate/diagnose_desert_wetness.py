#!/usr/bin/env python3
"""Compare saved precipitation and SST anomalies with the observed climate.

The optional wave-gate calibration requires the corresponding archived fields.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np


def _find_project_root() -> Path:
    return Path(__file__).resolve().parents[2]


# (name, lat0, lat1, lon0, lon1) — hot-desert wet-bias family + controls.
_BOXES = [
    ("撒哈拉腹地", 20, 28, 5, 25),
    ("萨赫勒", 12, 16, 0, 20),
    ("撒哈拉西洋岸", 20, 27, -17, -12),
    ("澳洲大沙漠", -26, -20, 125, 135),
    ("卡拉哈里", -24, -19, 20, 26),
    ("纳米布", -24, -17, 12, 16),
    ("阿塔卡马", -27, -20, -71, -68),
    ("波斯湾沿岸", 22, 30, 45, 57),
    ("红海西岸", 18, 26, 35, 43),
    ("索马里", 5, 11, 43, 51),
    ("恒河平原", 25, 29, 80, 87),
    ("西高止", 12, 18, 73, 77),
    ("华南", 22, 28, 108, 118),
    ("刚果盆地", -4, 2, 16, 26),
    ("加拉帕戈斯洋", -1, 1, -92, -88),
    ("东太平冷舌", -2, 0, -140, -135),
    ("西太暖池", 0, 5, 140, 150),
    ("阿拉伯海", 10, 15, 55, 65),
    ("索马里洋上升流", -2, 4, 42, 48),
    ("几内亚湾", 0, 5, -5, 5),
]

# Ocean-current boxes for the ΔSST structure check.
_CURRENT_BOXES = [
    ("索马里上升流", -2, 4, 42, 50),
    ("加拉帕戈斯", -2, 1, -92, -87),
    ("秘鲁寒流", -20, -8, -80, -72),
    ("加那利寒流", 20, 28, -20, -14),
    ("本格拉寒流", -25, -15, 10, 16),
    ("几内亚湾暖水", 0, 6, -4, 4),
    ("西太暖池", 0, 6, 140, 152),
    ("阿拉伯海", 10, 16, 56, 66),
    ("孟加拉湾", 8, 15, 85, 93),
    ("南海", 8, 16, 110, 118),
    ("黑潮", 28, 34, 125, 135),
    ("湾流", 32, 38, -70, -60),
]


def _load_archive(map_dir: Path) -> dict[str, np.ndarray]:
    """Fast raw-JSON mesh load (no pydantic) + per-cell GPCP/NCEP obs."""
    from dreamulator.map.export import find_mesh_file, load_cvt_mesh

    mesh_path = find_mesh_file(map_dir)
    if mesh_path is None:
        raise FileNotFoundError(f"no mesh file under {map_dir}")
    mesh = load_cvt_mesh(mesh_path)
    cells = mesh["cells"]

    def _f(key: str) -> np.ndarray:
        return np.array([np.nan if c.get(key) is None else c[key] for c in cells], dtype=np.float64)

    out = {
        "lat": np.array([c["lat"] for c in cells]),
        "lon": np.array([c["lon"] for c in cells]),
        "elev": np.array([c["elevation"] for c in cells]),
        "area": np.array([c["area_km2"] for c in cells]),
        "sst": _f("temperature_C"),  # ocean cells: SST (Stage 2.5 override)
        "sst_anom": _f("sst_anomaly_c"),
    }
    with open(map_dir / "climate_obs.json", encoding="utf-8") as f:
        obs = json.load(f)
    p_obs = np.full(len(cells), np.nan)
    for cid, v in obs["cells"].items():
        if "p_obs_mm" in v:
            p_obs[int(cid)] = v["p_obs_mm"]
    out["p_obs"] = p_obs
    return out


def _zonal_mean(
    vals: np.ndarray, weight: np.ndarray, mask: np.ndarray, band: np.ndarray, nb: int
) -> np.ndarray:
    num = np.bincount(band[mask], weights=(vals * weight)[mask], minlength=nb)
    den = np.bincount(band[mask], weights=weight[mask], minlength=nb)
    return (num / np.maximum(den, 1e-12))[band]


def run_archive_mode(map_dir: Path) -> None:
    a = _load_archive(map_dir)
    lat, area, sst, p_obs = a["lat"], a["area"], a["sst"], a["p_obs"]
    is_ocean = a["elev"] < 0.0

    band = np.floor((lat + 2.5) / 5.0).astype(int)
    band -= band.min()
    nb = int(band.max()) + 1

    m = is_ocean & np.isfinite(sst) & np.isfinite(p_obs)
    sst_zm = _zonal_mean(sst, area, is_ocean & np.isfinite(sst), band, nb)
    p_zm = _zonal_mean(p_obs, area, m, band, nb)
    d_sst = sst - sst_zm
    e_rel = p_obs / np.maximum(p_zm, 1e-9)

    print(f"ocean cells with obs: {m.sum()} / {int(is_ocean.sum())}")
    print(f"model SST range: {np.nanmin(sst[m]):.1f} .. {np.nanmax(sst[m]):.1f} C")
    print(f"model dSST range: {np.nanmin(d_sst[m]):.2f} .. {np.nanmax(d_sst[m]):.2f} C")

    anom = a["sst_anom"]
    oc_anom = anom[is_ocean & np.isfinite(anom)]
    print(
        f"\nsst_anomaly_c (archived, ocean): std {oc_anom.std():.2f} C, "
        f"min {oc_anom.min():.2f}, max {oc_anom.max():.2f}"
    )
    print("  (real current-driven anomalies are +-3..8 C — the Stommel->SST chain")
    print("   is ~20-40x too weak at 200k; the gate below has no input to fire on.)")

    print("\n== e_rel (obs P / zonal-mean obs P) by dSST bin [ocean, GPCP] ==")
    print(f"{'dSST bin':>10}{'n':>8}{'med':>7}{'p25':>7}{'p75':>7}")
    for lo in np.arange(-8, 5.01, 1.0):
        sel = m & (d_sst >= lo) & (d_sst < lo + 1)
        if sel.sum() < 30:
            continue
        e = e_rel[sel]
        print(
            f"{lo:>4.0f}..{lo + 1:<4.0f}{sel.sum():>8}{np.median(e):>7.2f}"
            f"{np.percentile(e, 25):>7.2f}{np.percentile(e, 75):>7.2f}"
        )

    print("\n== same, split |lat| <= 25 (WTG tropics) / > 25 ==")
    for lab, extra in (("tropics", np.abs(lat) <= 25), ("extratrop", np.abs(lat) > 25)):
        row = []
        for lo in range(-8, 4):
            sel = m & extra & (d_sst >= lo) & (d_sst < lo + 1)
            row.append(f"{lo:+d}:{np.median(e_rel[sel]):.2f}" if sel.sum() >= 30 else f"{lo:+d}:--")
        print(f"  {lab:>9}: " + "  ".join(row))

    print("\n== ocean-current boxes: model SST / zonal mean / dSST / obs P ==")
    print(f"{'box':<14}{'n':>6}{'SST':>7}{'SST_zm':>8}{'dSST':>7}{'obsP':>7}{'e_rel':>7}")
    for name, la0, la1, lo0, lo1 in _CURRENT_BOXES:
        sel = m & (lat >= la0) & (lat <= la1) & (a["lon"] >= lo0) & (a["lon"] <= lo1)
        if sel.sum() == 0:
            print(f"{name:<14} EMPTY")
            continue
        print(
            f"{name:<14}{sel.sum():>6}{np.nanmean(sst[sel]):>7.1f}"
            f"{np.nanmean(sst_zm[sel]):>8.1f}{np.nanmean(d_sst[sel]):>+7.2f}"
            f"{np.nanmean(p_obs[sel]):>7.0f}{np.nanmedian(e_rel[sel]):>7.2f}"
        )


def run_wave_gate_calibration(map_dir: Path) -> None:
    """④ v2 下沉干燥门标定：e_rel（GPCP 陆格 P / 陆地带均值）vs 模型 w_mid 分 bin。

    波动求解是 pass-1 场的纯函数，而 pass-1 产物 = flag-off 构建存档
    （t/p/wind 月场，climate_monthly.msgpack，int16×scale/offset）——无需重跑
    引擎。结点自变量 = 年均（+7 月对照）下沉速度 w<0（m/s）；e_rel 在 w≈0 bin
    归一（同 §5-α 纪律：零距平基线不动）。月份约定 month_0 = 春分 → 7 月 =
    索引 4。
    """
    import msgpack

    from dreamulator.map.stationary_wave_two_level import compute_omega_wave_anomaly

    a = _load_archive(map_dir)
    with open(map_dir / "climate_monthly.msgpack", "rb") as f:
        d = msgpack.unpack(f)

    def _monthly(prefix: str) -> np.ndarray:
        raw = np.frombuffer(d[f"{prefix}_monthly"], dtype=np.int16).reshape(
            d["num_cells"], d["months"]
        )
        return raw.astype(np.float64) * d[f"{prefix}_scale"] + d[f"{prefix}_offset"]

    sol = compute_omega_wave_anomaly(
        p_monthly_mm=_monthly("p"),
        t_monthly_c=_monthly("t"),
        elevation_m=a["elev"],
        cell_lat_deg=a["lat"],
        cell_lon_deg=a["lon"],
        cell_area_km2=a["area"],
        wind_east_monthly=_monthly("wind_east"),
        wind_north_monthly=_monthly("wind_north"),
        surface_pressure_hpa=1013.25,
        rotation_period_days=1.0,
        radius_km=6371.0,
        orbital_period_days=365.25,
    )
    w = sol.w_mid_m_s  # (n, 12)，>0 上升
    lat, area, p_obs = a["lat"], a["area"], a["p_obs"]
    is_land = a["elev"] >= 0.0

    band = np.floor((lat + 2.5) / 5.0).astype(int)
    band -= band.min()
    nb = int(band.max()) + 1
    m = is_land & np.isfinite(p_obs) & np.isfinite(w.mean(axis=1))
    p_zm = _zonal_mean(p_obs, area, m, band, nb)
    e_rel = p_obs / np.maximum(p_zm, 1e-9)

    w_ann = w.mean(axis=1)
    w_jul = w[:, 4]  # month_0 = vernal equinox → July = index 4
    print(f"land cells with obs: {m.sum()} / {int(is_land.sum())}")
    print(
        f"w_mid annual: min {w_ann[m].min():.2e} max {w_ann[m].max():.2e} m/s; "
        f"subsidence share {float((w_ann[m] < 0).mean()) * 100:.0f}%"
    )
    print(f"w_mid July:   min {w_jul[m].min():.2e} max {w_jul[m].max():.2e} m/s")

    for label, wf in (("annual", w_ann), ("July", w_jul)):
        print(f"\n== e_rel (obs P / zonal-mean obs P) by w_mid bin [land, GPCP, {label}] ==")
        print(f"{'w bin (m/s)':>18}{'n':>8}{'med':>7}{'p25':>7}{'p75':>7}")
        edges = [-4e-3, -2e-3, -1e-3, -5e-4, -2e-4, -1e-4, -5e-5, -1e-5, 0.0, 1e-5, 1e-4]
        for lo, hi in zip(edges[:-1], edges[1:], strict=False):
            sel = m & (wf >= lo) & (wf < hi)
            if sel.sum() < 30:
                print(f"{lo:>9.1e}..{hi:<7.1e}{sel.sum():>8}   --")
                continue
            e = e_rel[sel]
            print(
                f"{lo:>9.1e}..{hi:<7.1e}{sel.sum():>8}{np.median(e):>7.2f}"
                f"{np.percentile(e, 25):>7.2f}{np.percentile(e, 75):>7.2f}"
            )
        up = m & (wf >= 1e-4)
        if up.sum() >= 30:
            print(f"{'ascent>1e-4':>18}{up.sum():>8}{np.median(e_rel[up]):>7.2f}")

    print("\n== desert/monsoon boxes: model w_mid (annual / July) + obs e_rel ==")
    print(f"{'box':<14}{'n':>6}{'w_ann':>10}{'w_jul':>10}{'e_rel':>7}")
    for name, la0, la1, lo0, lo1 in _BOXES:
        sel = m & (lat >= la0) & (lat <= la1) & (a["lon"] >= lo0) & (a["lon"] <= lo1)
        if sel.sum() == 0:
            print(f"{name:<14} EMPTY")
            continue
        print(
            f"{name:<14}{sel.sum():>6}{np.nanmean(w_ann[sel]):>+10.2e}"
            f"{np.nanmean(w_jul[sel]):>+10.2e}{np.nanmedian(e_rel[sel]):>7.2f}"
        )


def main() -> None:
    root = _find_project_root()
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--wave-gate", action="store_true", help="use archived subsidence diagnostics")
    ap.add_argument("--world", default="earth")
    ap.add_argument("--branch", default="climate-dev")
    ap.add_argument("--world-dir", default=str(root / "data" / "worlds"))
    args = ap.parse_args()
    world_dir = Path(args.world_dir) / args.world
    scope = world_dir / "branches" / args.branch if args.branch else world_dir
    map_dir = scope / "maps" / f"planet_{args.world}"
    if args.wave_gate:
        run_wave_gate_calibration(map_dir)
    else:
        run_archive_mode(map_dir)


if __name__ == "__main__":
    main()
