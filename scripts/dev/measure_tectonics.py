"""Print plate, crust and terrain metrics for a saved CVT mesh.

Examples
--------
    uv run python scripts/dev/measure_tectonics.py \
        data/worlds/earth/maps/planet_earth/cvt_mesh.msgpack.gz

The metric definitions live in ``dreamulator.map.tectonics_metrics``; this
script only loads a mesh and prints the JSON snapshot used for acceptance
comparisons against Earth.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from dreamulator.map.export import load_cvt_mesh_model
from dreamulator.map.tectonics_metrics import measure_tectonics


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mesh", type=Path, help="cvt_mesh.msgpack.gz path")
    parser.add_argument(
        "--sea-level-m",
        type=float,
        default=0.0,
        help="Sea level offset for the land/ocean split (default 0).",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=None,
        help="Write the JSON snapshot here instead of stdout.",
    )
    args = parser.parse_args()

    mesh = load_cvt_mesh_model(args.mesh)
    metrics = measure_tectonics(mesh, sea_level_m=args.sea_level_m)
    text = json.dumps(metrics.as_dict(), indent=2, sort_keys=True)
    if args.output is not None:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(text + "\n", encoding="utf-8")
        print(args.output)
    else:
        print(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
