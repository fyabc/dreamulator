"""Engine pipeline — DAG-based dependency resolution and execution."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from rich.console import Console

from dreamulator import __version__
from dreamulator.build_origin import (
    ORIGIN,
    check_build_compatibility,
    recorded_seed,
    refresh_catalog_atmosphere,
    write_origin,
)
from dreamulator.map.export import reuse_build_meshes
from dreamulator.models.layers import LAYER_ORDER, Layer, get_layer_index
from dreamulator.resolver import LayerResolver
from dreamulator.utils.logging import setup_logging

from .base import BaseEngine, EngineResult
from .progress import EngineStep, PipelineEvent, StageState

if TYPE_CHECKING:
    from collections.abc import Callable
    from pathlib import Path

logger = setup_logging()

_console = Console()


def _attach_step_observer(
    engine: BaseEngine, observe: Callable[[PipelineEvent], None], *, bootstrap: bool = False
) -> None:
    def report(step: EngineStep) -> None:
        observe(PipelineEvent(engine.name, engine.layer, StageState.RUNNING, bootstrap, step=step))

    engine.on_step = report


def topological_sort(engines: list[type[BaseEngine]]) -> list[type[BaseEngine]]:
    """Sort engines by dependency order (topological sort).

    Args:
        engines: List of engine classes to sort.

    Returns:
        Engines sorted so that dependencies come before dependents.

    Raises:
        ValueError: If there is a circular dependency.
    """
    by_name = {e.name: e for e in engines}
    visited: set[str] = set()
    visiting: set[str] = set()
    result: list[type[BaseEngine]] = []

    def visit(name: str) -> None:
        if name in visited:
            return
        if name in visiting:
            raise ValueError(f"Circular dependency detected involving engine: {name}")
        visiting.add(name)
        engine_cls = by_name.get(name)
        if engine_cls is None:
            raise ValueError(f"Unknown engine dependency: {name}")
        for dep in engine_cls.requires:
            visit(dep)
        visiting.discard(name)
        visited.add(name)
        result.append(engine_cls)

    for engine_cls in engines:
        visit(engine_cls.name)

    return result


def resolve_build_start(
    engines: list[type[BaseEngine]], resolver: LayerResolver, seed: int, requested: Layer
) -> Layer:
    """Include missing or outdated prerequisites without writing above the fork."""
    fork = resolver.get_fork_layer()
    if fork is not None and get_layer_index(requested) < get_layer_index(fork):
        raise ValueError("Build start is before the branch fork")
    for cls in topological_sort(engines):
        if get_layer_index(cls.layer) >= get_layer_index(requested):
            break
        inherited = fork is not None and get_layer_index(cls.layer) < get_layer_index(fork)
        owner = resolver.layer_owner(cls.layer) if inherited else resolver
        scope = owner.iter_scope_dirs()[0]
        output = scope / "layers" / cls.layer.value / "derived"
        active_seed = seed
        if inherited:
            # The owner may be using a temporary seed. Never overwrite it from
            # a downstream branch. Missing catalogs use the normal bootstrap.
            if not (output / ORIGIN).is_file():
                continue
            active_seed = recorded_seed(output, cls.layer)
        engine = cls(
            resolver.world_dir,
            active_seed,
            resolver=owner,
            layer_output_dir=output,
            maps_output_dir=scope / "maps",
        )
        if _outputs_exist(engine) and not _is_dirty(engine):
            continue
        if inherited:
            raise ValueError(f"Rebuild {cls.layer.value} in {owner.branch_name or 'root'} first")
        return cls.layer
    return requested


@reuse_build_meshes()
def run_pipeline(
    engines: list[type[BaseEngine]],
    world_dir: Path,
    seed: int,
    *,
    force: bool = False,
    only_engine: str | None = None,
    branch: str | None = None,
    start_layer: Layer | str | None = None,
    on_progress: Callable[[PipelineEvent], None] | None = None,
    engine_parameters: dict[str, dict[str, object]] | None = None,
    producer_version: str = __version__,
    staged_climate_copy: bool = False,
    inherited_seeds: dict[str, int] | None = None,
) -> list[EngineResult]:
    """Run the engine pipeline in dependency order.

    Args:
        engines: List of engine classes to run.
        world_dir: Path to the world directory.
        seed: RNG seed for reproducibility.
        force: Re-run even if outputs already exist.
        only_engine: If set, run only this engine and its dependencies.
        branch: Branch name to build (None for root world).
        start_layer: Start building from this layer (skip earlier layers).
        inherited_seeds: Upstream seeds when a browser materializes a branch in isolation.
        on_progress: Observe engine boundaries and reported steps without estimating progress.

    Returns:
        List of EngineResults from each engine run.
    """
    all_sorted = topological_sort(engines)
    sorted_engines = all_sorted

    # Determine the effective start layer
    if start_layer is not None:
        if isinstance(start_layer, str):
            start_layer = Layer(start_layer)
        effective_start: Layer | None = start_layer
    elif branch is not None:
        # For branches, start from the fork layer
        resolver = LayerResolver(world_dir, branch)
        fork_layer = resolver.get_fork_layer()
        effective_start = fork_layer  # None means start from beginning
    else:
        effective_start = None

    # Filter engines to only include those at or after the start layer
    if effective_start is not None:
        start_idx = get_layer_index(effective_start)
        valid_layers = set(LAYER_ORDER[start_idx:])
        sorted_engines = [e for e in sorted_engines if e.layer in valid_layers]

    if only_engine:
        if only_engine not in {e.name for e in sorted_engines}:
            raise ValueError(f"Engine '{only_engine}' is unavailable in this build context")
        # Find the target engine and all its transitive dependencies
        needed = _collect_dependencies(only_engine, sorted_engines)
        sorted_engines = [e for e in sorted_engines if e.name in needed]

    if on_progress:
        for engine_cls in sorted_engines:
            on_progress(
                PipelineEvent(
                    engine_cls.name,
                    engine_cls.layer,
                    StageState.PENDING,
                    planned_steps=engine_cls.progress_steps,
                )
            )

    # Create resolver for layer-aware path resolution
    resolver = LayerResolver(world_dir, branch)
    # Run before bootstrap or any write, including when --force was requested.
    if staged_climate_copy:
        from dreamulator.climate_copy import validate_stage

        if (
            branch is not None
            or only_engine not in (None, "climate")
            or effective_start not in (Layer.CLIMATE, Layer.ECOLOGY)
            or not force
        ):
            raise ValueError("Expected a fresh downstream build")
        validate_stage(world_dir, seed, [engine.name for engine in sorted_engines])
    else:
        check_build_compatibility(resolver)
    layer_input_dirs, layer_derived_dirs = resolver.engine_directories()

    # Auto-prepare derived inputs whose producing engines were filtered out
    # (build bootstrap M1-P0): a climate fork excludes astronomy, but the
    # climate engine still requires astronomy-derived inputs from the source
    # (parent) context.  Fresh checkouts have no gitignored derived files, so
    # build them in the parent context instead of failing opaquely.
    excluded_engines = [e for e in all_sorted if e.name not in {x.name for x in sorted_engines}]
    if excluded_engines and not staged_climate_copy:
        _bootstrap_missing_upstream(
            sorted_engines,
            excluded_engines,
            world_dir,
            seed,
            resolver=resolver,
            layer_derived_dirs=layer_derived_dirs,
            on_progress=on_progress,
            engine_parameters=engine_parameters,
            producer_version=producer_version,
        )

    results: list[EngineResult] = []
    profile_records: list[dict[str, Any]] = []
    import time as _time

    t_build_start = _time.time()
    upstream_ran = False  # when an upstream engine executes, downstream must re-run
    for engine_cls in sorted_engines:
        if on_progress:
            on_progress(PipelineEvent(engine_cls.name, engine_cls.layer, StageState.VALIDATING))
        # Determine output directory for this engine's layer
        if branch is not None:
            branch_dir = world_dir / "branches" / branch
            layer_output_dir = branch_dir / "layers" / engine_cls.layer.value / "derived"
            maps_output_dir = branch_dir / "maps"
        else:
            layer_output_dir = world_dir / "layers" / engine_cls.layer.value / "derived"
            maps_output_dir = world_dir / "maps"

        # Ensure output directory exists
        layer_output_dir.mkdir(parents=True, exist_ok=True)

        engine = engine_cls(
            world_dir,
            (inherited_seeds or {}).get(engine_cls.layer.value, seed),
            resolver=resolver,
            layer_input_dirs=layer_input_dirs,
            layer_derived_dirs=layer_derived_dirs,
            layer_output_dir=layer_output_dir,
            maps_output_dir=maps_output_dir,
        )
        # Skip if outputs exist and engine was neither forced nor stale.
        # --force bypasses everything; stale means an upstream engine
        # actually executed, so this engine's outputs are likely outdated.
        # When --only is specified, only force the target engine;
        # dependencies still use cache (avoid re-running geological
        # when user only wants to re-run climate).
        should_force = force and (only_engine is None or engine.name == only_engine)
        if (
            not should_force
            and not upstream_ran
            and _outputs_exist(engine)
            and not _is_dirty(engine)
        ):
            _console.print(f"  [dim]{engine.layer.value}: up-to-date, skipped[/dim]")
            logger.info("Skipping %s (outputs up-to-date)", engine.name)
            if on_progress:
                on_progress(PipelineEvent(engine.name, engine.layer, StageState.SKIPPED))
            continue

        errors = engine.validate_inputs()
        if errors:
            logger.error("Engine %s input validation failed:", engine.name)
            for err in errors:
                logger.error("  %s", err)
            results.append(
                EngineResult(
                    engine_name=engine.name,
                    success=False,
                    warnings=errors,
                )
            )
            if on_progress:
                on_progress(
                    PipelineEvent(
                        engine.name, engine.layer, StageState.FAILED, errors=tuple(errors)
                    )
                )
            break

        logger.info(
            "Running engine: %s (layer: %s)",
            engine.name,
            engine.layer.value,
        )

        # Rich progress output
        _console.print(
            f"\n[bold cyan]>> {engine.layer.value}[/bold cyan]  [dim]({engine.name})[/dim]"
        )
        _t0 = _time.time()
        if on_progress:
            on_progress(PipelineEvent(engine.name, engine.layer, StageState.RUNNING))
            _attach_step_observer(engine, on_progress)
        try:
            result = engine.run((engine_parameters or {}).get(engine.name), force=should_force)
            if result.success:
                if engine.name == "climate" and branch is None and not staged_climate_copy:
                    refresh_catalog_atmosphere(engine)
                write_origin(engine, result, producer_version)
        except Exception as error:
            if on_progress:
                on_progress(
                    PipelineEvent(
                        engine.name, engine.layer, StageState.FAILED, errors=(str(error),)
                    )
                )
            raise
        _elapsed = _time.time() - _t0
        upstream_ran = True
        results.append(result)
        metadata = getattr(result, "metadata", None) or {}
        if on_progress:
            on_progress(
                PipelineEvent(
                    engine.name,
                    engine.layer,
                    StageState.SUCCEEDED if result.success else StageState.FAILED,
                    errors=tuple(result.warnings) if not result.success else (),
                    warning=metadata.get("climate_warning"),
                )
            )

        record: dict[str, Any] = {
            "engine": engine.name,
            "layer": engine.layer.value,
            "wall_seconds": round(_elapsed, 3),
            "success": bool(result.success),
        }
        stages = metadata.get("stage_timings") or metadata.get("phase_timings")
        if isinstance(stages, dict):
            record["stages"] = {k: round(float(v), 3) for k, v in stages.items()}

        if not result.success:
            _console.print(f"  [red]FAILED[/red] ({_elapsed:.1f}s)")
            logger.error("Engine %s failed", engine.name)
            profile_records.append(record)
            break

        _console.print(f"  [green]done[/green] [dim]({_elapsed:.1f}s)[/dim]")
        logger.info("Engine %s completed successfully", engine.name)
        profile_records.append(record)

        # Register this engine's output as a derived source for subsequent engines
        layer_derived_dirs[engine_cls.layer.value] = layer_output_dir

    # ---- Build profile (M0 instrumentation) ----
    total = _time.time() - t_build_start
    profile = {
        "world": world_dir.name,
        "branch": branch,
        "seed": seed,
        "total_wall_seconds": round(total, 3),
        "engines": profile_records,
    }
    try:
        import json

        profile_path = resolver.iter_scope_dirs()[0] / "build_profile.json"
        with profile_path.open("w", encoding="utf-8") as f:
            json.dump(profile, f, indent=2, ensure_ascii=False)
        logger.info("Build profile written: %s", profile_path)
    except OSError as e:
        logger.warning("Failed to write build profile: %s", e)

    _console.print(
        f"\n[bold]Build profile[/bold] (total {total:.1f}s, saved to build_profile.json)"
    )
    for rec in profile_records:
        share = rec["wall_seconds"] / max(total, 1e-9)
        status = "[green]ok[/green]" if rec["success"] else "[red]FAILED[/red]"
        _console.print(f"  {rec['engine']:<12} {rec['wall_seconds']:6.1f}s  {share:4.0%}  {status}")
        for name, secs in sorted((rec.get("stages") or {}).items(), key=lambda kv: -kv[1]):
            if secs >= 0.05 * total:
                _console.print(f"    [dim]{name:<22} {secs:6.1f}s[/dim]")

    return results


# Engines allowed to run automatically to prepare missing derived inputs.
# Astronomy is seconds-cheap, pure layer-derived YAML, and required by every
# downstream engine.  Map-producing engines (geological) must NEVER auto-run:
# imported terrain needs an explicit documented import (network + data deps),
# and generated terrain is minutes of compute that belongs to an explicit
# geological build — both fail with recovery instructions instead.
_BOOTSTRAP_ENGINES = {"astronomy"}


def _bootstrap_missing_upstream(
    included: list[type[BaseEngine]],
    excluded: list[type[BaseEngine]],
    world_dir: Path,
    seed: int,
    *,
    layer_derived_dirs: dict[str, Path],
    resolver: LayerResolver,
    on_progress: Callable[[PipelineEvent], None] | None = None,
    engine_parameters: dict[str, dict[str, object]] | None = None,
    producer_version: str = __version__,
) -> None:
    """Build missing derived inputs from engines the fork filter excluded.

    A branch that forks at layer L runs only engines for L and after; required
    inputs produced by pre-fork engines come from the source (parent) context.
    When such a derived file is missing — typically a fresh checkout, where
    gitignored derived products do not exist — the producing engine is run
    once against its resolved source directories, writing to the source
    context (e.g. the root world's ``layers/astronomy/derived/``), never the
    branch.  Only engines in ``_BOOTSTRAP_ENGINES`` are auto-run; anything
    else falls through to the regular input validation error.

    Args:
        included: Engines the pipeline is about to run (post-filter).
        excluded: Engines removed by the fork/start/only filters.
        world_dir: Root world directory.
        seed: RNG seed (passed through to the bootstrap run).
        layer_derived_dirs: Resolved derived dirs; updated in place on success.
        resolver: Layer resolver for the current build context.
    """
    required = {filename for engine in included for filename in engine.input_files}
    for producer in excluded:
        if producer.name not in _BOOTSTRAP_ENGINES:
            continue
        owner = resolver.layer_owner(producer.layer)
        scope = owner.iter_scope_dirs()[0]
        output_dir = scope / "layers" / producer.layer.value / "derived"
        missing = [
            name
            for name in producer.output_files
            if name in required and not (output_dir / name).is_file()
        ]
        if not missing or owner.get_input_dir(producer.layer) is None:
            continue
        filename = missing[0]
        source = owner.branch_name or "root"
        _console.print(
            f"  [yellow]{producer.layer.value}[/yellow]: derived '{filename}' missing "
            f"→ building in source context ({source})"
        )
        logger.info(
            "Bootstrapping %s for missing %s (source: %s, output: %s)",
            producer.name,
            filename,
            source,
            output_dir,
        )
        source_seed = seed
        if owner.branch_name != resolver.branch_name and (world_dir / "world.yaml").is_file():
            from dreamulator.io.loader import load_world

            source_seed = load_world(world_dir).seed.seed
        engine = producer(
            world_dir,
            source_seed,
            resolver=owner,
            layer_output_dir=output_dir,
            maps_output_dir=scope / "maps",
        )
        if on_progress:
            on_progress(
                PipelineEvent(
                    engine.name,
                    engine.layer,
                    StageState.RUNNING,
                    bootstrap=True,
                    planned_steps=engine.progress_steps,
                )
            )
            _attach_step_observer(engine, on_progress, bootstrap=True)
        try:
            result = engine.run((engine_parameters or {}).get(engine.name))
            if result.success:
                write_origin(engine, result, producer_version)
        except Exception as error:
            if on_progress:
                on_progress(
                    PipelineEvent(
                        engine.name,
                        engine.layer,
                        StageState.FAILED,
                        bootstrap=True,
                        errors=(str(error),),
                    )
                )
            raise
        if on_progress:
            on_progress(
                PipelineEvent(
                    engine.name,
                    engine.layer,
                    StageState.SUCCEEDED if result.success else StageState.FAILED,
                    bootstrap=True,
                    errors=tuple(result.warnings) if not result.success else (),
                )
            )
        if result.success:
            # Make the freshly built derived files visible to find_input()
            # for every engine constructed later in the main loop.
            layer_derived_dirs[producer.layer.value] = output_dir
        else:
            logger.error(
                "Bootstrap of %s failed (input validation will report the "
                "original missing file): %s",
                producer.name,
                result.warnings,
            )


def _collect_dependencies(engine_name: str, sorted_engines: list[type[BaseEngine]]) -> set[str]:
    """Collect transitive dependencies for an engine."""
    by_name = {e.name: e for e in sorted_engines}
    needed: set[str] = set()

    def collect(name: str) -> None:
        if name in needed:
            return
        needed.add(name)
        engine_cls = by_name.get(name)
        if engine_cls:
            for dep in engine_cls.requires:
                collect(dep)

    collect(engine_name)
    return needed


def _outputs_exist(engine: BaseEngine) -> bool:
    """Check if all declared output files already exist.

    Uses the engine's custom outputs_exist() method if defined,
    otherwise checks output_files relative to layer_output_dir.
    """
    if hasattr(engine, "outputs_exist"):
        return bool(engine.outputs_exist())
    return all(engine.output_path(f).exists() for f in engine.output_files)


def _input_paths(engine: BaseEngine) -> list[Path]:
    """Resolve all existing input files (required + optional) to their paths."""
    paths: list[Path] = []
    for f in [*engine.input_files, *engine.optional_input_files]:
        p = engine.find_input(f)
        if p is not None:
            paths.append(p)
    return paths


def _is_dirty(engine: BaseEngine) -> bool:
    """Use the same per-consumer inputs as the plan, including seed and dependencies."""
    from dreamulator.parameter_projection import recorded_inputs_match

    if engine.layer_output_dir is not None:
        matches = recorded_inputs_match(engine, engine.layer_output_dir)
        if matches is not None:
            return not matches
    # Legacy results have no receipts. File times are useful only on native filesystems.
    outputs = [p for p in engine.output_paths() if p.exists()]
    if not outputs:
        return True
    newest_input = max((p.stat().st_mtime for p in _input_paths(engine)), default=0.0)
    oldest_output = min(p.stat().st_mtime for p in outputs)
    return newest_input > oldest_output
