"""Per-layer build status for the world-detail UI (LayerDag freshness).

The world.yaml ``layers.<name>.configured`` flag is a hand-maintained intent
declaration that goes stale immediately after creation, so it carries no
information about the actual state of a world's data.  This module computes
the real per-layer status on demand from the filesystem:

- ``input_source``   — where the layer's input comes from (resolver's
  ``root`` / ``branch:<name>`` / ``not configured``).
- ``input_doc_count`` — number of authored ``*.md`` documents.
- ``derived_fresh`` — fresh, stale, absent or unverified. Read-only snapshots
  cannot infer content changes from checkout or extraction times.
- ``last_build_time`` — newest mtime across the layer's derived products.

Philosophy notes:

- A successful build records a per-layer input projection
  (``parameter_projection.py``): parsed YAML hashes plus the registered shared
  parameters that layer consumes.  Registered fields it does not consume are
  stripped first, so editing albedo does not mark the geological layer stale;
  unregistered fields stay in the hash and remain conservative.  Comment and
  formatting edits do not count.
- Without a record, editable worlds keep the legacy mtime fallback,
  so a layer becomes projection-aware after its next successful build.
  ``freshness_basis`` reports which of the two produced the verdict
  (``projection`` / ``mtime``; None for absent or unverifiable results), so
  the interface can say when "inputs changed" is only a timestamp judgement.
- Narrative ``.md`` edits never participate: only the engine's declared input
  files do.
- The derived side for the geological layer includes ``maps/<planet>/``
  because the terrain pipeline's products (cvt mesh, elevation, plates)
  live there, not in ``layers/geological/derived/``.  Only directories that
  are map products count (``map.yaml`` or a mesh), not sibling directories
  such as ``maps/ecology/``.
- This is a display heuristic; the pipeline's own dirty check and the guard
  fingerprints remain authoritative for rebuild and audit decisions.
"""

from __future__ import annotations

import logging
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Literal

import yaml
from pydantic import BaseModel

from dreamulator.build_origin import build_compatibility
from dreamulator.climate_support import ClimateBuildChoice  # noqa: TC001 — Pydantic model field.
from dreamulator.models.layers import Layer
from dreamulator.resolver import LayerResolver

if TYPE_CHECKING:
    from pathlib import Path

logger = logging.getLogger(__name__)

FreshnessBasis = Literal["projection", "mtime"]


class LayerBuildState(BaseModel):
    """One engine layer's freshness for the build plan."""

    name: str
    derived_fresh: str
    input_source: str | None = None
    last_build_time: str | None = None
    freshness_basis: FreshnessBasis | None = None


def _is_map_product(directory: Path) -> bool:
    """Whether ``maps/<child>`` is a planet's map directory.

    Hidden or temporary directories (``_baseline`` and the like) and siblings
    without map metadata, a mesh or an exchange raster are not terrain products.
    """
    from dreamulator.map.layout import is_map_product

    if directory.name.startswith(("_", ".")):
        return False
    return is_map_product(directory)


class BuildPlan(BaseModel):
    """Which engine layers are out of date, and where a build should start."""

    branch: str | None
    fork_layer: str | None
    read_only: bool
    layers: list[LayerBuildState]
    start_layer: str | None
    recompute: list[str]
    climate_build: ClimateBuildChoice | None = None
    terrain_error: str | None = None
    build_origin: dict[str, list[str]] | None = None


def _tree_newest_mtime(root: Path | None) -> float | None:
    """Newest file mtime under ``root`` (recursive); None if no files."""
    if root is None or not root.is_dir():
        return None
    newest: float | None = None
    for p in root.rglob("*"):
        if p.is_file():
            m = p.stat().st_mtime
            if newest is None or m > newest:
                newest = m
    return newest


def compute_layer_status(
    world_dir: Path,
    layer: Layer | str,
    *,
    branch: str | None = None,
    seed: int | None = None,
    snapshot: bool = False,
) -> dict[str, object]:
    """Compute the on-disk build status of one layer.

    Args:
        world_dir: Path to the world directory (root, not the branch dir).
        layer: Layer identifier (Layer enum or its value).
        branch: Optional branch name to resolve through.
        seed: Optional world seed. When given and a recorded input projection
            exists, freshness compares projections instead of mtimes.
        snapshot: Ignore file times for reference roots and published copies.

    Returns:
        Dict with ``input_source``, ``input_doc_count``, ``derived_fresh``,
        ``last_build_time`` and ``freshness_basis`` — the LayerSummary
        extension fields.
    """
    resolver = LayerResolver(world_dir, branch)
    source = resolver.resolve_layer(layer)

    # Input side: authored markdown count + newest YAML mtime (recursive).
    doc_count = len(resolver.list_input_files(layer, "*.md"))
    input_mtime: float | None = None
    if not snapshot and source.input_dir is not None:
        for p in sorted(source.input_dir.rglob("*.yaml")):
            m = p.stat().st_mtime
            if input_mtime is None or m > input_mtime:
                input_mtime = m

    # Derived side: the effective derived dir. It is resolved independently
    # of the input dir because engines build with defaults for layers that
    # declare no input, and branches write derived data below inherited inputs.
    layer_value = layer.value if isinstance(layer, Layer) else str(layer)
    derived_roots: list[Path] = []
    derived_dir = resolver.find_derived_dir(layer)
    if derived_dir is not None:
        derived_roots.append(derived_dir)
    if layer_value == Layer.GEOLOGICAL.value:
        # The terrain pipeline writes its products under maps/<planet>/;
        # use the most specific scope that has any.
        for scope_dir in resolver.iter_scope_dirs():
            maps_dir = scope_dir / "maps"
            if not maps_dir.is_dir():
                continue
            planet_dirs = [
                child
                for child in sorted(maps_dir.iterdir())
                if child.is_dir() and _is_map_product(child)
            ]
            if planet_dirs:
                derived_roots.extend(planet_dirs)
                break
    newest: float | None = None
    for root in derived_roots:
        root_mtime = _tree_newest_mtime(root)
        if root_mtime is not None and (newest is None or root_mtime > newest):
            newest = root_mtime
    derived_mtime = newest

    derived_fresh: str
    basis: FreshnessBasis | None = None
    if derived_mtime is None:
        derived_fresh = "absent"
    else:
        projected: str | None = None
        if seed is not None:
            from dreamulator.parameter_projection import (
                build_layer_engine,
                current_input_projection,
                load_input_projection,
                recorded_inputs_match,
            )

            try:
                engine = build_layer_engine(world_dir, layer, branch, seed) if derived_dir else None
                matches = (
                    recorded_inputs_match(engine, derived_dir) if engine and derived_dir else None
                )
                if matches is None and (record := load_input_projection(derived_dir)) is not None:
                    current = current_input_projection(
                        world_dir, layer, branch, seed, record=record
                    )
                    if current is not None:
                        matches = current == record
                if matches is not None:
                    projected = "fresh" if matches else "stale"
                    basis = "projection"
            except Exception:
                logger.warning("Could not compute input projection for %s", layer, exc_info=True)
                projected = "stale"
        if projected is None and snapshot:
            projected = "unverified"
        if projected is None:
            projected = (
                "stale" if input_mtime is not None and input_mtime > derived_mtime else "fresh"
            )
            basis = "mtime"
        if (
            not snapshot
            and basis == "mtime"
            and projected == "fresh"
            and layer_value in {Layer.ECOLOGY, Layer.CIVILIZATION}
        ):
            climate_dir = resolver.find_derived_dir(Layer.CLIMATE)
            if climate_dir is not None:
                summary = climate_dir / "climate_summary.yaml"
                if summary.is_file() and summary.stat().st_mtime > derived_mtime:
                    projected, basis = "stale", "mtime"
        derived_fresh = projected

    return {
        "input_source": source.source if source.input_dir is not None else None,
        "input_doc_count": doc_count,
        "derived_fresh": derived_fresh,
        "last_build_time": (
            datetime.fromtimestamp(derived_mtime, tz=UTC).isoformat()
            if derived_mtime is not None
            else None
        ),
        "freshness_basis": basis,
    }


def enrich_layer_summaries(
    world_dir: Path,
    layers: dict[str, dict[str, object]],
    *,
    branch: str | None = None,
    seed: int | None = None,
    snapshot: bool = False,
) -> dict[str, dict[str, object]]:
    """Augment a serialized ``WorldConfig.layers`` dict with build status.

    Used by the world-info API and the static exporter so both surfaces show
    the same freshness fields.  Layers missing from the dict are not added;
    unknown layer keys are passed through untouched (status fields attach
    wherever the resolver recognises the layer).
    """
    out = dict(layers)
    for name, info in out.items():
        if not isinstance(info, dict):
            continue
        try:
            status = compute_layer_status(
                world_dir, name, branch=branch, seed=seed, snapshot=snapshot
            )
        except ValueError:
            # Unknown layer identifier — leave the entry as-is.
            continue
        info = dict(info)
        info.update(status)
        out[name] = info
    return out


def compute_build_plan(
    world_dir: Path,
    branch: str | None = None,
    *,
    published: bool = False,
    inherited_seeds: dict[str, int] | None = None,
) -> BuildPlan:
    """Describe the out-of-date engine layers of a world in build order.

    Freshness compares each layer's recorded input projection when available
    (registered shared parameters are attributed to their consumers; other
    fields are conservative). Older builds without a record fall back to the
    mtime heuristic of ``compute_layer_status``; each layer reports which
    basis produced its verdict. The plan starts from the earliest layer that
    is absent or demonstrably stale and lists that layer plus everything downstream; a reference
    root is marked read-only and never starts a build.

    Shared by the build-plan API route and the static exporter so both
    surfaces describe freshness with the same logic.
    """
    from dreamulator.engine import get_all_engines
    from dreamulator.io.loader import load_world
    from dreamulator.models.layers import get_layer_index

    config = load_world(world_dir)
    resolver = LayerResolver(world_dir, branch)
    fork = resolver.get_fork_layer()
    read_only = branch is None and (config.reference_anchor or world_dir.name == "earth")
    engine_layers = sorted({engine.layer for engine in get_all_engines()}, key=get_layer_index)
    if fork is not None:
        fork_index = get_layer_index(fork)
        engine_layers = [layer for layer in engine_layers if get_layer_index(layer) >= fork_index]
    states: list[LayerBuildState] = []
    for layer in engine_layers:
        # Compute per engine layer, not from world.yaml's ``layers`` dict: the
        # dict only lists layers the template configured, while an engine can
        # build a layer with defaults and produce derived data for it.
        try:
            status = compute_layer_status(
                world_dir,
                layer,
                branch=branch,
                seed=(inherited_seeds or {}).get(layer.value, config.seed.seed),
                snapshot=read_only or published,
            )
        except ValueError:
            status = {}
        states.append(
            LayerBuildState(
                name=layer.value,
                derived_fresh=str(status.get("derived_fresh") or "absent"),
                input_source=status.get("input_source"),
                last_build_time=status.get("last_build_time"),
                freshness_basis=status.get("freshness_basis"),
            )
        )
    start_layer = (
        None
        if read_only
        else next(
            (state.name for state in states if state.derived_fresh in {"absent", "stale"}), None
        )
    )
    recompute: list[str] = []
    if start_layer is not None:
        start_index = next(index for index, state in enumerate(states) if state.name == start_layer)
        recompute = [state.name for state in states[start_index:]]
    terrain_error = None
    if not read_only and Layer.GEOLOGICAL in engine_layers:
        from dreamulator.world_parameters import validate_build_grid

        try:
            validate_build_grid(
                resolver, (inherited_seeds or {}).get(Layer.GEOLOGICAL.value, config.seed.seed)
            )
        except (ValueError, yaml.YAMLError) as error:
            terrain_error = str(error)
    return BuildPlan(
        build_origin=build_compatibility(resolver),
        terrain_error=terrain_error,
        branch=branch,
        fork_layer=fork.value if fork is not None else None,
        read_only=read_only,
        layers=states,
        start_layer=start_layer,
        recompute=recompute,
    )
