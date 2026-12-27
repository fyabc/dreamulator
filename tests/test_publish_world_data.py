"""Release archives must respect the same city visibility as the website."""

from __future__ import annotations

import importlib
import json
import tarfile
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    import pytest


def test_only_catalogued_city_plans_ship(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / "scripts" / "release"))
    publish = importlib.import_module("publish_world_data")
    worlds = tmp_path / "worlds"
    expected = set()
    for world in ("demo", "earth/branches/north"):
        derived = worlds / world / "layers/civilization/derived"
        cities = derived / "cities"
        (cities / "local-preview").mkdir(parents=True)
        preview = json.dumps({"hydrology": {"source": "local-preview"}})
        (cities / "local-preview/050088.json").write_text(preview, encoding="utf-8")
        (cities / "custom.json").write_text(preview, encoding="utf-8")
        (cities / "invalid.json").write_text("{", encoding="utf-8")
        for name in ("cities/official.json", "settlements.json"):
            path = derived / name
            path.write_text("{}", encoding="utf-8")
            expected.add(path.relative_to(worlds).as_posix())

    archive = tmp_path / "worlds.tar.gz"
    assert publish._package(worlds, archive) == len(expected)
    with tarfile.open(archive) as package:
        assert set(package.getnames()) == expected
