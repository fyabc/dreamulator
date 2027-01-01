"""Release checks that run without npm packages or network access."""

import json
import subprocess
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile

import pytest

from scripts.release.web_distribution import MANIFEST, node_credits, public_path, source_archive

ROOT = Path(__file__).resolve().parents[1]


@pytest.mark.parametrize(
    "name",
    [
        ".codex-attachments/file",
        "private/notes.md",
        "frontend/.env.local",
        "data/worlds/demo/input.yaml",
        "frontend/public/data/worlds.json",
        "frontend/public/playground-runtime/main.wasm",
        "frontend/node_modules/test.js",
        "src/../private/test",
        "src/C:/secret",
        "frontend/dist/assets/index.js",
    ],
)
def test_not_source(name: str) -> None:
    assert not public_path(name)


def test_source_includes_build_inputs_and_rebuilds_outside_git(tmp_path: Path) -> None:
    root = tmp_path / "source"
    subprocess.run(["git", "init", "-q", str(root)], check=True)
    for name in [
        "BUILDING.md",
        "LICENSE",
        "frontend/package-lock.json",
        "uv.lock",
        "scripts/release/web_distribution.py",
        "frontend/.env.static",
        "frontend/src/main.ts",
        "private/note.md",
        "data/worlds/local/world.yaml",
    ]:
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(name, encoding="utf-8")
    subprocess.run(["git", "add", "-f", "."], cwd=root, check=True)
    (root / "frontend/src/main.ts").write_text("actual source", encoding="utf-8")
    src = source_archive(root)
    with ZipFile(BytesIO(src)) as archive:
        assert archive.read("dreamulator/frontend/src/main.ts") == b"actual source"
        files = json.loads(archive.read("dreamulator/" + MANIFEST))["files"]
        assert "frontend/.env.static" in files
        assert not any(f.startswith(("private/", "data/worlds/")) for f in files)
        archive.extractall(tmp_path)
    assert source_archive(tmp_path / "dreamulator") == src
    (root / "frontend/src/new.ts").touch()
    with pytest.raises(ValueError, match="untracked"):
        source_archive(root)


def test_npm_credits_require_matching_versions_and_license(tmp_path: Path) -> None:
    key = "node_modules/cesium"
    directory = tmp_path / key
    directory.mkdir(parents=True)
    (tmp_path / "package-lock.json").write_text(
        json.dumps({"packages": {key: {"version": "1"}}}), encoding="utf-8"
    )
    metadata = directory / "package.json"
    metadata.write_text('{"name":"cesium","version":"1"}', encoding="utf-8")
    with pytest.raises(ValueError, match="permission text"):
        node_credits(tmp_path, [])
    (directory / "LICENSE.md").write_text("Permission", encoding="utf-8")
    (directory / "NOTICE").write_text("Credit", encoding="utf-8")
    [notice] = node_credits(tmp_path, [key, key])
    assert "Credit" in notice and "Permission" in notice
    metadata.write_text('{"name":"cesium","version":"2"}', encoding="utf-8")
    with pytest.raises(ValueError, match="lockfile"):
        node_credits(tmp_path, [])


def test_project_license_and_independent_package() -> None:
    license_bytes = (ROOT / "LICENSE").read_bytes().replace(b"\r\n", b"\n")
    assert license_bytes == (ROOT / "src/dreamulator/notices/GPL-3.0.txt").read_bytes().replace(
        b"\r\n", b"\n"
    )
    assert (ROOT / "packages/conlang/LICENSE").read_text(encoding="utf-8").startswith("MIT License")
    assert (
        json.loads((ROOT / "frontend/package.json").read_text(encoding="utf-8"))["license"]
        == "GPL-3.0-only"
    )


def test_license_text_opens_inline_and_source_is_a_zip(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from fastapi.testclient import TestClient

    from dreamulator import api

    monkeypatch.setattr(api, "_frontend_dist", tmp_path)
    files = tmp_path / "notices"
    files.mkdir()
    (files / "SOURCES.txt").write_text("计算组件", encoding="utf-8")
    (files / "source.zip").write_bytes(b"PK")
    with TestClient(api.app) as client:
        response = client.get("/notices/SOURCES.txt")
        assert response.headers["content-type"] == "text/plain; charset=utf-8"
        assert response.text == "计算组件"
        assert client.get("/notices/source.zip").headers["content-type"] == "application/zip"
