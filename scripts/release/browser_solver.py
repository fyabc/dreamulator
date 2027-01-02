"""Bundle the shared Python solver and lazy plate models for browser experiments."""

import ast
import json
import shutil
from importlib.util import resolve_name
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

# Entry points imported by Pyodide workers, plus engines discovered by pkgutil.
# Keep local imports inside functions: many are only reached during a build.
_ENTRIES = (
    "browser_build",
    "browser_terrain",
    "climate_copy",
    "climate_input",
    "climate_support",
    "climate_trial",
    "life_overview",
    "gcm.eps_archive",
    "world_upgrade",
    "engine.astronomy",
    "engine.geological",
    "engine.climate",
    "engine.ecology",
    "engine.civilization",
    "engine.civilization_grid",
    "map.elevation_input",
    "map.export",
    "map.importer",
    "map.material_grid",
    "map.models",
    "map.pipeline_types",
    "map.plate_inference.browser",
    "map.td_world_source",
)


def _imports(path: Path, package: str) -> set[str]:
    tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    names: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            names.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            base = resolve_name("." * node.level + (node.module or ""), package)
            names.add(base)
            names.update(f"{base}.{alias.name}" for alias in node.names)
    return names


def browser_modules(source: Path) -> list[Path]:
    """Trace local imports without importing optional server dependencies on the build host."""
    modules = {}
    for path in (source / "dreamulator").rglob("*.py"):
        name = ".".join(path.relative_to(source).with_suffix("").parts)
        modules[name.removesuffix(".__init__")] = path

    pending = {"dreamulator." + entry for entry in _ENTRIES}
    selected: set[str] = set()
    while pending:
        name = pending.pop()
        path = modules[name]
        selected.add(name)
        parent = name.rpartition(".")[0]
        package = name if path.name == "__init__.py" else parent
        imports = _imports(path, package) | {parent}
        pending.update((imports & modules.keys()) - selected)
    host_only = {
        "dreamulator.gcm.fortran_patches",
        "dreamulator.gcm.runner",
        "dreamulator.cli",
        "dreamulator.api",
    }
    if selected & host_only:
        raise ValueError(
            f"Browser solver imports host-only modules: {sorted(selected & host_only)}"
        )
    return sorted(modules[name] for name in selected)


def export_browser_solver(root: Path, output: Path) -> None:
    """Ship the same Python pipeline and map codecs used by the CLI and API."""
    output.mkdir(parents=True, exist_ok=True)
    source = root / "src"
    with ZipFile(output / "climate_solver.zip", "w", ZIP_DEFLATED) as archive:
        package = source / "dreamulator"
        archive.write(root / "LICENSE", "LICENSE")
        archive.write(
            root / "frontend/src/td-core/tdRecipe.json",
            "dreamulator/_node_td/td-core/tdRecipe.json",
        )
        for notice in sorted((package / "notices").glob("*.txt")):
            archive.write(notice, f"notices/{notice.name}")
        files = [*browser_modules(source), *package.rglob("*.json")]
        for path in sorted(files):
            archive.write(path, path.relative_to(source))

    # The geology trial requests only the model selected for its ocean data.
    models = package / "map" / "plate_inference" / "model_data"
    manifest = json.loads((models / "manifest.json").read_text(encoding="utf-8"))
    for variant in manifest["variants"].values():
        name = variant["file"]
        shutil.copyfile(models / name, output / name)


def export_sky_solver(root: Path, output: Path) -> None:
    """Package the Python sky query without importing the world-building pipeline.

    Pyodide unpacks these modules as namespace packages. The regular package
    initializers also import engine discovery, all world models, and the RNG,
    which would pull NumPy and Astropy into a scalar ephemeris query.
    """
    output.mkdir(parents=True, exist_ok=True)
    source = root / "src" / "dreamulator"
    modules = (
        "engine/ephemeris.py",
        "engine/sky_geometry.py",
        "engine/stellar_physics.py",
        "models/catalog.py",
        "query_registry.py",
    )
    with ZipFile(output / "sky_solver.zip", "w", ZIP_DEFLATED) as archive:
        archive.write(root / "LICENSE", "LICENSE")
        archive.write(source / "notices/Project.txt", "notices/Project.txt")
        for module in modules:
            archive.write(source / module, f"dreamulator/{module}")


if __name__ == "__main__":
    root = Path(__file__).resolve().parents[2]
    data = root / "frontend" / "public" / "data"
    export_browser_solver(root, data)
    export_sky_solver(root, data)
