"""Tests for isolated subprocess world build worker."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest

from dreamulator.build_worker import (
    deserialize_pipeline_event,
    run_build_in_subprocess,
    serialize_pipeline_event,
)
from dreamulator.engine.progress import EngineStep, PipelineEvent, StageState
from dreamulator.models.layers import Layer
from dreamulator.world_manager import WorldManager

if TYPE_CHECKING:
    from pathlib import Path


def test_pipeline_event_json_roundtrip() -> None:
    ev = PipelineEvent(
        engine="geology",
        layer=Layer.GEOLOGICAL,
        state=StageState.RUNNING,
        bootstrap=False,
        errors=("warn1",),
        step=EngineStep(name="cvt", completed=3, total=10, pass_number=2, plan=("cvt", "plates")),
        planned_steps=("cvt", "plates"),
        warning="climate_fast_orbit_approximation",
    )
    restored = deserialize_pipeline_event(serialize_pipeline_event(ev))
    assert restored == ev


def test_run_build_in_subprocess_streams_events_and_returns_summary(tmp_path: Path) -> None:
    manager = WorldManager(tmp_path / "worlds")
    manager.create_world("subproc_test", template="minimal", seed=42)
    world_dir = manager.world_dir("subproc_test")

    observed: list[PipelineEvent] = []
    summary = run_build_in_subprocess(
        world_dir,
        seed=42,
        only_engine="astronomy",
        on_progress=observed.append,
    )
    assert summary.status == "success"
    assert summary.engines_run >= 1
    assert any(ev.engine == "astronomy" and ev.state == StageState.SUCCEEDED for ev in observed)


def test_worker_non_ascii_output_does_not_crash_utf8_decode(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The child must write UTF-8 even when the server locale is not UTF-8.

    On Windows the child's pipes otherwise inherit the ANSI code page (GBK),
    and any non-ASCII progress or error text crashes the parent's utf-8
    decode, masking the real build error.  A missing branch with a Chinese
    name forces a non-ASCII error message through the event stream.
    """
    monkeypatch.delenv("PYTHONUTF8", raising=False)
    monkeypatch.delenv("PYTHONIOENCODING", raising=False)
    manager = WorldManager(tmp_path / "worlds")
    manager.create_world("ascii_world", template="minimal", seed=42)
    with pytest.raises(RuntimeError, match="不存在的分支"):
        run_build_in_subprocess(manager.world_dir("ascii_world"), seed=42, branch="不存在的分支")
