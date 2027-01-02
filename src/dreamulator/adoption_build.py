"""Continue a published climate adoption without recomputing the accepted climate."""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING

from dreamulator.build_jobs import BuildSummary
from dreamulator.build_worker import run_build_in_subprocess
from dreamulator.build_workspace import build_workspace
from dreamulator.io.loader import load_world
from dreamulator.models.layers import Layer

if TYPE_CHECKING:
    from collections.abc import Callable
    from pathlib import Path

    from dreamulator.engine.progress import PipelineEvent


def finish_adoption(
    world: Path, branch: str | None, on_progress: Callable[[PipelineEvent], None] | None = None
) -> BuildSummary:
    """Keep climate committed even if staging, solving or publishing later layers fails."""
    try:
        with build_workspace(world, branch) as workspace:
            result = run_build_in_subprocess(
                workspace.path,
                load_world(workspace.path).seed.seed,
                branch=branch,
                start_layer=Layer.ECOLOGY,
                force=True,
                on_progress=on_progress,
            )
            if result.status == "success":
                workspace.publish()
    except Exception as exc:
        logging.getLogger(__name__).exception("Downstream build failed after climate adoption")
        result = BuildSummary(status="failed", failed=1, errors=[str(exc)])

    result.engines_run += 1
    result.success += 1
    if result.status != "success":
        result.status = "failed"
        result.errors.insert(0, "climate_downstream_failed")
    return result
