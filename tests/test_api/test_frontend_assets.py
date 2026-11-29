from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from dreamulator import api


@pytest.mark.parametrize(
    ("filename", "content_type"),
    [("pyodide.mjs", "application/javascript"), ("pyodide.asm.wasm", "application/wasm")],
)
def test_serves_browser_runtime_assets(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, filename: str, content_type: str
) -> None:
    monkeypatch.setattr(api, "_frontend_dist", tmp_path)
    runtime_path = Path("playground-runtime") / "v314" / filename
    asset = tmp_path / runtime_path
    asset.parent.mkdir(parents=True)
    asset.write_bytes(b"runtime asset")

    response = TestClient(api.app).get(f"/{runtime_path.as_posix()}")

    assert response.status_code == 200
    assert response.headers["content-type"] == content_type
    assert response.content == b"runtime asset"


def test_recognises_a_static_bundle_by_its_build_mode_stamp(tmp_path: Path) -> None:
    # Both bundles ship public/data, so the stamp vite injects into index.html
    # is the only reliable sign of a static build.
    assert api._is_static_build(tmp_path) is False  # no index.html at all
    (tmp_path / "index.html").write_text(
        '<html><head><meta name="dreamulator-build-mode" content="api"></head></html>',
        encoding="utf-8",
    )
    assert api._is_static_build(tmp_path) is False
    (tmp_path / "index.html").write_text(
        '<html><head><meta name="dreamulator-build-mode" content="static"></head></html>',
        encoding="utf-8",
    )
    assert api._is_static_build(tmp_path) is True
    # A bundle from before the stamp carries no verdict.
    (tmp_path / "index.html").write_text("<html></html>", encoding="utf-8")
    assert api._is_static_build(tmp_path) is False
