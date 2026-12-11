"""Unit tests for locating the Terrain Diffusion checkout used by refinement."""

from __future__ import annotations

import os
from typing import TYPE_CHECKING

import pytest

from dreamulator.media import terrain_refine
from dreamulator.media.terrain_refine import (
    TD_DIR_ENV,
    TdUnavailableError,
    _td_search_roots,
    find_td_checkout,
    search_td_checkout,
    td_checkout,
)

if TYPE_CHECKING:
    from pathlib import Path


def checkout(parent: Path, name: str = "terrain-diffusion") -> Path:
    """A directory that passes the checkout test: its own virtual environment."""
    repo = parent / name
    python = repo / ".venv" / "bin" / "python"
    python.parent.mkdir(parents=True)
    python.touch()
    return repo


def workdir(tmp_path: Path) -> Path:
    """An empty search root; pytest's own session folder must never be its parent."""
    work = tmp_path / "work" / "project"
    work.mkdir(parents=True)
    return work


def test_environment_variable_wins_over_the_search(tmp_path: Path, monkeypatch) -> None:
    checkout(tmp_path / "tools")
    explicit = checkout(tmp_path / "elsewhere")
    monkeypatch.setenv(TD_DIR_ENV, str(explicit))
    assert find_td_checkout() == (explicit, "environment")


def test_search_finds_a_nested_checkout_within_three_levels(tmp_path: Path) -> None:
    work = workdir(tmp_path)
    nested = checkout(work / "vendor" / "external")
    assert search_td_checkout([work]) == nested


def test_search_does_not_go_deeper_than_three_levels(tmp_path: Path) -> None:
    work = workdir(tmp_path)
    checkout(work / "a" / "b" / "c" / "d")
    assert search_td_checkout([work]) is None


@pytest.mark.parametrize("skipped", ["node_modules", "dist", ".cache"])
def test_search_skips_dependency_build_and_dot_directories(tmp_path: Path, skipped: str) -> None:
    work = workdir(tmp_path)
    checkout(work / skipped / "tools")
    assert search_td_checkout([work]) is None


@pytest.mark.skipif(os.name != "nt", reason="Windows hides system folders by file attribute")
def test_search_skips_directories_hidden_in_windows(tmp_path: Path) -> None:
    import ctypes

    work = workdir(tmp_path)
    hidden = work / "AppData"
    checkout(hidden / "Local")
    assert ctypes.windll.kernel32.SetFileAttributesW(str(hidden), 2)
    assert search_td_checkout([work]) is None


def test_search_requires_a_virtual_environment(tmp_path: Path) -> None:
    work = workdir(tmp_path)
    (work / "a" / "terrain-diffusion" / ".venv").mkdir(parents=True)
    valid = checkout(work / "b")
    assert search_td_checkout([work]) == valid


def test_search_prefers_the_shallowest_checkout(tmp_path: Path) -> None:
    work = workdir(tmp_path)
    checkout(work / "a" / "deep")
    shallow = checkout(work / "b")
    assert search_td_checkout([work]) == shallow


def test_search_finds_a_checkout_next_to_the_root(tmp_path: Path) -> None:
    work = workdir(tmp_path)
    grouped = checkout(work.parent / "tools")
    assert search_td_checkout([work]) == grouped
    sibling = checkout(work.parent)
    assert search_td_checkout([work]) == sibling


def test_search_accepts_the_root_itself(tmp_path: Path) -> None:
    repo = checkout(workdir(tmp_path) / "vendor")
    assert search_td_checkout([repo]) == repo


def test_search_roots_are_the_working_directory_and_the_checkout(
    tmp_path: Path, monkeypatch
) -> None:
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(terrain_refine, "_source_checkout", lambda: tmp_path / "src")
    assert _td_search_roots() == [tmp_path.resolve(), (tmp_path / "src").resolve()]
    monkeypatch.setattr(terrain_refine, "_source_checkout", lambda: tmp_path)
    assert _td_search_roots() == [tmp_path.resolve()]


def test_a_failed_search_is_repeated_and_a_hit_remembered(tmp_path: Path, monkeypatch) -> None:
    work = workdir(tmp_path)
    monkeypatch.delenv(TD_DIR_ENV, raising=False)
    monkeypatch.setattr(terrain_refine, "_detected_td", None)
    monkeypatch.setattr(terrain_refine, "_td_search_roots", lambda: [work])
    assert find_td_checkout() is None
    repo = checkout(work / "tools")
    assert find_td_checkout() == (repo, "detected")
    (repo / ".venv" / "bin" / "python").unlink()
    assert find_td_checkout() == (repo, "detected")


def test_checkout_reports_why_it_is_unusable(tmp_path: Path, monkeypatch) -> None:
    work = workdir(tmp_path)
    monkeypatch.delenv(TD_DIR_ENV, raising=False)
    monkeypatch.setattr(terrain_refine, "_detected_td", None)
    monkeypatch.setattr(terrain_refine, "_td_search_roots", lambda: [work])
    with pytest.raises(TdUnavailableError, match=TD_DIR_ENV) as missing:
        td_checkout()
    assert missing.value.reason == "td_dir_missing"
    broken = tmp_path / "terrain-diffusion"
    broken.mkdir()
    monkeypatch.setenv(TD_DIR_ENV, str(broken))
    with pytest.raises(TdUnavailableError, match="Python environment") as no_venv:
        td_checkout()
    assert no_venv.value.reason == "td_python_missing"
