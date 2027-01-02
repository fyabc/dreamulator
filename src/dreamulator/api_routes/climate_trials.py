"""Local climate runs and independently saved map products."""

from __future__ import annotations

import logging
import os
import re
import shutil
import subprocess
import sys
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock
from time import monotonic
from typing import TYPE_CHECKING, Annotated, Literal
from uuid import uuid4

import yaml
from fastapi import APIRouter, BackgroundTasks, File, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel, ConfigDict, Field

from dreamulator.adoption_build import finish_adoption
from dreamulator.branch_manager import BranchManager
from dreamulator.build_jobs import (
    BuildBusyError,
    BuildJob,
    BuildSummary,
    build_jobs,
    local_compute_slot,
    parameter_lab_writes,
)
from dreamulator.climate_support import fast_climate_blocker
from dreamulator.climate_trial import (
    TrialForcing,
    TrialInputs,
    TrialMemoryShortfall,
    TrialOptions,
    TrialProgress,
    TrialRequest,
    TrialSource,
    TrialUnavailableError,
    resolve_trial_source,
    trial_mesh_bytes,
)
from dreamulator.map.export import read_cvt_mesh_cell_count
from dreamulator.map.models import MapMetadata
from dreamulator.saved_trial import BROWSER_RESULT_ID, SavedTrial
from dreamulator.utils.resources import available_memory_bytes
from dreamulator.world_manager import WorldManager

if TYPE_CHECKING:
    from collections.abc import Callable

    from dreamulator.engine.progress import PipelineEvent

router = APIRouter(prefix="/api/worlds", tags=["climate trials"])
logger = logging.getLogger(__name__)
_manager = WorldManager()
_scratch = TemporaryDirectory(prefix="dreamulator-climate-")
_limit = 20 * 1024**3
_retained_runs = 4
_lock = Lock()
_route = "/{world_name}/maps/{planet_id}/climate-trials"
_saved_route = "/{world_name}/climate-results"

Asset = Literal["mesh", "monthly", "yearly"]
_assets: dict[Asset, tuple[str, str]] = {
    "mesh": ("cvt_mesh.msgpack.gz", "application/gzip"),
    "monthly": ("climate_monthly.msgpack", "application/x-msgpack"),
    "yearly": ("climate_yearly.msgpack", "application/x-msgpack"),
}


class TrialJob(BaseModel):
    solver: Literal["orogen"] = "orogen"
    id: str
    state: Literal["queued", "running", "succeeded", "failed"]
    stage: str
    elapsed_seconds: float
    stage_seconds: float
    cells: int | None = None
    months_done: int | None = None
    months_total: int | None = None
    moisture_pass: int | None = None
    error: str | None = None


class TrialBranchRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(pattern=r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$")


class TrialBranch(BaseModel):
    name: str


@dataclass
class _Run:
    world: str
    planet: str
    output: Path
    started: float
    state: Literal["queued", "running", "succeeded", "failed"] = "queued"
    finished: float | None = None
    error: str | None = None
    adopting: bool = False

    def snapshot(self) -> TrialJob:
        try:
            progress = TrialProgress.model_validate_json(
                (self.output / "progress.json").read_bytes()
            )
        except FileNotFoundError:
            progress = TrialProgress(stage="reading", started_at=self.started)
        now = self.finished if self.finished is not None else monotonic()
        return TrialJob(
            id=self.output.name,
            state=self.state,
            stage="queued" if self.state == "queued" else progress.stage,
            elapsed_seconds=now - self.started,
            stage_seconds=max(0.0, now - progress.started_at),
            cells=progress.cells,
            months_done=progress.months_done,
            months_total=progress.months_total,
            moisture_pass=progress.moisture_pass,
            error=self.error,
        )


_runs: dict[str, _Run] = {}


def _check_adoption(world: Path, parent: str | None, *, fork: bool) -> None:
    from dreamulator.build_origin import ProtectedWriteError, check_write

    try:
        check_write(world, parent, "lab", fork=fork)
    except ProtectedWriteError as exc:
        raise HTTPException(409, str(exc)) from exc


def _source(world_name: str, planet_id: str, branch: str | None) -> tuple[Path, TrialSource]:
    if any(
        not re.fullmatch(r"[\w-][\w.-]*", value)
        for value in (world_name, planet_id, branch or "root")
    ):
        raise HTTPException(404, "Trial source not found")
    try:
        world = _manager.world_dir(world_name).resolve()
        return world, resolve_trial_source(world, planet_id, branch)
    except FileNotFoundError as error:
        raise HTTPException(404, "Trial source not found") from error
    except TrialUnavailableError as error:
        raise HTTPException(409, str(error)) from error
    except ValueError as error:
        raise HTTPException(422, str(error)) from error


def _execute(run: _Run, world: Path, request: TrialRequest, memory: int) -> None:
    with _lock:
        run.state = "running"
    error: str | None = "worker_failed"
    try:
        (run.output / "request.json").write_text(request.model_dump_json(), encoding="utf-8")
        with (run.output / "worker.log").open("wb") as log:
            result = subprocess.run(
                [
                    sys.executable,
                    "-m",
                    "dreamulator.climate_trial",
                    str(world),
                    run.planet,
                    str(run.output),
                    str(memory),
                ],
                env={
                    **os.environ,
                    "OPENBLAS_NUM_THREADS": "1",
                    "OMP_NUM_THREADS": "1",
                    "MKL_NUM_THREADS": "1",
                },
                stdout=log,
                stderr=subprocess.STDOUT,
                timeout=1800,
                check=False,
            )
        if result.returncode == 0:
            error = None
        else:
            reason = run.output / "error.txt"
            error = reason.read_text(encoding="utf-8") if reason.is_file() else "worker_failed"
            logger.warning(
                "Climate trial %s exited %d; see %s", run.output.name, result.returncode, log.name
            )
    except subprocess.TimeoutExpired:
        error = "timed_out"
    except OSError:
        error = "worker_failed"
        logger.exception("Could not execute EBM trial %s", run.output.name)
    finally:
        with _lock:
            run.error = error
            run.state = "failed" if error else "succeeded"
            run.finished = monotonic()


def _find(world_name: str, planet_id: str, job_id: str) -> _Run:
    run = _runs.get(job_id)
    if run is None or (run.world, run.planet) != (world_name, planet_id):
        raise HTTPException(404, "Climate trial not found")
    return run


def _saved_store(world_name: str) -> Path:
    if not re.fullmatch(r"[\w-][\w.-]*", world_name):
        raise HTTPException(404, "World not found")
    try:
        world = _manager.world_dir(world_name)
    except FileNotFoundError as error:
        raise HTTPException(404, "World not found") from error
    store = world / "experiments" / "climate"
    if store.is_symlink() or store.parent.is_symlink():
        raise HTTPException(409, "Invalid saved climate directory")
    return store


# Native jobs use compact UUIDs. Browser trials keep the hyphenated identifier
# referenced by their regional layers and other saved experiments.
_SAVED_ID = re.compile(r"[0-9a-f]{32}|" + BROWSER_RESULT_ID)


def _saved_entry(store: Path, result_id: str) -> Path:
    if not _SAVED_ID.fullmatch(result_id):
        raise HTTPException(404, "Saved climate result not found")
    entry = store / result_id
    metadata = entry / "result.json"
    if entry.is_symlink() or metadata.is_symlink() or not metadata.is_file():
        raise HTTPException(404, "Saved climate result not found")
    return entry


def _read_saved(entry: Path) -> SavedTrial:
    metadata = entry / "result.json"
    if metadata.is_symlink():
        raise ValueError("Saved climate result metadata cannot be a link")
    result = SavedTrial.model_validate_json(metadata.read_bytes())
    if result.id != entry.name:
        raise ValueError("Saved climate result ID does not match its directory")
    return result


def _trial_memory(source: TrialSource) -> tuple[int, TrialMemoryShortfall | None]:
    """Return the worker budget and an optional warning for the current host."""
    available = available_memory_bytes()
    budget = min(_limit, available // 2) if available is not None else _limit
    cells = read_cvt_mesh_cell_count(source.mesh_path)
    required = max(512 * 1024**2, trial_mesh_bytes(cells or 0))
    if budget >= required:
        return budget, None
    if cells is None or available is None or required > _limit:
        return 0, None
    return 0, TrialMemoryShortfall(
        cells=cells, available_bytes=available, required_available_bytes=2 * required
    )


@router.get(f"{_route}/inputs")
def get_trial_inputs(world_name: str, planet_id: str, branch: str | None = None) -> TrialOptions:
    _, source = _source(world_name, planet_id, branch)
    physical = source.physical_input()
    return TrialOptions(
        **TrialForcing.from_config(source.config, physical.co2_mole_fraction).model_dump(),
        orbital_period_days=physical.orbital_period_s / 86400,
        climate_input=physical,
        world_parameters=source.world_parameters(),
        memory_shortfall=_trial_memory(source)[1],
    )


@router.post("/{world_name}/maps/{planet_id}/eps-climate", response_model=BuildJob, status_code=202)
def adopt_eps_result(
    world_name: str,
    planet_id: str,
    background_tasks: BackgroundTasks,
    file: Annotated[UploadFile, File()],
    branch: str | None = None,
    new_branch: Annotated[str | None, Query(pattern=r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$")] = None,
    save_trial_parameters: bool = False,
) -> BuildJob:
    """Use a complete EPS year in the current scope or a new climate branch."""
    from dreamulator.gcm.eps_archive import EPS_ARCHIVE_MAX_BYTES, adopt_eps_climate
    from dreamulator.gcm.eps_raster import EpsTerrainError

    world, _ = _source(world_name, planet_id, branch)
    _check_adoption(world, branch, fork=new_branch is not None)
    if new_branch is not None:
        target = BranchManager(world).branches_dir / new_branch
        if target.exists() or target.is_symlink():
            raise HTTPException(409, "branch_exists")
    temporary = TemporaryDirectory(prefix="eps-adoption-")
    archive = Path(temporary.name) / "climate.json"
    try:
        with archive.open("wb") as output:
            remaining = EPS_ARCHIVE_MAX_BYTES
            while chunk := file.file.read(1024 * 1024):
                remaining -= len(chunk)
                if remaining < 0:
                    raise HTTPException(413, "eps_archive_size")
                output.write(chunk)
        job = build_jobs.reserve(
            world,
            branch=new_branch if new_branch is not None else branch,
            engine=None,
            force=True,
            start_layer="climate",
        )
    except BuildBusyError as error:
        temporary.cleanup()
        raise HTTPException(409, "trial_busy") from error
    except BaseException:
        temporary.cleanup()
        raise

    def run(on_progress: Callable[[PipelineEvent], None]) -> BuildSummary:
        try:
            with parameter_lab_writes:
                adopt_eps_climate(
                    world,
                    planet_id,
                    branch,
                    new_branch,
                    [archive],
                    keep_source_parameters=True,
                    save_trial_parameters=save_trial_parameters,
                    on_progress=on_progress,
                )
            return finish_adoption(world, job.branch, on_progress)
        except FileNotFoundError:
            return BuildSummary(status="failed", failed=1, errors=["trial_source_changed"])
        except FileExistsError:
            return BuildSummary(status="failed", failed=1, errors=["branch_exists"])
        except EpsTerrainError as error:
            return BuildSummary(status="failed", failed=1, errors=[error.reason])
        except (ValueError, TrialUnavailableError, yaml.YAMLError) as error:
            return BuildSummary(status="failed", failed=1, errors=[str(error)])
        except OSError:
            logger.exception("Could not publish EPS climate")
            return BuildSummary(status="failed", failed=1, errors=["eps_publish_failed"])
        finally:
            temporary.cleanup()

    background_tasks.add_task(build_jobs.execute, job.id, run)
    return job


@router.post(_route, status_code=202)
def start_trial(
    world_name: str, planet_id: str, request: TrialRequest, background_tasks: BackgroundTasks
) -> TrialJob:
    world, source = _source(world_name, planet_id, request.branch)
    source = source.with_forcing(request.forcing)
    physical = source.physical_input()
    blocker = fast_climate_blocker(
        physical.rotation_period_s / 86400,
        physical.orbital_period_s / 86400,
        physical.co2_mole_fraction,
        physical,
    )
    if blocker:
        raise HTTPException(409, blocker)
    memory, _ = _trial_memory(source)
    if not memory:
        raise HTTPException(409, "memory_budget")
    with _lock:
        if any(run.finished is None for run in _runs.values()):
            raise HTTPException(409, "trial_busy")
        if len(_runs) >= _retained_runs:
            old = _runs.pop(next(key for key, saved in _runs.items() if not saved.adopting))
            shutil.rmtree(old.output, ignore_errors=True)
        output = Path(_scratch.name) / uuid4().hex
        output.mkdir()
        run = _Run(world_name, planet_id, output, monotonic())
        _runs[output.name] = run
        background_tasks.add_task(_execute, run, world, request, memory)
        return run.snapshot()


@router.get(f"{_route}/{{job_id}}")
def get_trial(world_name: str, planet_id: str, job_id: str) -> TrialJob:
    with _lock:
        return _find(world_name, planet_id, job_id).snapshot()


@router.get(f"{_route}/{{job_id}}/products/{{asset}}")
def get_trial_product(world_name: str, planet_id: str, job_id: str, asset: Asset) -> FileResponse:
    with _lock:
        run = _find(world_name, planet_id, job_id)
        filename, content_type = _assets[asset]
        path = run.output / filename
        if run.state != "succeeded" or not path.is_file():
            raise HTTPException(404, "Climate trial product not found")
        return FileResponse(
            path, media_type=content_type, headers={"Cache-Control": "private, no-store"}
        )


@router.post(f"{_route}/{{job_id}}/save")
def save_trial(world_name: str, planet_id: str, job_id: str) -> SavedTrial:
    store = _saved_store(world_name)
    with _lock:
        if re.fullmatch(r"[0-9a-f]{32}", job_id) and (store / job_id / "result.json").is_file():
            result = get_saved_trial(world_name, job_id)
            if result.planet != planet_id:
                raise HTTPException(404, "Climate trial not found")
            return result
        run = _find(world_name, planet_id, job_id)
        status = run.snapshot()
        if status.state != "succeeded" or status.cells is None:
            raise HTTPException(409, "trial_not_finished")
        if not (run.output / "surface.json").is_file():
            raise HTTPException(409, "trial_surface_missing")
        try:
            request = TrialRequest.model_validate_json((run.output / "request.json").read_bytes())
            inputs = TrialInputs.model_validate_json((run.output / "inputs.json").read_bytes())
            result = SavedTrial(
                id=job_id,
                solver=inputs.solver,
                planet=planet_id,
                branch=request.branch,
                saved_at=datetime.now(UTC),
                cells=status.cells,
                elapsed_seconds=status.elapsed_seconds,
                inputs=inputs,
                surface=MapMetadata.model_validate_json((run.output / "surface.json").read_bytes()),
            )
            store.mkdir(exist_ok=True, parents=True)
            with TemporaryDirectory(prefix=".saving-", dir=store) as temp:
                stage = Path(temp) / "result"
                stage.mkdir()
                names = [filename for filename, _ in _assets.values()]
                names.extend(("elevation.png", "config.json"))
                for name in names:
                    if name != _assets["yearly"][0] or (run.output / name).is_file():
                        shutil.copyfile(run.output / name, stage / name)
                (stage / "result.json").write_text(result.model_dump_json(), encoding="utf-8")
                stage.rename(store / job_id)
            return result
        except (OSError, ValueError) as error:
            logger.exception("Could not save climate trial %s", job_id)
            raise HTTPException(500, "trial_save_failed") from error


@router.post(f"{_route}/{{job_id}}/branch", status_code=201)
def save_trial_branch(
    world_name: str, planet_id: str, job_id: str, branch: TrialBranchRequest
) -> TrialBranch:
    """Keep the standalone climate-branch API compatible with existing callers."""
    from dreamulator.fast_climate_adoption import FastClimateAdoptionError, adopt_fast_climate

    if not local_compute_slot.acquire(blocking=False):
        raise HTTPException(409, "trial_busy")
    try:
        with parameter_lab_writes, _lock:
            run = _find(world_name, planet_id, job_id)
            if run.state != "succeeded":
                raise HTTPException(409, "trial_not_finished")
            world = _manager.world_dir(world_name)
            parent = TrialRequest.model_validate_json(
                (run.output / "request.json").read_bytes()
            ).branch
            _check_adoption(world, parent, fork=True)
            adopt_fast_climate(
                world,
                planet_id,
                run.output,
                branch.name,
                save_parameters=True,
                copy_surface=True,
            )
        result = finish_adoption(world, branch.name)
        if result.status != "success":
            raise HTTPException(500, "climate_downstream_failed")
        return TrialBranch(name=branch.name)
    except FastClimateAdoptionError as error:
        raise HTTPException(409, str(error)) from error
    except (OSError, ValueError, yaml.YAMLError) as error:
        logger.exception("Could not branch climate trial %s", job_id)
        raise HTTPException(500, "trial_branch_failed") from error
    finally:
        local_compute_slot.release()


@router.post(f"{_route}/{{job_id}}/adopt", response_model=BuildJob, status_code=202)
def adopt_fast_trial(
    world_name: str,
    planet_id: str,
    job_id: str,
    background_tasks: BackgroundTasks,
    new_branch: Annotated[str | None, Query(pattern=r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$")] = None,
    save_trial_parameters: bool = False,
) -> BuildJob:
    """Install an existing fast climate result through the formal build writer."""
    from dreamulator.engine.progress import PipelineEvent, StageState
    from dreamulator.fast_climate_adoption import FastClimateAdoptionError, adopt_fast_climate
    from dreamulator.models.layers import Layer

    with _lock:
        trial = _find(world_name, planet_id, job_id)
        if trial.state != "succeeded":
            raise HTTPException(409, "trial_not_finished")
        world = _manager.world_dir(world_name)
        parent = TrialRequest.model_validate_json(
            (trial.output / "request.json").read_bytes()
        ).branch
        _check_adoption(world, parent, fork=new_branch is not None)
        target = BranchManager(world).branches_dir / new_branch if new_branch is not None else None
        if target is not None and (target.exists() or target.is_symlink()):
            raise HTTPException(409, "trial_branch_exists")
        try:
            job = build_jobs.reserve(
                world,
                branch=new_branch if new_branch is not None else parent,
                engine=None,
                force=True,
                start_layer="climate",
            )
        except BuildBusyError as error:
            raise HTTPException(409, "trial_busy") from error
        trial.adopting = True

    def run(on_progress: Callable[[PipelineEvent], None]) -> BuildSummary:
        on_progress(PipelineEvent("climate", Layer.CLIMATE, StageState.RUNNING))
        try:
            with parameter_lab_writes:
                adopt_fast_climate(
                    world,
                    planet_id,
                    trial.output,
                    new_branch,
                    save_parameters=save_trial_parameters,
                )
            on_progress(PipelineEvent("climate", Layer.CLIMATE, StageState.SUCCEEDED))
            return finish_adoption(world, job.branch, on_progress)
        except (FastClimateAdoptionError, TrialUnavailableError) as error:
            reason = str(error)
        except FileNotFoundError:
            reason = "trial_source_changed"
        except (OSError, ValueError, yaml.YAMLError):
            logger.exception("Could not adopt climate trial %s", job_id)
            reason = "trial_publish_failed"
        finally:
            with _lock:
                trial.adopting = False
        on_progress(PipelineEvent("climate", Layer.CLIMATE, StageState.FAILED, errors=(reason,)))
        return BuildSummary(status="failed", failed=1, errors=[reason])

    background_tasks.add_task(build_jobs.execute, job.id, run)
    return job


@router.get(_saved_route)
def list_saved_trials(world_name: str) -> list[SavedTrial]:
    store = _saved_store(world_name)
    if not store.is_dir():
        return []
    results = []
    for entry in store.iterdir():
        if _SAVED_ID.fullmatch(entry.name) and not entry.is_symlink():
            try:
                results.append(_read_saved(entry))
            except (OSError, ValueError):
                logger.warning("Could not read saved climate result %s", entry.name)
    return sorted(results, key=lambda result: result.saved_at, reverse=True)


@router.get(f"{_saved_route}/{{result_id}}")
def get_saved_trial(world_name: str, result_id: str) -> SavedTrial:
    entry = _saved_entry(_saved_store(world_name), result_id)
    try:
        return _read_saved(entry)
    except (OSError, ValueError) as error:
        raise HTTPException(409, "Invalid saved climate result") from error


@router.get(f"{_saved_route}/{{result_id}}/products/{{asset}}")
def get_saved_product(
    world_name: str, result_id: str, asset: Asset | Literal["elevation"]
) -> FileResponse:
    entry = _saved_entry(_saved_store(world_name), result_id)
    filename, content_type = (
        ("elevation.png", "image/png") if asset == "elevation" else _assets[asset]
    )
    path = entry / (asset if "-" in result_id else filename)
    if path.is_symlink() or not path.is_file():
        raise HTTPException(404, "Saved climate product not found")
    return FileResponse(
        path, media_type=content_type, headers={"Cache-Control": "private, no-store"}
    )


@router.delete(f"{_saved_route}/{{result_id}}", status_code=204)
def delete_saved_trial(world_name: str, result_id: str) -> None:
    with _lock:
        entry = _saved_entry(_saved_store(world_name), result_id)
        if "-" in result_id and (entry.parents[2] / "dreamulator-project.json").exists():
            raise HTTPException(409, "Remove indexed results in the browser project")
        shutil.rmtree(entry)
