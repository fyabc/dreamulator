#!/usr/bin/env python3
"""Summarize which saved Köppen classes are confused with the Beck reference.

Rebuild the desired world branch with dreamulator build before scoring new code.
"""

from __future__ import annotations

import argparse
import time
from collections import Counter
from pathlib import Path

import numpy as np


def _find_project_root() -> Path:
    return Path(__file__).resolve().parents[2]


def _cohens_kappa(matrix: np.ndarray) -> float:
    """Cohen's kappa from a confusion matrix (rows = observed, cols = simulated).

    κ = (p_o − p_e) / (1 − p_e), where p_o is the observed agreement and p_e the
    agreement expected by chance under the observed marginal distributions.
    """
    total = int(matrix.sum())
    if total == 0:
        return 0.0
    p_o = float(np.trace(matrix)) / total
    p_e = float((matrix.sum(axis=1) * matrix.sum(axis=0)).sum()) / (total * total)
    if p_e == 1.0:
        return 1.0
    return (p_o - p_e) / (1.0 - p_e)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--world", default="earth")
    parser.add_argument("--planet", default="planet_earth")
    parser.add_argument("--world-dir", default="data/worlds")
    parser.add_argument("--branch", default="climate-dev", help="use an empty string for root")
    parser.add_argument("--top", type=int, default=12, help="number of top confusions to show")
    parser.add_argument("--rebuild", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    t_start = time.time()

    if args.rebuild:
        parser.error(
            "Build separately with dreamulator build WORLD --only climate --force, "
            "then rerun this diagnostic."
        )

    from dreamulator.validate_climate import load_saved_model_climate

    world_dir = _find_project_root() / args.world_dir / args.world
    try:
        mesh, map_dir, scope, metadata = load_saved_model_climate(
            world_dir, args.planet, args.branch or None
        )
    except (OSError, ValueError) as error:
        parser.error(str(error))
    solver = metadata.get("climate_solver") or "unknown solver"
    print(f"Saved climate from {scope.name} ({solver}).")

    from dreamulator.validate_climate import load_koppen_reference

    try:
        obs_cells, alignment = load_koppen_reference(mesh, map_dir / "koppen_obs.json")
    except ValueError as error:
        parser.error(str(error))
    print(f"Reference grid alignment: {alignment}.")

    if not any(cell.koppen_class for cell in mesh.cells):
        parser.error("The saved climate does not contain Köppen classes.")

    # Collect (obs, sim) pairs for comparable land cells
    confusion: Counter[tuple[str, str]] = Counter()
    for c in mesh.cells:
        obs = obs_cells.get(str(c.id), "N/A")
        sim = c.koppen_class or "Ocean"
        if obs == "N/A" or sim == "Ocean":
            continue
        confusion[(obs, sim)] += 1

    if not confusion:
        print("  ERROR: no comparable cells")
        return

    # Class universe (union of obs and sim)
    classes = sorted({k[0] for k in confusion} | {k[1] for k in confusion})
    n = len(classes)
    idx = {k: i for i, k in enumerate(classes)}

    # Confusion matrix (obs rows → sim cols)
    matrix = np.zeros((n, n), dtype=int)
    for (obs, sim), cnt in confusion.items():
        matrix[idx[obs], idx[sim]] += cnt

    # Per-class precision / recall / F1 (over the full class universe)
    print("\n=== Per-class precision / recall / F1 ===\n")
    print(f"{'class':>6} {'n_obs':>7} {'n_sim':>7} {'prec':>6} {'recall':>7} {'f1':>6}")
    precisions = {}
    recalls = {}
    for k in classes:
        tp = matrix[idx[k], idx[k]]
        obs_total = matrix[idx[k], :].sum()
        sim_total = matrix[:, idx[k]].sum()
        prec = tp / sim_total if sim_total else 0.0
        rec = tp / obs_total if obs_total else 0.0
        f1 = 2 * prec * rec / (prec + rec) if (prec + rec) else 0.0
        precisions[k] = prec
        recalls[k] = rec
        print(f"{k:>6} {obs_total:>7} {sim_total:>7} {prec:>6.2f} {rec:>7.2f} {f1:>6.2f}")

    # Macro-average
    macro_p = float(np.mean(list(precisions.values())))
    macro_r = float(np.mean(list(recalls.values())))
    print(f"\n  macro precision={macro_p:.2f}  macro recall={macro_r:.2f}")

    # Overall accuracy
    total = matrix.sum()
    correct = int(np.trace(matrix))
    print(f"  overall accuracy={correct / total:.1%} ({correct}/{total} cells)")

    # Cohen's Kappa — 30-class cell-by-cell + 5-group (A/B/C/D/E)
    kappa_full = _cohens_kappa(matrix)
    groups = sorted({k[0] for k in classes})
    g_idx = {g: i for i, g in enumerate(groups)}
    g_matrix = np.zeros((len(groups), len(groups)), dtype=int)
    for (obs, sim), cnt in confusion.items():
        g_matrix[g_idx[obs[0]], g_idx[sim[0]]] += cnt
    kappa_group = _cohens_kappa(g_matrix)
    group_correct = int(np.trace(g_matrix))
    print("\n=== Cohen's Kappa ===")
    print(
        f"  5-group (A/B/C/D/E): kappa={kappa_group:.3f}  "
        f"accuracy={group_correct / g_matrix.sum():.1%}"
    )
    print(f"  30-class cell-by-cell: kappa={kappa_full:.3f}")

    # Top confusion pairs (off-diagonal)
    off_diag = [(cnt, obs, sim) for (obs, sim), cnt in confusion.items() if obs != sim]
    off_diag.sort(reverse=True)
    print(f"\n=== Top {args.top} confusion pairs (obs -> sim) ===\n")
    for cnt, obs, sim in off_diag[: args.top]:
        print(f"  {obs:>5} -> {sim:<5} {cnt:>7} cells")

    # v0.27 tuning targets: BWk (cold desert) and ET (tundra) confusion with C/D
    print("\n=== v0.27 tuning targets (BWk / ET confusions) ===")
    for target in ("BWk", "ET"):
        cw = [
            (cnt, o, s)
            for (o, s), cnt in confusion.items()
            if (o == target or s == target) and o != s
        ]
        total_conf = sum(cnt for cnt, _, _ in cw)
        print(f"  {target}: {total_conf} confused cells")
        for cnt, o, s in sorted(cw, reverse=True)[:5]:
            print(f"    {o} -> {s}: {cnt}")

    print(f"\n(total {time.time() - t_start:.1f}s, saved-result mode)")


if __name__ == "__main__":
    main()
