"""Bundle the shared Python solver and lazy plate models for browser experiments."""

import json
import shutil
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile


def export_browser_solver(root: Path, output: Path) -> None:
    """Ship the same Python pipeline and map codecs used by the CLI and API."""
    output.mkdir(parents=True, exist_ok=True)
    source = root / "src"
    with ZipFile(output / "climate_solver.zip", "w", ZIP_DEFLATED) as archive:
        package = source / "dreamulator"
        files = [*package.rglob("*.py"), *package.rglob("*.json")]
        for path in sorted(files):
            archive.write(path, path.relative_to(source))

    # The geology trial requests only the model selected for its ocean data.
    models = package / "map" / "plate_inference" / "model_data"
    manifest = json.loads((models / "manifest.json").read_text(encoding="utf-8"))
    for variant in manifest["variants"].values():
        name = variant["file"]
        shutil.copyfile(models / name, output / name)


if __name__ == "__main__":
    root = Path(__file__).resolve().parents[2]
    export_browser_solver(root, root / "frontend" / "public" / "data")
