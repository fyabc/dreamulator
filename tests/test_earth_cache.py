"""Check shared Earth inputs without downloading or modifying a world."""

from pathlib import Path
from zipfile import ZipFile

import pytest

from dreamulator import earth_cache, import_earth_tectonics, import_earth_watermask
from dreamulator.import_earth_elevation import prepare_etopo1
from scripts.earth import download_validation_data


def test_work_root_from_nested_directory(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.chdir(tmp_path)
    root = Path(__file__).resolve().parents[1]
    monkeypatch.delenv("DREAMULATOR_WORK_DIR", raising=False)
    assert earth_cache.work_dir() == root / "work"
    monkeypatch.setenv("DREAMULATOR_WORK_DIR", "local-data")
    assert earth_cache.work_dir() == root / "local-data"


def test_custom_cache_offline(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("DREAMULATOR_WORK_DIR", str(tmp_path))
    root = tmp_path / "earth"
    assert import_earth_tectonics._cache_dir() == root / "pb2002"
    assert import_earth_watermask._cache_dir() == root / "gshhg"
    archive = root / "etopo1" / "ETOPO1_Ice_g_gmt4.grd.gz"
    beck = root / "koppen" / "Beck_KG_V1.zip"
    soda = tmp_path / "climatology" / "soda_currents_mon_clim.nc"
    for path in (archive, beck, soda):
        path.parent.mkdir(parents=True)
        with path.open("wb") as f:
            f.truncate(1_000_001)

    monkeypatch.setattr("sys.argv", ["download_validation_data.py", "--dry-run"])
    download_validation_data.main()
    output = capsys.readouterr().out
    for path in (archive, beck, soda):
        assert str(path) in output
    assert prepare_etopo1(skip_download=True) == archive


def test_import_beck_from_cached_zip(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setenv("DREAMULATOR_WORK_DIR", str(tmp_path))
    archive = earth_cache.beck_archive()
    archive.parent.mkdir(parents=True)
    with ZipFile(archive, "w") as z:
        z.writestr(earth_cache.BECK_TIF, b"reference raster")
        z.writestr("other.tif", b"unrelated")
    raster = earth_cache.beck_raster()
    assert raster.read_bytes() == b"reference raster"
    assert not (archive.parent / "other.tif").exists()
    raster.write_bytes(b"existing raster")
    assert earth_cache.beck_raster().read_bytes() == b"existing raster"
