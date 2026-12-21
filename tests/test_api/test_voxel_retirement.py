"""The retired voxel HTTP surface stays out of the public API schema."""

from fastapi.testclient import TestClient

from dreamulator import api


def test_voxel_http_endpoints_are_not_exposed() -> None:
    paths = TestClient(api.app).get("/openapi.json").json()["paths"]
    assert not [path for path in paths if "voxel" in path]
