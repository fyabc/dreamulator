#!/usr/bin/env python3
"""Record a baseline from an accepted climate build without changing its data."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from dreamulator.validate_climate import koppen_sampling_grid_sha256, load_saved_model_climate


def main() -> None:
    """Write the saved climate metrics and the identity of their grid and solver."""
    sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
    from tests.validation.test_regression import _compute_metrics, _data_dir, _find_project_root

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("world", help="World name, for example demo.")
    parser.add_argument("--planet", default="satellite_demo", help="Planet ID within the world.")
    parser.add_argument("--branch", help="Read the result from this branch.")
    parser.add_argument("--output", type=Path, help="Override the default baseline path.")
    parser.add_argument("--data-dir", type=Path, default=_data_dir(), help="Worlds data directory.")
    args = parser.parse_args()

    try:
        mesh, _, scope, metadata = load_saved_model_climate(
            args.data_dir / args.world, args.planet, args.branch
        )
    except (OSError, ValueError) as error:
        parser.error(str(error))
    solver = metadata.get("climate_solver")
    if solver not in {"orogen", "gcm"}:
        parser.error("The baseline requires a saved fast-core or imported GCM build.")
    if any(c.temperature_C is None or c.precipitation_mm is None for c in mesh.cells):
        parser.error("The baseline requires complete annual temperature and rain fields.")

    report = {
        "schema_version": 2,
        "world": args.world,
        "planet": args.planet,
        "branch": scope.name if scope.parent.name == "branches" else None,
        "mesh_cells": mesh.num_cells,
        "climate_solver": solver,
        "sampling_grid_sha256": koppen_sampling_grid_sha256(mesh),
        **_compute_metrics(mesh),
    }
    directory = _find_project_root() / "exports" / "climate" / "baselines"
    output = args.output or directory / f"{args.world}-{mesh.num_cells}.json"
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"Wrote {output}")


if __name__ == "__main__":
    main()
