"""Isolated subprocess worker for API world builds.

Runs ``run_pipeline`` in a dedicated Python subprocess so heavy CPU/Numba/SciPy
computations never hold the FastAPI server's GIL or block concurrent HTTP
requests. Progress events and the final ``BuildSummary`` are streamed back over
the subprocess's stdout as JSON lines while normal print output goes to stderr.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path
from typing import TYPE_CHECKING, Any

from dreamulator.build_jobs import BuildSummary
from dreamulator.climate_support import ClimateBuildChoice
from dreamulator.engine.progress import EngineStep, PipelineEvent, StageState
from dreamulator.models.layers import Layer

if TYPE_CHECKING:
    from collections.abc import Callable

_EVENT_PREFIX = "__DREAMULATOR_BUILD_JSON__:"


def serialize_pipeline_event(event: PipelineEvent) -> dict[str, Any]:
    """Convert a ``PipelineEvent`` into a JSON-serializable dict."""
    step_data: dict[str, Any] | None = None
    if event.step is not None:
        step_data = {
            "name": event.step.name,
            "completed": event.step.completed,
            "total": event.step.total,
            "pass_number": event.step.pass_number,
            "plan": list(event.step.plan) if event.step.plan is not None else None,
        }
    return {
        "engine": event.engine,
        "layer": event.layer.value,
        "state": event.state.value,
        "bootstrap": event.bootstrap,
        "errors": list(event.errors),
        "warning": event.warning,
        "step": step_data,
        "planned_steps": list(event.planned_steps) if event.planned_steps is not None else None,
    }


def deserialize_pipeline_event(data: dict[str, Any]) -> PipelineEvent:
    """Reconstruct a ``PipelineEvent`` from a JSON dict."""
    step_raw = data.get("step")
    step: EngineStep | None = None
    if isinstance(step_raw, dict):
        plan_raw = step_raw.get("plan")
        step = EngineStep(
            name=str(step_raw["name"]),
            completed=step_raw.get("completed"),
            total=step_raw.get("total"),
            pass_number=step_raw.get("pass_number"),
            plan=tuple(plan_raw) if plan_raw is not None else None,
        )
    planned_raw = data.get("planned_steps")
    return PipelineEvent(
        engine=str(data["engine"]),
        layer=Layer(str(data["layer"])),
        state=StageState(str(data["state"])),
        bootstrap=bool(data.get("bootstrap", False)),
        errors=tuple(str(e) for e in data.get("errors", ())),
        warning=data.get("warning"),
        step=step,
        planned_steps=tuple(planned_raw) if planned_raw is not None else None,
    )


def run_build_in_subprocess(
    world_dir: Path,
    seed: int,
    *,
    force: bool = False,
    only_engine: str | None = None,
    branch: str | None = None,
    start_layer: Layer | None = None,
    on_progress: Callable[[PipelineEvent], None] | None = None,
) -> BuildSummary:
    """Execute ``run_pipeline`` in an isolated subprocess and stream progress events."""
    payload = {
        "world_dir": str(world_dir.resolve()),
        "seed": int(seed),
        "force": bool(force),
        "only_engine": only_engine,
        "branch": branch,
        "start_layer": start_layer.value if start_layer is not None else None,
    }
    # Force UTF-8 mode in the child: without it Windows pipes inherit the
    # locale code page (e.g. GBK), so non-ASCII progress/log text crashes the
    # utf-8 decode below and masks the real build error.
    proc = subprocess.Popen(
        [sys.executable, "-X", "utf8", "-m", "dreamulator.build_worker"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        bufsize=1,
    )
    assert proc.stdin is not None
    assert proc.stdout is not None
    assert proc.stderr is not None

    proc.stdin.write(json.dumps(payload) + "\n")
    proc.stdin.close()

    summary: BuildSummary | None = None
    worker_error: str | None = None

    for raw_line in proc.stdout:
        line = raw_line.strip()
        if not line.startswith(_EVENT_PREFIX):
            continue
        msg = json.loads(line[len(_EVENT_PREFIX) :])
        msg_type = msg.get("type")
        if msg_type == "event" and on_progress is not None:
            on_progress(deserialize_pipeline_event(msg["payload"]))
        elif msg_type == "result":
            summary = BuildSummary.model_validate(msg["payload"])
        elif msg_type == "error":
            worker_error = str(msg.get("message", "Build worker failed"))

    stderr_text = proc.stderr.read().strip()
    returncode = proc.wait()

    if worker_error is not None:
        raise RuntimeError(worker_error)
    if returncode != 0:
        detail = stderr_text.splitlines()[-1] if stderr_text else f"exit code {returncode}"
        raise RuntimeError(f"Build worker exited with code {returncode}: {detail}")
    if summary is None:
        raise RuntimeError("Build worker exited without returning a summary")
    return summary


def main() -> int:
    """Subprocess entry point: read JSON config from stdin, stream events to stdout."""
    event_out = sys.stdout
    # Redirect stray print() calls from engines/libraries so stdout stays clean.
    sys.stdout = sys.stderr

    def _emit(msg: dict[str, Any]) -> None:
        event_out.write(_EVENT_PREFIX + json.dumps(msg, ensure_ascii=False) + "\n")
        event_out.flush()

    try:
        raw_req = sys.stdin.readline()
        if not raw_req.strip():
            raise RuntimeError("Empty request received by build worker")
        req = json.loads(raw_req)

        from dreamulator import engine as engine_module
        from dreamulator.engine.pipeline import run_pipeline

        engines = engine_module.get_all_engines()
        if not engines:
            _emit({"type": "result", "payload": BuildSummary(status="no_engines").model_dump()})
            return 0

        start_layer_raw = req.get("start_layer")
        start_layer = Layer(str(start_layer_raw)) if start_layer_raw is not None else None

        results = run_pipeline(
            engines,
            Path(str(req["world_dir"])),
            int(req["seed"]),
            force=bool(req.get("force", False)),
            only_engine=req.get("only_engine"),
            branch=req.get("branch"),
            start_layer=start_layer,
            on_progress=lambda ev: _emit(
                {"type": "event", "payload": serialize_pipeline_event(ev)}
            ),
        )
        failed = [r for r in results if not r.success]
        climate_build = next(
            (
                ClimateBuildChoice.model_validate(
                    {
                        "solver": r.metadata["climate_solver"],
                        "reason": r.metadata.get("climate_solver_reason"),
                        "blocked": "climate_solver_reason" in r.metadata,
                    }
                )
                for r in results
                if r.engine_name == "climate" and "climate_solver" in r.metadata
            ),
            None,
        )
        summary = BuildSummary(
            status="failed" if failed else "success",
            engines_run=len(results),
            success=len(results) - len(failed),
            failed=len(failed),
            errors=[w for r in failed for w in r.warnings],
            climate_build=climate_build,
        )
        _emit({"type": "result", "payload": summary.model_dump(mode="json")})
        return 0
    except Exception as exc:
        _emit({"type": "error", "message": str(exc)})
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
