"""Check what a browser receives, without the editable checkout on its import path."""

import re
import subprocess
import sys
from pathlib import Path
from zipfile import ZipFile

import numpy as np
import pydantic
import pytest

from scripts.release.browser_solver import export_browser_solver

ROOT = Path(__file__).resolve().parents[1]


def test_browser_solver_imports_and_notices(tmp_path: Path) -> None:
    export_browser_solver(ROOT, tmp_path)
    with ZipFile(tmp_path / "climate_solver.zip") as archive:
        assert archive.read("LICENSE") == (ROOT / "LICENSE").read_bytes()
        names = set(archive.namelist())
        for notice in (
            "SOURCES",
            "GPL-3.0",
            "LGPL-3.0",
            "ExoPlaSim-COPYING",
            "GPL-2.0",
            "Terrain-Diffusion-MIT",
        ):
            path = f"notices/{notice}.txt"
            assert archive.read(path) == (ROOT / "src/dreamulator" / path).read_bytes()
        assert not names.intersection(
            {
                "dreamulator/api.py",
                "dreamulator/cli.py",
                "dreamulator/gcm/runner.py",
                "dreamulator/gcm/fortran_patches.py",
                "dreamulator/map/minecraft_browser.py",
                "dreamulator/media/carto_render.py",
            }
        )
        assert b'"wikipedia"' not in archive.read("dreamulator/map/hypsometric_palettes.json")
        assert (
            archive.read("dreamulator/_node_td/td-core/tdRecipe.json")
            == (ROOT / "frontend/src/td-core/tdRecipe.json").read_bytes()
        )
        archive.extractall(tmp_path)

    # Verify the actual Python imports in the workers sharing this ZIP. Other
    # workers (sky, project preview, cartography and Minecraft) have separate inputs.
    imports = set()
    for worker in (ROOT / "frontend/src").rglob("*.ts"):
        text = worker.read_text(encoding="utf-8")
        if "loadBrowserSolver" in text:
            imports.update(re.findall(r"^(?:from|import) dreamulator\.[^\n]+", text, re.M))
    assert "from dreamulator.browser_build import build_world" in imports
    script = (
        """
import sys
sys.path.extend(sys.argv[1:])
sys.modules.update(pygplates=None, exoplasim=None)
"""
        + "\n".join(sorted(imports))
        + """
from dreamulator.engine import get_all_engines
engines = {cls.__name__ for cls in get_all_engines()}
assert engines == {'AstronomyEngine', 'GeologicalEngine',
                   'ClimateEngine', 'EcologyEngine', 'CivilizationEngine'}, engines
"""
    )
    packages = Path(pydantic.__file__).resolve().parents[1]
    subprocess.run(
        [sys.executable, "-I", "-S", "-c", script, str(tmp_path), str(packages)], check=True
    )


def test_reconstruction_reference_requires_matching_sample(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.syspath_prepend(str(ROOT / "scripts/geology"))
    monkeypatch.setitem(sys.modules, "pygplates", None)
    from paleo_earth_compare import EPOCHS, read_reference

    lon, lat = np.array([10.0, 0.0]), np.array([5.0, 4.0])
    path = tmp_path / "reference.npz"
    data = dict(
        longitude_deg=lon,
        latitude_deg=lat,
        epochs_myr=EPOCHS,
        plate_id=np.array([1, -1]),
        positions_xyz=np.broadcast_to([1.0, 0.0, 0.0], (len(EPOCHS), 2, 3)),
    )
    np.savez(path, **data)
    ids, points = read_reference(path, lon, lat)
    assert list(ids) == [1, -1] and tuple(points) == EPOCHS
    for field, value in (
        ("longitude_deg", lon[::-1]),
        ("latitude_deg", lat + 1),
        ("epochs_myr", EPOCHS[::-1]),
        ("plate_id", [-1, -1]),
        ("positions_xyz", np.zeros((len(EPOCHS), 2, 3))),
    ):
        np.savez(path, **{**data, field: value})
        with pytest.raises(ValueError):
            read_reference(path, lon, lat)
