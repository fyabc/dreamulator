"""CLI smoke tests for map plates."""

from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np
from PIL import Image

if TYPE_CHECKING:
    from pathlib import Path
from typer.testing import CliRunner

from dreamulator.cli import app

runner = CliRunner(env={"COLUMNS": "120", "NO_COLOR": "1", "TERM": "dumb"})


def test_help_does_not_import_sklearn() -> None:
    result = runner.invoke(app, ["map", "plates", "--help"])
    assert result.exit_code == 0
    assert "--ocean-mode" in result.output
    assert "--cells" in result.output


def test_missing_file_is_rejected() -> None:
    result = runner.invoke(app, ["map", "plates", "does-not-exist.png"])
    assert result.exit_code == 2


def test_non_global_aspect_is_rejected(tmp_path: Path) -> None:
    image = tmp_path / "square.png"
    Image.fromarray(np.zeros((32, 32), dtype=np.uint8)).save(image)
    result = runner.invoke(app, ["map", "plates", str(image)])
    assert result.exit_code == 2
    assert "2:1" in result.output


def test_unknown_ocean_mode_is_rejected(tmp_path: Path) -> None:
    image = tmp_path / "global.png"
    Image.fromarray(np.zeros((16, 32), dtype=np.uint8)).save(image)
    result = runner.invoke(app, ["map", "plates", str(image), "--ocean-mode", "sideways"])
    assert result.exit_code == 2
