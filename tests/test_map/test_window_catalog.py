"""Window metadata must stay optional, scope-bound and incremental."""

import hashlib
import json
from pathlib import Path

import pytest

from dreamulator.map import window_catalog as index


def _put(directory: Path, data: dict[str, object]) -> str:
    payload = json.dumps(data).encode()
    digest = hashlib.sha256(payload).hexdigest()
    (directory / "windows" / f"{digest}.json").write_bytes(payload)
    return digest


def test_catalog_reconcile_and_rebuild(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    manifest = b'{"planet":"test","grid_id":"sample"}'
    parent = hashlib.sha256(manifest).hexdigest()
    directory = index.revision_dir(tmp_path, parent)
    assert directory.name == "r-" + parent[:24]
    (directory / "windows").mkdir(parents=True)
    (directory / "manifest.json").write_bytes(manifest)
    data = dict(
        planet="test",
        parent=parent,
        state="accepted",
        grid={"grid_id": "sample"},
        view=dict(lat=0, lon=0, span_km=1, span_km_y=1),
        tiles={"1/0/0": "sample"},
        tier="truth",
        requested_tier="truth",
        fallback=None,
    )
    key = _put(directory, data)
    expected = index.collect(directory, parent, "test", persist=True)
    assert expected["windows"][key]["tiles"] == ["1/0/0"]
    index._candidate.cache_clear()
    reads = []
    read = Path.read_bytes

    def trace(path: Path) -> bytes:
        if path.parent.name == "windows":
            reads.append(path.stem)
        return read(path)

    monkeypatch.setattr(Path, "read_bytes", trace)
    assert index.collect(directory, parent, "test") == expected
    assert not reads
    other = _put(directory, {**data, "view": dict(lat=22, lon=0, span_km=1, span_km_y=1)})
    assert len(index.collect(directory, parent, "test", persist=True)["windows"]) == 2
    assert reads == [other]
    original = directory / "windows" / f"{key}.json"
    original.write_bytes(b"invalid")
    assert set(index.collect(directory, parent, "test")["windows"]) == {other}
    original.rename(directory / "removed")
    (directory / index.NAME).write_text("{}", encoding="utf-8")
    index._candidate.cache_clear()
    assert set(index.collect(directory, parent, "test")["windows"]) == {other}
    assert reads == [other, key, other]
    with pytest.raises(ValueError, match="Wrong planet"):
        index.collect(directory, parent, "foreign")
    with pytest.raises(ValueError, match="Corrupt root"):
        index.collect(directory, parent[:24] + "f" * 40, "test")
    directory.rename(tmp_path / parent)
    assert index.revision_dir(tmp_path, parent).name == parent
