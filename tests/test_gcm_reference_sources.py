import hashlib
from base64 import urlsafe_b64encode
from importlib.metadata import PathDistribution
from pathlib import Path

import pytest

from scripts.climate.gcm.verify_reference_sources import verify_source_files

SOURCE = "exoplasim/plasim/src/plasim.f90"
BUILD = "exoplasim/plasim/src/make_plasim"


@pytest.fixture
def sources(tmp_path: Path) -> tuple[PathDistribution, Path]:
    site = tmp_path / "site"
    checkout = tmp_path / "checkout"
    metadata = site / "exoplasim-3.4.2.dist-info"
    metadata.mkdir(parents=True)
    content = b"test input\n"
    checksum = urlsafe_b64encode(hashlib.sha256(content).digest()).decode("ascii").rstrip("=")
    for directory in (site, checkout):
        for name in (SOURCE, BUILD):
            target = directory / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)
    (metadata / "RECORD").write_text(
        "".join(f"{name},sha256={checksum},{len(content)}\n" for name in (SOURCE, BUILD))
        + "exoplasim/plasim/src/__pycache__/package.cpython-312.pyc,,\n",
        encoding="utf-8",
    )
    return PathDistribution(metadata), checkout


def test_verifies_source_and_build_inputs(sources: tuple[PathDistribution, Path]) -> None:
    assert set(verify_source_files(*sources)) == {SOURCE, BUILD}


def test_rejects_modified_install_even_when_checkout_matches(
    sources: tuple[PathDistribution, Path],
) -> None:
    installed, checkout = sources
    for directory in (installed.locate_file(""), checkout):
        (directory / SOURCE).write_bytes(b"modified input\n")
    with pytest.raises(ValueError, match="does not match the package RECORD"):
        verify_source_files(installed, checkout)


def test_rejects_mismatched_checkout(sources: tuple[PathDistribution, Path]) -> None:
    installed, checkout = sources
    (checkout / BUILD).write_bytes(b"changed build input\n")
    with pytest.raises(ValueError, match="Checkout differs from the installed source"):
        verify_source_files(installed, checkout)


def test_rejects_record_without_build_inputs(sources: tuple[PathDistribution, Path]) -> None:
    installed, checkout = sources
    record_path = installed.locate_file("exoplasim-3.4.2.dist-info/RECORD")
    source_record = record_path.read_text(encoding="utf-8").splitlines(keepends=True)[0]
    record_path.write_text(source_record, encoding="utf-8")
    with pytest.raises(ValueError, match="Missing source input .*: make_plasim"):
        verify_source_files(installed, checkout)
