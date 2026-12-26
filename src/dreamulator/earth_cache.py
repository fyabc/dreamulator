"""Shared locations for Earth reference data, independent of world outputs."""

from __future__ import annotations

import os
from pathlib import Path
from zipfile import ZipFile

SODA_CURRENTS_NC = "soda_currents_mon_clim.nc"
BECK_TIF = "Beck_KG_V1_present_0p083.tif"


def work_dir() -> Path:
    """Resolve relative paths against the source checkout, or cwd for installed builds."""
    root = Path(__file__).resolve().parents[2]
    if not (root / "pyproject.toml").is_file():
        root = Path.cwd()
    return root / os.environ.get("DREAMULATOR_WORK_DIR", "work")


def earth_cache(dataset: str) -> Path:
    return work_dir() / "earth" / dataset


def etopo1_archive() -> Path:
    return earth_cache("etopo1") / "ETOPO1_Ice_g_gmt4.grd.gz"


def beck_archive() -> Path:
    return earth_cache("koppen") / "Beck_KG_V1.zip"


def beck_raster() -> Path:
    """Allow offline imports directly after downloading the Beck reference ZIP."""
    archive = beck_archive()
    raster = archive.with_name(BECK_TIF)
    if not raster.exists() and archive.is_file():
        with ZipFile(archive) as source:
            raster.write_bytes(source.read(BECK_TIF))
    return raster
