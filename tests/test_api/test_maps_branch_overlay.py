"""API tests for per-file branch → root fallback on map endpoints.

A branch that forks at the climate layer legitimately ships only climate
products in its own ``maps/`` dir; terrain products (map.yaml, elevation.png,
plates…) live only in the root world's ``maps/``.  Directory-level
resolution alone 404s those files for such branches (the branch dir exists,
so it wins).  These tests pin the per-file overlay semantics: files present
in the branch overlay win, missing files fall back to the root world.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from dreamulator.api_routes import maps as maps_module
from dreamulator.map.export import MESH_FILENAME
from dreamulator.map.koppen_product import OBSERVED_KOPPEN_FILE
from dreamulator.map.manager import MapManager
from dreamulator.world_manager import WorldManager
from tests.test_api.test_world_documents import _write, _write_yaml

if TYPE_CHECKING:
    from pathlib import Path

PLANET = "planet_x"
ROOT_MONTHLY = b"root-monthly-climate"
BRANCH_MONTHLY = b"branch-gcm-monthly-climate"
ROOT_YEARLY = b"root-yearly-climate"
ROOT_ELEVATION = b"\x89PNG-root-elevation"

BASE = f"/api/worlds/test-world/maps/{PLANET}"
BRANCH_Q = "?branch=gcm-branch"


def _write_bin(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)


def _build_world(world: Path) -> None:
    # Root world: full terrain + climate products.
    root_maps = world / "maps" / PLANET
    _write_yaml(root_maps / "map.yaml", {"planet_id": PLANET, "width": 8, "height": 4})
    _write_bin(root_maps / "elevation.png", ROOT_ELEVATION)
    _write_bin(root_maps / "climate_monthly.msgpack", ROOT_MONTHLY)
    _write_bin(root_maps / "climate_yearly.msgpack", ROOT_YEARLY)
    _write(
        root_maps / "plates.json",
        '{"plates": [{"id": "p1", "name": "Plate One", '
        '"euler_pole": {"x": 0.0, "y": 0.0, "z": 1.0, "omega_rad_yr": 1e-8}}]}',
    )
    # Climate-fork branch: only its own climate product, no terrain products.
    branch = world / "branches" / "gcm-branch"
    _write_bin(branch / "maps" / PLANET / "climate_monthly.msgpack", BRANCH_MONTHLY)
    _write_yaml(branch / "branch.yaml", {"name": "gcm-branch", "fork_layer": "climate"})


@pytest.fixture
def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> TestClient:
    worlds_dir = tmp_path / "worlds"
    _build_world(worlds_dir / "test-world")
    monkeypatch.setattr(maps_module, "_manager", WorldManager(worlds_dir))
    app = FastAPI()
    app.include_router(maps_module.router)
    return TestClient(app)


def test_branch_elevation_preview_preserves_source(client: TestClient, tmp_path: Path) -> None:
    import io

    import numpy as np
    from PIL import Image

    from dreamulator.map.elevation_codec import encode_elevation

    height = np.repeat(np.array([[0.0, 0.5, 1.0]]), 640, axis=1)
    payload = encode_elevation(np.repeat(height, 960, axis=0))
    _write_bin(tmp_path / "worlds" / "test-world" / "maps" / PLANET / "elevation.png", payload)
    response = client.get(f"{BASE}/elevation{BRANCH_Q}&preview=true")
    assert response.headers["content-type"] == "image/png"
    with Image.open(io.BytesIO(response.content)) as preview:
        assert preview.mode == "L" and preview.size == (640, 320)
        assert preview.getextrema() == (0, 255)
        assert preview.getpixel((320, 160)) in (127, 128)
    assert client.get(f"{BASE}/elevation{BRANCH_Q}").content == payload


def test_branch_meta_falls_back_to_root(client: TestClient) -> None:
    r = client.get(f"{BASE}/meta{BRANCH_Q}")
    assert r.status_code == 200
    assert r.json()["planet_id"] == PLANET


def test_koppen_follows_displayed_mesh(client: TestClient, tmp_path: Path) -> None:
    world = tmp_path / "worlds" / "test-world"
    root = world / "maps" / PLANET
    branch = world / "branches" / "gcm-branch" / "maps" / PLANET
    (root / MESH_FILENAME).touch()
    _write(
        root / "climate_metadata.json",
        '{"source":"NCEP/NCAR Reanalysis 1 + GPCP v2.3 + Beck et al. (2018)"}',
    )
    assert client.get(f"{BASE}/meta").json()["koppen"] == {"source": "observed", "raster": False}
    assert client.get(f"{BASE}/koppen-observed").status_code == 404

    (root / OBSERVED_KOPPEN_FILE).write_bytes(b"observed-class-pixels")
    assert client.get(f"{BASE}/meta{BRANCH_Q}").json()["koppen"] == {
        "source": "observed",
        "raster": True,
    }
    assert client.get(f"{BASE}/koppen-observed{BRANCH_Q}").content == b"observed-class-pixels"

    (branch / MESH_FILENAME).touch()
    assert client.get(f"{BASE}/meta{BRANCH_Q}").json()["koppen"] == {
        "source": "model",
        "same_grid_monthly": True,
    }
    assert client.get(f"{BASE}/koppen-observed{BRANCH_Q}").status_code == 404
    (branch / "climate_monthly.msgpack").unlink()
    assert client.get(f"{BASE}/meta{BRANCH_Q}").json()["koppen"]["same_grid_monthly"] is False


def test_branch_elevation_falls_back_to_root(client: TestClient) -> None:
    r = client.get(f"{BASE}/elevation{BRANCH_Q}")
    assert r.status_code == 200
    assert r.content == ROOT_ELEVATION


def test_nested_climate_branch_inherits_its_parents_terrain(
    client: TestClient, tmp_path: Path
) -> None:
    branches = tmp_path / "worlds" / "test-world" / "branches"
    parent = branches / "gcm-branch" / "maps" / PLANET
    _write_bin(parent / "elevation.png", b"parent-heightmap")
    _write_yaml(parent / "map.yaml", {"planet_id": PLANET, "width": 32, "height": 16})
    _write_yaml(
        branches / "eps-result" / "branch.yaml",
        {"name": "eps-result", "parent": "gcm-branch", "fork_layer": "climate"},
    )
    _write_bin(
        branches / "eps-result" / "maps" / PLANET / "climate_monthly.msgpack", b"eps-climate"
    )

    query = "?branch=eps-result"
    assert client.get(f"{BASE}/elevation{query}").content == b"parent-heightmap"
    assert client.get(f"{BASE}/meta{query}").json()["width"] == 32


def test_branch_truth_is_served_as_a_png_rendition(client: TestClient, tmp_path: Path) -> None:
    """Without a truth the endpoint is a plain 404; with one, the branch falls
    back to the root world's TIFF and receives its codes in a 16-bit PNG."""
    from io import BytesIO

    import numpy as np
    import tifffile
    from PIL import Image

    assert client.get(f"{BASE}/truth").status_code == 404

    root = tmp_path / "worlds" / "test-world" / "maps" / PLANET
    values = (np.arange(16, dtype=np.uint32).reshape(2, 8) * 4093).astype(np.uint16)
    (root / "terrain").mkdir()
    tifffile.imwrite(root / "terrain" / "truth.tif", values)
    _write(
        root / "terrain" / "truth.json",
        '{"encoding": {"dtype": "uint16", "offset_m": -10.0, "scale_m": 0.001}}',
    )

    r = client.get(f"{BASE}/truth{BRANCH_Q}")
    assert r.status_code == 200
    assert r.headers["content-type"] == "image/png"
    assert np.array_equal(np.asarray(Image.open(BytesIO(r.content))), values)
    assert (root / "terrain" / "truth.png").is_file()


def test_branch_own_truth_precedes_root(client: TestClient, tmp_path: Path) -> None:
    """A branch with its own truth uses it; root truth is only a fallback."""
    from io import BytesIO

    import numpy as np
    import tifffile
    from PIL import Image

    root = tmp_path / "worlds" / "test-world" / "maps" / PLANET
    branch = tmp_path / "worlds" / "test-world" / "branches" / "gcm-branch" / "maps" / PLANET
    root_values = np.arange(16, dtype=np.uint16).reshape(2, 8)
    branch_values = (np.arange(16, dtype=np.uint16) + 100).reshape(2, 8)
    (root / "terrain").mkdir(parents=True)
    (branch / "terrain").mkdir(parents=True)
    tifffile.imwrite(root / "terrain" / "truth.tif", root_values)
    _write(
        root / "terrain" / "truth.json",
        '{"encoding": {"dtype": "uint16", "offset_m": 0.0, "scale_m": 0.001}}',
    )
    tifffile.imwrite(branch / "terrain" / "truth.tif", branch_values)
    _write(
        branch / "terrain" / "truth.json",
        '{"encoding": {"dtype": "uint16", "offset_m": 0.0, "scale_m": 0.001}}',
    )

    r = client.get(f"{BASE}/truth{BRANCH_Q}")
    assert r.status_code == 200
    assert np.array_equal(np.asarray(Image.open(BytesIO(r.content))), branch_values)
    assert (branch / "terrain" / "truth.png").is_file()
    assert not (root / "terrain" / "truth.png").exists()


def test_branch_climate_monthly_prefers_overlay(client: TestClient) -> None:
    """The branch's own climate product wins over root's — no fallback."""
    r = client.get(f"{BASE}/climate-monthly{BRANCH_Q}")
    assert r.status_code == 200
    assert r.content == BRANCH_MONTHLY


def test_branch_climate_yearly_falls_back_to_root(client: TestClient) -> None:
    r = client.get(f"{BASE}/climate-yearly{BRANCH_Q}")
    assert r.status_code == 200
    assert r.content == ROOT_YEARLY


def test_branch_climate_missing_everywhere_still_404(client: TestClient) -> None:
    """Fallback does not mask genuinely missing data (no such planet anywhere)."""
    r = client.get("/api/worlds/test-world/maps/planet_y/climate-yearly" + BRANCH_Q)
    assert r.status_code == 404


def test_layer_export_inherits_metadata_mesh_and_plate_catalog(tmp_path: Path) -> None:
    world = tmp_path / "example"
    _build_world(world)
    mesh = world / "maps" / PLANET / "mesh" / MESH_FILENAME
    _write_bin(mesh, b"root-mesh")
    manager = MapManager(world, "gcm-branch")
    assert manager.get_map_metadata(PLANET).width == 8
    assert manager.find_map_artifact(PLANET, "mesh_combined") == mesh
    assert [plate.id for plate in manager.get_plates(PLANET)] == ["p1"]


def test_branch_plates_falls_back_to_root(client: TestClient) -> None:
    r = client.get(f"{BASE}/plates{BRANCH_Q}")
    assert r.status_code == 200
    assert [p["id"] for p in r.json()] == ["p1"]


def test_root_endpoints_unaffected(client: TestClient) -> None:
    """Without ?branch the root world's own data is served (no regression)."""
    assert client.get(f"{BASE}/meta").status_code == 200
    assert client.get(f"{BASE}/elevation").content == ROOT_ELEVATION
    assert client.get(f"{BASE}/climate-monthly").content == ROOT_MONTHLY
