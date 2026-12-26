"""Bake the video cloud shells for a mapped, wet terrestrial body."""

import argparse
from pathlib import Path

import yaml

from dreamulator.map.export import find_mesh_file
from dreamulator.media.cloud_atlas import bake_atlas


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("map_dir", type=Path)
    parser.add_argument("--width", type=int, choices=(1024, 2048, 4096), default=2048)
    args = parser.parse_args()
    mesh = find_mesh_file(args.map_dir)
    if mesh is None:
        parser.error("No CVT mesh in the supplied map directory")
    meta = yaml.safe_load((args.map_dir / "map.yaml").read_text(encoding="utf-8"))
    print(bake_atlas(mesh, float(meta.get("radius_km") or 6371), args.width))


if __name__ == "__main__":
    main()
