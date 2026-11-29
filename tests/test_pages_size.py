"""Pages size guard: fail early instead of at deploy time."""

from __future__ import annotations

import importlib.util
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from pathlib import Path

_ROOT = __import__("pathlib").Path(__file__).resolve().parent.parent


def _guard() -> Any:
    spec = importlib.util.spec_from_file_location(
        "check_pages_size_under_test", _ROOT / "scripts" / "release" / "check_pages_size.py"
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_passes_below_the_limit(tmp_path: Path) -> None:
    guard = _guard()
    (tmp_path / "data").mkdir()
    (tmp_path / "data" / "world.json").write_bytes(b"x" * 1024)
    assert guard.check(tmp_path, limit_mib=1) == 0


def test_fails_above_the_limit_and_names_the_largest(tmp_path: Path, capsys) -> None:
    guard = _guard()
    (tmp_path / "big.bin").write_bytes(b"x" * (2 * guard.MIB))
    assert guard.check(tmp_path, limit_mib=1) == 1
    assert "big.bin" in capsys.readouterr().err
