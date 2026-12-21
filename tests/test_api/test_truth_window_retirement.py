"""The retired truth-window crop endpoint stays out of the public API schema."""

from fastapi.testclient import TestClient

from dreamulator import api


def test_truth_window_endpoint_is_not_exposed() -> None:
    paths = TestClient(api.app).get("/openapi.json").json()["paths"]
    assert not [path for path in paths if path.endswith("/truth-window")]
