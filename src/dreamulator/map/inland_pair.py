"""Atomically adopt native elevations and independently recomputed drainage."""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, fields, replace
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TYPE_CHECKING, Any

import numpy as np

from dreamulator.utils.resources import worker_budget

from . import native_landscape
from .inland_review import (
    CHANNEL_FAILURES,
    TIERS,
    Box,
    InlandFields,
    UnsupportedFootprintError,
    _digest,
    _interior_tiles,
    _RootSupply,
    review_inland,
)
from .lake_review import LAKE_REVIEW, review_lake, verify_lake_piece
from .models import DEFAULT_TERRAIN_720M, Terrain720m
from .native_adoption import adjustment, detail_band, relief_scale, shortwave_candidate
from .native_repair import (
    DrainageConflict,
    balance_roundoff,
    repair_channels,
    repair_divides,
    repair_headwaters,
    repair_junctions,
    repair_passages,
)
from .native_spline import (
    PARENT_MEAN_TOLERANCE_M,
    NativeSpline,
    ParentMeanError,
    globe_support,
    parent_means,
    row_weights,
    support_weights,
)
from .native_water_audit import SOURCE_LIMIT, TRACE_BITS
from .terrain_preview import TerrainPreview
from .terrain_pyramid import TerrainPyramid, _encode, _sources
from .world_hydrology import OCEAN

if TYPE_CHECKING:
    from .native_td import NativeTD

SCHEMA = "inland-native-pair-v1"
COAST_SCHEMA = "coastal-native-pair-v1"
LAKE_SCHEMA = "lake-native-pair-v2"
PAIR_SCHEMAS = {
    "inland-water-review-v1": SCHEMA,
    "coastal-water-review-v1": COAST_SCHEMA,
    LAKE_REVIEW: LAKE_SCHEMA,
}


class InlandRejectionError(ValueError):
    def __init__(self, report: dict[str, Any], tier: str) -> None:
        self.report = report
        self.tier = tier
        super().__init__(
            f"Rejected joint {tier} terrain and water: {report['tiers'][tier]['failures']}"
        )


def _read_coverage(preview: TerrainPreview, level: str, box: Box) -> np.ndarray:
    scale = preview.scales[level]
    north, west, south, east = (value * scale for value in box)
    pieces = []
    covered = 0
    for key, record in preview.records.items():
        if record["level"] != level:
            continue
        top, left, bottom, right = record["box_yx"]
        start, begin = max(north, top), max(west, left)
        stop, end = min(south, bottom), min(east, right)
        if start >= stop or begin >= end:
            continue
        pieces.append((key, start, begin, stop, end, top, left))
        covered += (stop - start) * (end - begin)
    if not covered or covered != (south - north) * (east - west):
        raise ValueError(f"Incomplete {level} preview coverage")
    worker_budget(covered * 8 + 2**29, cap=1, memory_fraction=0.5)
    field = np.empty((south - north, east - west), dtype="<f4")
    for key, start, begin, stop, end, top, left in pieces:
        field[start - north : stop - north, begin - west : end - west] = preview.read(key)[
            start - top : stop - top, begin - left : end - left
        ]
    return field


def _preview(store: TerrainPyramid, revision: str) -> TerrainPreview:
    preview = TerrainPreview.open(store)
    if hashlib.sha256(_encode(preview.manifest)).hexdigest() != revision:
        raise ValueError("Stale preview revision")
    return preview


def _adjust_candidate(
    baseline: np.ndarray, correction_m: np.ndarray | None, relief: np.ndarray
) -> tuple[np.ndarray, dict[str, Any]]:
    candidate = baseline
    correction = None
    if correction_m is not None:
        if correction_m.shape != baseline.shape or correction_m.dtype != np.dtype("<f4"):
            raise ValueError("Expected an aligned native float32 correction")
        delta = correction_m.copy()
        candidate = baseline + delta
        correction = _digest(delta)
    return candidate, {
        "recipe": "native-candidate-v1",
        "baseline": _digest(baseline),
        "correction": correction,
        "adjustment": adjustment(baseline, candidate, relief),
    }


def _retain_unverified(
    store: TerrainPyramid,
    raw: np.ndarray,
    box: Box,
    parent: str,
    tier: str,
    attempts: list[dict[str, Any]],
) -> str:
    manifest = _encode(
        {
            "schema": "native-terrain-only-v1",
            "state": "unverified",
            "water": None,
            "root": store.revision,
            "parent": parent,
            "tier": tier,
            "box": box,
            "ground": _digest(raw),
            "attempts": attempts,
        }
    )
    version = hashlib.sha256(manifest).hexdigest()
    directory = store.directory / "candidates"
    directory.mkdir(exist_ok=True)
    target = directory / version
    with TemporaryDirectory(dir=directory) as temporary:
        staged = Path(temporary) / "candidate"
        staged.mkdir()
        np.save(staged / "elevation_m.npy", raw, allow_pickle=False)
        (staged / "manifest.json").write_bytes(manifest)
        current = (store.directory.parent / "current").read_text(encoding="utf-8").strip()
        inputs = store.meta["inputs"]
        if current != store.revision or _sources(store.planet, inputs) != inputs:
            raise ValueError("Stale terrain candidate inputs")
        if not target.exists():
            staged.rename(target)
    return version


def _relief(store: TerrainPyramid, box: Box, base: np.ndarray, ratio: int) -> np.ndarray:
    north, _, south, _ = box
    step = (
        np.pi * store.meta["radius_km"] * 1000 * (south - north) / (store.truth.height * len(base))
    )
    pitch = step * np.array([1, np.sin(np.pi * (north + south) / (2 * store.truth.height))])
    return relief_scale(base, pitch, ratio)


def _subdivide(
    store: TerrainPyramid,
    field: np.ndarray,
    coverage: Box,
    crop: Box,
    tier: str,
    scales: dict[str, int],
) -> tuple[np.ndarray, np.ndarray, int, int]:
    """Use the same parent support for joint and terrain-only child candidates."""
    scale = scales["intermediate" if tier == "90m" else "90m"]
    ratio = scales[tier] // scale
    north, west, south, east = coverage
    top, left, bottom, right = crop
    start, begin = (top - north) * scale, (left - west) * scale
    stop, end = (bottom - north) * scale, (right - west) * scale
    base = field[start:stop, begin:end]
    support = field
    halo = 0
    first = north * scale
    if tier == "30m":
        halo = min(32, scale * min(top - north, left - west, south - bottom, east - right))
        support = field[start - halo : stop + halo, begin - halo : end + halo]
        first = top * scale - halo
        start, begin = halo, halo
        stop, end = halo + base.shape[0], halo + base.shape[1]
    worker_budget(128 * (support.size + base.size * ratio**2) + 2**29, cap=1, memory_fraction=0.5)
    weights = row_weights(first, len(support), store.truth.height * scale, ratio)
    raw = NativeSpline.fit(support, weights).render(start, begin, stop, end)
    return raw, base, ratio, halo


def _reservation_excess(
    report: dict[str, Any], tier: str, depths: dict[Box, int], *, allow_child_repair: bool
) -> set[Box]:
    """Identify projected visits over budget, optionally crediting a future child's allowance."""
    record = report["tiers"][tier]
    if record["failures"] or "projection" not in record:
        return set()
    excess: set[Box] = set()
    projection = record["projection"]
    for name, groups in projection["budgets"].items():
        limit = report["source_limits"][tier][name]
        for tile, group in zip(projection["tiles"], groups, strict=True):
            if tuple(tile) not in depths:
                continue
            account = group["inherited"]
            before = account["original_m3s"]
            changed = account["changed_m3s"]
            extra = SOURCE_LIMIT * depths[tuple(tile)]
            credit = extra * (before + changed) if allow_child_repair else 0.0
            if changed > (limit + extra) * before + credit:
                excess.add(tuple(tile))
    return excess


def _incompatible_reservation(report: dict[str, Any], tier: str, depths: dict[Box, int]) -> bool:
    return bool(_reservation_excess(report, tier, depths, allow_child_repair=True))


def _fit_parent(
    store: TerrainPyramid,
    box: Box,
    split: int | None,
    parent: str,
    raw: np.ndarray,
    relief: np.ndarray,
    *,
    base: np.ndarray,
    reserved: tuple[Box, ...],
    target_720m: Box | None,
    middle: np.ndarray | None = None,
    surface_box: Box | None = None,
    core: Box | None = None,
) -> tuple[dict[str, Any], dict[str, InlandFields], dict[str, Any]]:
    tier = "720m" if middle is None else "90m"
    pending = reserved
    if middle is not None:
        pending = reserved[1:] if reserved and reserved[0] == surface_box else ()
        if core is not None:
            pending = (core,)

    def fit(
        prepare: tuple[Box, ...],
    ) -> tuple[dict[str, Any], dict[str, InlandFields], dict[str, Any]]:
        return _repair_candidate(
            store,
            box,
            split,
            parent,
            raw,
            relief,
            base=base,
            reserved=reserved,
            target_720m=target_720m,
            middle=middle,
            surface_box=surface_box,
            planned_core=core if core not in reserved else None,
            prepare=prepare,
        )

    original = fit(())
    if split is None:
        return original
    depths = {
        tile: depth
        for depth, planned in enumerate(pending, 1)
        for tile in _interior_tiles(box, split, planned)
    }
    excess = _reservation_excess(original[0], tier, depths, allow_child_repair=True)
    if not excess:
        return original
    try:
        prepared = fit(tuple(depths))
    except InlandRejectionError:
        return original
    if prepared[0]["tiers"][tier]["failures"] or _incompatible_reservation(
        prepared[0], tier, depths
    ):
        return original
    prepared[0]["reservation_baseline"] = original[0]["attempts"]
    return prepared


def _repair_candidate(
    store: TerrainPyramid,
    box: Box,
    split: int | None,
    parent: str,
    raw: np.ndarray,
    relief: np.ndarray,
    *,
    base: np.ndarray,
    middle: np.ndarray | None = None,
    surface: np.ndarray | None = None,
    surface_box: Box | None = None,
    crop: Box | None = None,
    reserved: tuple[Box, ...] = (),
    planned_core: Box | None = None,
    target_720m: Box | None = None,
    prepare: tuple[Box, ...] = (),
) -> tuple[dict[str, Any], dict[str, InlandFields], dict[str, Any]]:
    """Only saved ground enters the next audit. Passage fits stop on a stable active set."""
    tier = "30m" if crop is not None else "720m" if middle is None else "90m"
    attempts: list[dict[str, Any]] = []
    candidate = raw
    stages = ["baseline", "channels", "divide", "junction", "headwaters", *(["passage"] * 8)]
    channel_state = None
    crossing_trial = None
    guides: dict[int, int] = {}
    masks = np.zeros(raw.size, np.int64)
    approaches: dict[int, int] = {}
    floors: dict[int, float] = {}
    reference = None
    supply = _RootSupply(store, box)
    conflicts: list[DrainageConflict] = []
    with TemporaryDirectory(dir=store.directory) as temporary:
        path = Path(temporary) / "elevation_m.npy"
        while stages:
            stage = stages.pop(0)
            if stage != "baseline":
                if not conflicts:
                    break
                state = conflicts[-1]
                if stage in ("backflow", "banks", "crossing"):
                    assert crossing_trial is not None
                    plan, routes = crossing_trial
                    if stage == "banks":
                        if CHANNEL_FAILURES.isdisjoint(attempts[-1]["failures"]):
                            continue
                        assert channel_state is not None
                        state = channel_state
                    grade_state = replace(state, filled_m=raw)
                    if tier == "720m" and plan.sections and stage == "crossing":
                        if not plan.extend(state.links, routes, guides):
                            continue
                        proposal = repair_channels(grade_state, raw, supply.frame, guides=guides)
                    else:
                        fitted = None
                        if (
                            stage == "crossing"
                            and plan.sections
                            and guides
                            and not {"local_runoff", "inherited_runoff"}.isdisjoint(
                                attempts[-1]["failures"]
                            )
                        ):
                            fitted = plan.drain_banks(state, candidate, raw, routes, guides)
                        if fitted is None:
                            fitted = plan.fit_banks(
                                grade_state,
                                raw,
                                routes,
                                guides if stage == "crossing" else {},
                                reverse_only=stage == "backflow",
                            )
                        if fitted is None:
                            continue
                        proposal = fitted
                    if (
                        stage == "crossing"
                        and len(attempts) < 8
                        and not np.array_equal(proposal, candidate)
                    ):
                        stages.insert(0, "crossing")
                elif stage == "ring":
                    if state.ring is None:
                        continue
                    proposal = state.ring.fit(state, candidate, floors)
                elif stage == "gather":
                    if state.crossing is None:
                        continue
                    branch = state.crossing.gather(state, candidate)
                    if not branch:
                        continue
                    proposal = repair_channels(
                        replace(state, filled_m=candidate),
                        candidate,
                        supply.frame,
                        guides=branch,
                        direct=True,
                    )
                elif stage == "channels":
                    if tier != "720m" or CHANNEL_FAILURES.isdisjoint(attempts[-1]["failures"]):
                        continue
                    proposal = repair_channels(channel_state or state, raw, supply.frame)
                    if np.array_equal(proposal, candidate):
                        break
                elif stage == "passage":
                    if (
                        reference is None
                        and tier == "720m"
                        and target_720m is None
                        and (not prepare or split is None)
                    ):
                        reference = state.passage
                    proposal = repair_passages(
                        state, candidate, raw, masks, approaches, reference=reference
                    )
                    if np.array_equal(proposal, candidate):
                        break
                elif stage == "junction":
                    if state.actual == state.expected:
                        continue
                    proposal = repair_junctions(state, candidate)
                elif "local_runoff" not in attempts[-1]["failures"]:
                    continue
                elif stage == "divide":
                    proposal = repair_divides(state, candidate, relief)
                else:
                    proposal = repair_headwaters(state, candidate, raw, relief)
                if np.array_equal(proposal, candidate):
                    continue
                balanced = balance_roundoff(proposal, raw, base, state.weights)
                proposed_cost = adjustment(raw, balanced, relief)
                if proposed_cost["tier"] != "normal":
                    attempts[-1]["discarded_proposal"] = {
                        "stage": stage,
                        "reason": "terrain_adjustment",
                        "adjustment": proposed_cost,
                    }
                    break
                candidate = balanced
                conflicts.clear()
            np.save(path, candidate, allow_pickle=False)
            candidate = np.load(path, allow_pickle=False)
            cost = adjustment(raw, candidate, relief)
            products: dict[str, InlandFields] = {}
            try:
                report = review_inland(
                    store,
                    box,
                    split,
                    candidate if middle is None else middle,
                    candidate if tier == "90m" else surface,
                    surface_box=surface_box,
                    fine=(crop, candidate) if crop is not None else None,
                    reserved=reserved,
                    planned_core=planned_core,
                    target_720m=target_720m,
                    products=products,
                    conflicts=conflicts,
                    _prepare=prepare,
                    _supply=supply,
                )
            except (UnsupportedFootprintError, ParentMeanError) as error:
                failure = (
                    "parent_mean" if isinstance(error, ParentMeanError) else "unsupported_footprint"
                )
                record = {"ground": _digest(candidate), "failures": [failure]}
                attempts.append(
                    {
                        "stage": stage,
                        **record,
                        "reason": str(error),
                        "adjustment": cost,
                        "changed_pixels": int(np.count_nonzero(raw != candidate)),
                    }
                )
                raise InlandRejectionError(
                    {
                        "root": store.revision,
                        "box": box,
                        "split": split,
                        "fine_box": crop,
                        "tiers": {tier: record},
                        "attempts": attempts,
                        "unverified_candidate": _retain_unverified(
                            store, raw, crop or surface_box or box, parent, tier, attempts
                        ),
                    },
                    tier,
                ) from error
            record = report["tiers"][tier]
            if cost["tier"] != "normal":
                record["failures"].append("terrain_adjustment")
                conflicts.clear()
            attempts.append(
                {
                    "stage": stage,
                    "ground": record["ground"],
                    "failures": record["failures"],
                    "adjustment": cost,
                    "changed_pixels": int(np.count_nonzero(raw != candidate)),
                    **(
                        {"disputed_slopes": int(np.count_nonzero(masks))}
                        if stage == "passage"
                        else {}
                    ),
                }
            )
            if not record["failures"] and not conflicts:
                break
            if stage == "baseline" and conflicts:
                initial_plan = conflicts[-1].crossing
                if initial_plan is not None:
                    channel_state = conflicts[-1]
                    crossing_trial = initial_plan, initial_plan.routes(raw, channel_state.native)
                    if tier == "720m" and initial_plan.sections:
                        stages.insert(0, "banks")
                    stages.insert(0, "crossing")
                    if initial_plan.reverse.any() and set(record["failures"]) <= {
                        "reverse_flow",
                        "active_months",
                    }:
                        stages.insert(0, "backflow")
            if stage == "channels" and not CHANNEL_FAILURES.isdisjoint(record["failures"]):
                break
            if (
                (stage in ("baseline", "ring") or record["failures"] == ["inherited_runoff"])
                and conflicts
                and conflicts[-1].ring
                and sum(item["stage"] == "ring" for item in attempts) < 8
            ):
                stages.insert(0, "ring")
            if (
                tier != "720m"
                and stage in ("baseline", "crossing", "ring")
                and "channel_count" in record["failures"]
                and set(record["failures"]) <= {"channel_count", "active_months", "reverse_flow"}
            ):
                stages.insert(0, "gather")
    if record["failures"] and not prepare:
        report["unverified_candidate"] = _retain_unverified(
            store, raw, crop or surface_box or box, parent, tier, attempts
        )
    report["attempts"] = attempts
    return (
        report,
        products,
        {
            "recipe": "native-candidate-v1",
            "baseline": _digest(raw),
            "correction": _digest(candidate - raw) if len(attempts) > 1 else None,
            "adjustment": cost,
        },
    )


def _terrain_cost(
    preview: TerrainPreview,
    box: Box,
    split: int | None,
    ground: np.ndarray,
    surface: np.ndarray | None = None,
) -> dict[str, Any]:
    truth = preview.store.truth
    north, west, south, east = box
    halo = 10
    if not (
        halo <= north < south <= truth.height - halo
        and halo <= west < east <= truth.width - halo
        and (split is None or west < split < east)
    ):
        raise ValueError("Expected complete spline support around both tiles")
    middle, fine = preview.scales["intermediate"], preview.scales["90m"]
    rows, cols = south - north, east - west
    worker_budget(128 * rows * cols * fine**2 + 2**29, cap=1, memory_fraction=0.5)
    raw = _read_coverage(preview, "90m", box)
    crop = truth.values[north - halo : south + halo, west - halo : east + halo]
    outer = truth.metres(crop)
    root = outer[halo:-halo, halo:-halo].astype("<f4")
    spline = NativeSpline.fit(outer, row_weights(north - halo, len(outer), truth.height, fine))
    base = spline.render(halo, halo, rows + halo, cols + halo)
    weights = row_weights(north, rows, truth.height, fine)
    band = row_weights(north * middle, rows * middle, truth.height * middle, fine // middle)
    short = shortwave_candidate(root, base, raw, weights, band)
    step = np.pi * preview.store.meta["radius_km"] * 1000 / truth.height
    pitch = step * np.array([1, np.sin(np.pi * (north + south) / (2 * truth.height))])
    result: dict[str, Any] = {
        "recipe": "native-shortwave-v1",
        "halo": halo,
        "donor": _digest(raw),
        "short": _digest(short),
    }
    if surface is None:
        relief = relief_scale(root, pitch, middle)
        result["relative_to_raw"] = adjustment(parent_means(raw, band), ground, relief)
        result["relative_to_short"] = adjustment(parent_means(short, band), ground, relief)
    else:
        relief = relief_scale(ground, pitch / middle, fine // middle)
        result["relative_to_raw"] = adjustment(raw, surface, relief)
        result["relative_to_short"] = adjustment(short, surface, relief)
        reference = detail_band(raw - base, band).astype(float)
        edited = detail_band(surface - base, band).astype(float)
        energy = float(np.square(reference).sum())
        result["short_power_ratio"] = float(np.square(edited).sum() / energy) if energy else None
        result["short_projection"] = float((reference * edited).sum() / energy) if energy else None
    return result


def _terrain_descendants(
    store: TerrainPyramid,
    rejection: InlandRejectionError,
    pending: dict[str, Box],
    scales: dict[str, int],
    td: NativeTD | None = None,
) -> str:
    """Finish the requested ground without passing rejected water to descendants."""
    version = str(rejection.report["unverified_candidate"])
    if not pending:
        return version
    directory = store.directory / "candidates" / version
    payload = (directory / "manifest.json").read_bytes()
    manifest = json.loads(payload)
    ground = np.load(directory / "elevation_m.npy", mmap_mode="r", allow_pickle=False)
    if (
        hashlib.sha256(payload).hexdigest() != version
        or manifest["root"] != store.revision
        or manifest["water"] is not None
        or _digest(ground) != manifest["ground"]
    ):
        raise ValueError("Corrupt terrain-only parent")
    coverage: Box = tuple(manifest["box"])
    for tier, crop in pending.items():
        ground, base, ratio, _ = _subdivide(store, ground, coverage, crop, tier, scales)
        if td and tier in td.levels:
            ground, _ = td.generate(store, tier, crop, scales[tier], base, ground, ratio)
        attempt = {
            "stage": "baseline",
            "ground": _digest(ground),
            "failures": ["ancestor_rejected"],
            "changed_pixels": 0,
        }
        version = _retain_unverified(store, ground, crop, version, tier, [attempt])
        coverage = crop
    return version


def _assemble_cores(
    regions: list[tuple[Box, np.ndarray]], factor: int
) -> list[tuple[Box, np.ndarray]]:
    """Assemble connected rectangular groups, never interpolating a gap or an overlap."""
    groups: list[list[int]] = []
    for index, (box, _) in enumerate(regions):
        touching = set()
        for other, (area, _) in enumerate(regions[:index]):
            rows = min(box[2], area[2]) - max(box[0], area[0])
            cols = min(box[3], area[3]) - max(box[1], area[1])
            if min(rows, cols) > 0:
                raise ValueError("Cores must share a full edge without a gap or overlap")
            if min(rows, cols) == 0:
                touching.add(other)
        joined = [index]
        for group in groups.copy():
            if touching.intersection(group):
                joined.extend(group)
                groups.remove(group)
        groups.append(joined)
    output = []
    for group in groups:
        if len(group) == 1:
            output.append(regions[group[0]])
            continue
        boxes = [regions[index][0] for index in group]
        top, left = min(box[0] for box in boxes), min(box[1] for box in boxes)
        bottom, right = max(box[2] for box in boxes), max(box[3] for box in boxes)
        count = sum(regions[index][1].size for index in group)
        if count != (bottom - top) * (right - left) * factor**2:
            raise ValueError("Touching cores must form a complete rectangle")
        field = np.empty(((bottom - top) * factor, (right - left) * factor), dtype="<f4")
        for index in group:
            (north, west, south, east), grid = regions[index]
            field[
                (north - top) * factor : (south - top) * factor,
                (west - left) * factor : (east - left) * factor,
            ] = grid
        output.append(((top, left, bottom, right), field))
    return sorted(output, key=lambda region: region[0])


def refine_inland(
    store: TerrainPyramid,
    box: Box,
    tier: str,
    *,
    parent: str | None = None,
    preview: str | None = None,
    terrain_720m: str | None = None,
    td: NativeTD | None = None,
) -> InlandPair:
    """Build one aligned target and its minimum full-root-cell transition rings."""
    if tier not in TIERS[1:] or len(box) != 4 or any(type(value) is not int for value in box):
        raise ValueError("Expected a fine tier and four integer root coordinates")
    top, left, bottom, right = box
    width = store.truth.width
    if not (
        0 <= top < bottom <= store.truth.height and 0 <= left < width and 0 < right - left <= width
    ):
        raise ValueError("Requested box outside the root grid")
    if parent is not None and preview is not None:
        raise ValueError("Choose a verified parent or a 720m preview, not both")
    if terrain_720m is not None and (parent is not None or preview is not None):
        raise ValueError("Omit --terrain-720m with a pinned parent or preview")
    generator = DEFAULT_TERRAIN_720M if terrain_720m is None else Terrain720m(terrain_720m)
    prior = InlandPair.open(store, parent) if parent is not None else None
    first = 1 if prior is None else len(prior.tiers) + 1
    last = TIERS.index(tier)
    if first > last:
        raise ValueError("Expected a coarser verified parent without existing target coverage")
    if td and (not td.levels or not set(td.levels) <= set(TIERS[max(2, first) : last + 1])):
        raise ValueError("Select TD only for a new 90m or 30m tier")
    if prior is not None and prior.report["schema"] in ("coastal-water-review-v1", LAKE_REVIEW):
        if td:
            raise ValueError("Native TD is only available for inland refinement")
        if tuple(prior.report["box"]) != box:
            raise ValueError("A shore extension must cover the same root rectangle")
        return InlandPair._build_shore(
            store, box, tier, prior=prior, lake=prior.report["schema"] == LAKE_REVIEW
        )
    if prior is None and preview is None:
        bodies = globe_support(store.water.bodies, box, 0)
        if (bodies < 0).any():
            if td:
                raise ValueError("Native TD is only available for inland refinement")
            return InlandPair._build_shore(
                store, box, tier, lake=not (bodies == OCEAN).any(), terrain_720m=generator
            )
    ring = max(last - first, int(last == 1 and right - left == 1))
    if right - left + 2 * ring > width:
        raise ValueError("The required transition rings would overlap around the globe")
    if preview is not None and (left < ring or right + ring > width):
        raise ValueError("A pinned terrain preview must fit inside the longitude chart")
    if prior is not None:
        origin = prior.report["box"][1]
        left += width if left < origin and prior.report["box"][3] > width else 0
    elif left < ring:
        left += width
    right = left + box[3] - box[1]
    box = top, left, bottom, right
    scales = TerrainPreview(store).scales
    plan: dict[str, Box] = {}
    size = 0
    for index in range(first, last + 1):
        level = TIERS[index]
        ring = last - index
        if level == "720m" and not ring and right - left == 1:
            ring = 1
        plan[level] = (
            max(0, top - ring),
            left - ring,
            min(store.truth.height, bottom + ring),
            right + ring,
        )
        factor = scales["intermediate" if level == "720m" else level]
        size += (bottom - top + 2 * ring) * (right - left + 2 * ring) * factor**2
    if size >= 2**31:
        raise ValueError("Packed drainage exceeds signed pixel identifiers")
    worker_budget(256 * size + 2**29, cap=1, memory_fraction=0.5)
    pending = plan.copy()
    try:
        for level, bounds in plan.items():
            del pending[level]
            if prior is None:
                reserved = tuple(pending.values())
                target = box if not pending and bounds != box else None
                if preview is None:
                    prior = InlandPair.build_intermediate(
                        store,
                        bounds,
                        None,
                        reserved=reserved,
                        target_720m=target,
                        terrain_720m=generator,
                    )
                else:
                    prior = InlandPair.adopt_intermediate(
                        store,
                        preview,
                        bounds,
                        None,
                        repair=True,
                        reserved=reserved,
                        target_720m=target,
                    )
            elif level == "90m":
                prior = InlandPair.build_surface(
                    store, prior.revision, crop=bounds, core=pending.get("30m"), td=td
                )
            else:
                prior = InlandPair.extend_spline(store, prior.revision, bounds, repair=True, td=td)
    except InlandRejectionError as error:
        error.report["requested_tier"] = tier
        error.report["requested_candidate"] = _terrain_descendants(
            store, error, pending, scales, td
        )
        error.report["accepted_parent"] = prior.revision if prior is not None else None
        raise
    assert prior is not None
    return prior


@dataclass(frozen=True)
class InlandPair:
    """An explicit pin within one global revision, not a replacement for global coverage."""

    revision: str
    preview: str
    report: dict[str, Any]
    tiers: dict[str, InlandFields]

    @classmethod
    def build_intermediate(
        cls,
        store: TerrainPyramid,
        box: Box,
        split: int | None,
        *,
        reserved: tuple[Box, ...] = (),
        target_720m: Box | None = None,
        terrain_720m: str = DEFAULT_TERRAIN_720M,
    ) -> InlandPair:
        """Build 720m from the pinned truth alone without publishing a terrain preview."""
        valleys = Terrain720m(terrain_720m) is Terrain720m.VALLEYS
        north, west, south, east = box
        truth = store.truth
        halo = 10
        if split is not None and not west < split < east:
            raise ValueError("Expected two adjacent intermediate tiles")
        ratio = TerrainPreview(store).scales["intermediate"]
        samples = (south - north + 2 * halo) * (east - west + 2 * halo) * ratio**2
        worker_budget(128 * samples + 2**29, cap=1, memory_fraction=0.5)
        outer = truth.metres(globe_support(truth.values, box, halo))
        relief = _relief(store, box, outer[halo:-halo, halo:-halo], ratio)
        generation = {}
        if valleys:
            eroded = native_landscape.landscape(store, box, ratio)
            support = outer[halo - 1 : 1 - halo, halo - 1 : 1 - halo].copy()
            bodies = globe_support(store.water.bodies, box, 1)
            lakes = (bodies < 0) & (bodies != OCEAN)
            support[bodies == OCEAN] = store.meta["sea_level_m"]
            support[lakes] = store.water.lake_levels_m[-bodies[lakes] - 1]
            if (bodies[1:-1, 1:-1] < 0).any():
                raw = eroded
            else:
                weights = row_weights(north, south - north, truth.height, ratio)
                raw = native_landscape.settle_dry_basins(
                    eroded, support, weights, (north, truth.height)
                )
            generation = native_landscape.recipe(store)
            generation.update(eroded=_digest(eroded), settling=adjustment(eroded, raw, relief))
        else:
            weights = support_weights(north - halo, len(outer), truth.height, ratio)
            raw = NativeSpline.fit(outer, weights).render(
                halo, halo, south - north + halo, east - west + halo
            )
        report, products, cost = _fit_parent(
            store,
            box,
            split,
            store.revision,
            raw,
            relief,
            base=outer[halo:-halo, halo:-halo],
            reserved=reserved,
            target_720m=target_720m,
        )
        if valleys:
            cost.update(generation)
        else:
            cost.update(generator="native-spline-v1", halo=halo)
        report["tiers"]["720m"]["terrain_cost"] = cost
        return cls._commit(store, None, store.revision, report, products)

    @classmethod
    def adopt_intermediate(
        cls,
        store: TerrainPyramid,
        preview_revision: str,
        box: Box,
        split: int | None,
        ground: np.ndarray | None = None,
        *,
        correction_m: np.ndarray | None = None,
        repair: bool = False,
        reserved: tuple[Box, ...] = (),
        target_720m: Box | None = None,
    ) -> InlandPair:
        """Use native 720m candidates by default; explicit ground selects the 90m donor recipe."""
        preview = _preview(store, preview_revision)
        if repair and (ground is not None or correction_m is not None):
            raise ValueError("Automatic repair requires an uncorrected native candidate")
        if ground is None:
            north, west, south, east = box
            ratio = preview.scales["intermediate"]
            truth = store.truth
            raw = _read_coverage(preview, "intermediate", box)
            root = truth.metres(truth.values[north:south, west:east])
            weights = row_weights(north, len(root), truth.height, ratio)
            if not np.allclose(
                parent_means(raw, weights), root, atol=PARENT_MEAN_TOLERANCE_M, rtol=0
            ):
                raise ValueError("Uncorrected candidate does not reproduce its parent means")
            relief = _relief(store, box, root, ratio)
            if repair:
                audit, fields_by_tier, cost = _fit_parent(
                    store,
                    box,
                    split,
                    preview_revision,
                    raw,
                    relief,
                    base=root,
                    reserved=reserved,
                    target_720m=target_720m,
                )
                audit["tiers"]["720m"]["terrain_cost"] = cost
                return cls._publish(preview, preview_revision, audit, fields_by_tier)
            candidate, cost = _adjust_candidate(raw, correction_m, relief)
            budget = cost["adjustment"]
        else:
            if correction_m is not None:
                raise ValueError("Cannot combine a donor surface and a native correction")
            candidate = ground.copy()
            cost = _terrain_cost(preview, box, split, candidate)
            budget = cost["relative_to_short"]
        products: dict[str, InlandFields] = {}
        report = review_inland(
            store,
            box,
            split,
            candidate,
            products=products,
            reserved=reserved,
            target_720m=target_720m,
        )
        record = report["tiers"]["720m"]
        record["terrain_cost"] = cost
        if budget["tier"] != "normal":
            record["failures"].append("terrain_adjustment")
        return cls._publish(preview, preview_revision, report, products)

    @classmethod
    def preflight(
        cls, store: TerrainPyramid, parent: str, crop: Box, *, core: Box | None = None
    ) -> dict[str, Any]:
        """Check planned transition and core footprints before generating any child."""
        prior = cls.open(store, parent)
        if "30m" in prior.tiers:
            raise ValueError("Expected only parent tiers for a crop preflight")
        surface = prior.tiers.get("90m")
        report = review_inland(
            store,
            tuple(prior.report["box"]),
            prior.report["split"],
            prior.tiers["720m"].elevation_m,
            surface.elevation_m if surface is not None else None,
            surface_box=prior.report.get("surface_box"),
            audit_box=crop,
            audit_core=core,
            reserved=prior.reserved,
            target_720m=prior.report.get("target_720m"),
        )
        for tier, record in report["tiers"].items():
            expected = prior.report["tiers"][tier]
            if any(record[key] != expected[key] for key in ("ground", "receiver", "discharge_m3s")):
                raise ValueError("Parent terrain or drainage changed during crop preflight")
        report["previous_pair"] = parent
        report["audit_box"] = crop
        if core is not None:
            report["audit_core"] = core
        return report

    @property
    def reserved(self) -> tuple[Box, ...]:
        return tuple(tuple(bounds) for bounds in self.report.get("reserved", ()))

    @classmethod
    def build_surface(
        cls,
        store: TerrainPyramid,
        parent: str,
        *,
        crop: Box | None = None,
        core: Box | None = None,
        td: NativeTD | None = None,
    ) -> InlandPair:
        """Subdivide verified terrain and recompute water from the proposed child surface."""
        prior = cls.open(store, parent)
        if set(prior.tiers) != {"720m"}:
            raise ValueError("Expected an intermediate pair without finer coverage")
        preview = _preview(store, prior.preview) if prior.preview != store.revision else None
        scales = (preview or TerrainPreview(store)).scales
        box: Box = tuple(prior.report["box"])
        middle = prior.tiers["720m"].elevation_m
        if crop is not None:
            _interior_tiles(box, prior.report["split"], crop)
        if core is not None:
            _interior_tiles(crop or box, prior.report["split"], core)
        raw, base, ratio, _ = _subdivide(store, middle, box, crop or box, "90m", scales)
        generation: dict[str, Any] = {"generator": "native-spline-v1"}
        if td and "90m" in td.levels:
            raw, generation = td.generate(
                store, "90m", crop or box, scales["90m"], base, raw, ratio
            )
        report, products, cost = _fit_parent(
            store,
            box,
            prior.report["split"],
            parent,
            raw,
            _relief(store, crop or box, base, ratio),
            base=base,
            middle=middle,
            surface_box=crop,
            reserved=prior.reserved,
            core=core,
            target_720m=prior.report.get("target_720m"),
        )
        cls._check_parents(prior, report)
        cost.update(generation, support_box=box)
        report["tiers"]["90m"]["terrain_cost"] = cost
        return cls._commit(store, preview, prior.preview, report, products)

    @classmethod
    def extend_surface(cls, store: TerrainPyramid, parent: str, surface: np.ndarray) -> InlandPair:
        """Reopen a verified intermediate pair and add only a passing 90m surface."""
        prior = cls.open(store, parent)
        if set(prior.tiers) != {"720m"}:
            raise ValueError("Expected an intermediate pair without finer coverage")
        preview = _preview(store, prior.preview)
        box: Box = tuple(prior.report["box"])
        split = prior.report["split"]
        middle = prior.tiers["720m"].elevation_m
        candidate = surface.copy()
        cost = _terrain_cost(preview, box, split, middle, candidate)
        products: dict[str, InlandFields] = {}
        report = review_inland(
            store,
            box,
            split,
            middle,
            candidate,
            products=products,
            reserved=prior.reserved,
            target_720m=prior.report.get("target_720m"),
        )
        report["tiers"]["720m"]["terrain_cost"] = prior.report["tiers"]["720m"]["terrain_cost"]
        if _encode(report["tiers"]["720m"]) != _encode(prior.report["tiers"]["720m"]):
            raise ValueError("Intermediate terrain or drainage changed during replay")
        report["previous_pair"] = parent
        record = report["tiers"]["90m"]
        record["terrain_cost"] = cost
        if cost["relative_to_short"]["tier"] != "normal":
            record["failures"].append("terrain_adjustment")
        if cost["short_power_ratio"] is None or cost["short_power_ratio"] < 0.20:
            record["failures"].append("shortwave_loss")
        return cls._publish(preview, prior.preview, report, products)

    @classmethod
    def extend_spline(
        cls,
        store: TerrainPyramid,
        parent: str,
        crop: Box,
        *,
        correction_m: np.ndarray | None = None,
        repair: bool = False,
        td: NativeTD | None = None,
    ) -> InlandPair:
        """Regenerate the baseline, bound optional terrain edits and recompute all water."""
        if repair and correction_m is not None:
            raise ValueError("Cannot combine manual and automatic repair")
        prior = cls.open(store, parent)
        if set(prior.tiers) != {"720m", "90m"}:
            raise ValueError("Expected a verified 90m pair without finer coverage")
        preview = _preview(store, prior.preview) if prior.preview != store.revision else None
        scales = (preview or TerrainPreview(store)).scales
        box: Box = tuple(prior.report["box"])
        split = prior.report["split"]
        coverage: Box = tuple(prior.report.get("surface_box", box))
        _interior_tiles(coverage, split, crop)
        surface = prior.tiers["90m"].elevation_m
        spline, base, ratio, halo = _subdivide(store, surface, coverage, crop, "30m", scales)
        source: dict[str, Any] = {"recipe": "native-spline-v1", "halo": halo}
        candidate = spline
        generation: dict[str, Any] = {"generator": "native-spline-v1"}
        if td and "30m" in td.levels:
            if not repair:
                raise ValueError("TD requires automatic terrain and water review")
            candidate, generation = td.generate(
                store, "30m", crop, scales["30m"], base, spline, ratio
            )
        if correction_m is not None or repair:
            relief = _relief(store, crop, base, ratio)
        if correction_m is not None:
            if correction_m.shape != spline.shape or correction_m.dtype != np.dtype("<f4"):
                raise ValueError("Expected a native float32 spline correction")
            delta = correction_m.copy()
            candidate = spline + delta
            source.update(
                recipe="corrected-native-spline-v1",
                baseline=_digest(spline),
                correction=_digest(delta),
                adjustment=adjustment(spline, candidate, relief),
            )
        products: dict[str, InlandFields] = {}
        middle = prior.tiers["720m"].elevation_m
        if repair:
            report, products, cost = _repair_candidate(
                store,
                box,
                split,
                parent,
                candidate,
                relief,
                base=base,
                middle=middle,
                surface=surface,
                surface_box=prior.report.get("surface_box"),
                crop=crop,
                reserved=prior.reserved,
                target_720m=prior.report.get("target_720m"),
            )
            source.update(cost, **generation)
        else:
            report = review_inland(
                store,
                box,
                split,
                middle,
                surface,
                surface_box=prior.report.get("surface_box"),
                fine=(crop, candidate),
                reserved=prior.reserved,
                target_720m=prior.report.get("target_720m"),
                products=products,
            )
        cls._check_parents(prior, report)
        record = report["tiers"]["30m"]
        record["source"] = source
        if correction_m is not None and source["adjustment"]["tier"] != "normal":
            record["failures"].append("terrain_adjustment")
        return cls._commit(store, preview, prior.preview, report, products)

    @staticmethod
    def _check_parents(prior: InlandPair, report: dict[str, Any]) -> None:
        coastal = prior.report["schema"] == "coastal-water-review-v1"
        if prior.report["schema"] == LAKE_REVIEW:
            if _encode(prior.report["lake"]) != _encode(report["lake"]):
                raise ValueError("Parent lake budget changed during finer replay")
            for name in prior.tiers:
                if _encode(prior.report["tiers"][name]) != _encode(report["tiers"][name]):
                    raise ValueError("Parent lake coverage changed during finer replay")
        if coastal and any(
            prior.report.get(key) != report.get(key) for key in ("marine_access", "mouths")
        ):
            raise ValueError("Parent marine access changed during finer replay")
        for tier in prior.tiers:
            record = report["tiers"][tier]
            expected = prior.report["tiers"][tier]
            if coastal and any(
                record.get(key) != expected.get(key)
                for key in ("mouth_cells_yx", "secondary_contacts_yx")
            ):
                raise ValueError("Parent marine contacts changed during finer replay")
            for key in ("ground", "receiver", "discharge_m3s", "season"):
                if _encode(record[key]) != _encode(expected[key]):
                    raise ValueError("Parent terrain or drainage changed during finer replay")
            if "terrain_cost" in expected:
                record["terrain_cost"] = expected["terrain_cost"]
        report["previous_pair"] = prior.revision

    @classmethod
    def join_adjacent(cls, store: TerrainPyramid, existing: str, addition: str) -> InlandPair:
        """Recompute one rectangular drainage from pinned sibling cores in spatial order."""
        return cls._join(store, (existing, addition), separated=False)

    @classmethod
    def join_separated(cls, store: TerrainPyramid, revisions: tuple[str, ...]) -> InlandPair:
        """Solve separated fine rectangles together, leaving their gaps at parent resolution."""
        if len(revisions) < 2 or len(set(revisions)) != len(revisions):
            raise ValueError("Expected distinct separated cores")
        return cls._join(store, revisions, separated=True)

    @classmethod
    def join_cores(cls, store: TerrainPyramid, revisions: tuple[str, ...]) -> InlandPair:
        """Replay pinned cores, including earlier joins, in canonical spatial order."""
        if len(revisions) < 2 or len(set(revisions)) != len(revisions):
            raise ValueError("Expected at least two distinct verified versions")
        return cls._join(store, revisions, separated=None)

    @classmethod
    def _join(
        cls, store: TerrainPyramid, revisions: tuple[str, ...], *, separated: bool | None
    ) -> InlandPair:
        pending = list(revisions)
        siblings: list[InlandPair] = []
        while pending:
            if len(pending) + len(siblings) > TRACE_BITS:
                raise ValueError("Too many core registrations for a single water trace")
            item = cls.open(store, pending.pop())
            source = item.report["tiers"].get("30m", {}).get("source", {})
            if separated is None and item.report["schema"] == LAKE_REVIEW:
                source = item.report.get("lake_join", {})
            if separated is None and source.get("recipe") in (
                "adjacent-cores-v1",
                "separated-cores-v1",
                "lake-rectangles-v1",
            ):
                if len(source["pairs"]) < 2:
                    raise ValueError("Invalid core ancestry")
                pending.extend(source["pairs"])
            else:
                siblings.append(item)
        if separated is None and any(item.report["schema"] == LAKE_REVIEW for item in siblings):
            return cls._join_lake(store, siblings)
        parent = siblings[0].report.get("previous_pair")
        if not parent or any(
            item.report.get("previous_pair") != parent or not item.report["fine_box"]
            for item in siblings
        ):
            raise ValueError("Expected verified 30m cores with the same parent")
        prior = cls.open(store, parent)
        if set(prior.tiers) != {"720m", "90m"} or any(
            item.preview != prior.preview for item in siblings
        ):
            raise ValueError("Different preview or parent tiers")
        preview = _preview(store, prior.preview) if prior.preview != store.revision else None
        siblings.sort(key=lambda item: item.report["fine_box"])
        boxes = tuple(
            tuple(box)
            for item in siblings
            for box in item.report.get("protected_boxes", [item.report["fine_box"]])
        )
        fields_m = [item.tiers["30m"].elevation_m for item in siblings]
        worker_budget(sum(grid.nbytes for grid in fields_m) + 2**29, cap=1, memory_fraction=0.5)
        regions = [
            (tuple(item.report["fine_box"]), item.tiers["30m"].elevation_m) for item in siblings
        ]
        if separated is not True:
            regions = _assemble_cores(regions, siblings[0].report["tiers"]["30m"]["factor"])
            if separated is False and len(regions) != 1:
                raise ValueError("Cores must share a full edge without a gap or overlap")
            separated = len(regions) > 1
        products: dict[str, InlandFields] = {}
        report = review_inland(
            store,
            tuple(prior.report["box"]),
            prior.report["split"],
            prior.tiers["720m"].elevation_m,
            prior.tiers["90m"].elevation_m,
            surface_box=prior.report.get("surface_box"),
            fine=regions[0],
            peers=tuple(regions[1:]),
            protected_boxes=boxes,
            reserved=prior.reserved,
            target_720m=prior.report.get("target_720m"),
            products=products,
        )
        cls._check_parents(prior, report)
        report["protected_boxes"] = boxes
        report["tiers"]["30m"]["source"] = {
            "recipe": "separated-cores-v1" if separated else "adjacent-cores-v1",
            "pairs": [item.revision for item in siblings],
        }
        return cls._commit(store, preview, prior.preview, report, products)

    def _shore_generator(self) -> Terrain720m:
        name = self.report["tiers"]["720m"]["terrain_cost"].get("generator")
        if name is None or name == "native-spline-v1":
            return Terrain720m.SPLINE
        if name == native_landscape.GENERATOR:
            return Terrain720m.VALLEYS
        raise ValueError(f"Unsupported shore terrain generator: {name}")

    @classmethod
    def _join_lake(cls, store: TerrainPyramid, pieces: list[InlandPair]) -> InlandPair:
        from .coastal_review import CoastalBuild

        pieces.sort(key=lambda item: item.report["box"])
        first = pieces[0]
        if any(
            item.report["schema"] != LAKE_REVIEW
            or item.tiers.keys() != first.tiers.keys()
            or item.report["lake"]["code"] != first.report["lake"]["code"]
            for item in pieces
        ):
            raise ValueError("Expected matching tiers on the same registered lake")
        generator = first._shore_generator()
        if any(item._shore_generator() != generator for item in pieces[1:]):
            raise ValueError("Lake rectangles must share the same 720m terrain generator")
        samples = sum(field.elevation_m.size for item in pieces for field in item.tiers.values())
        if samples + store.water.receiver.size >= 2**31:
            raise ValueError("Lake graph exceeds signed pixel identifiers")
        worker_budget(8 * samples + 2**29, cap=1, memory_fraction=0.5)
        stack = []
        for tier in first.tiers:
            factor = first.report["tiers"][tier]["factor"]
            regions = _assemble_cores(
                [(tuple(item.report["box"]), item.tiers[tier].elevation_m) for item in pieces],
                factor,
            )
            if len(regions) != 1:
                raise ValueError("Lake rectangles must cover one complete rectangle")
            box, field = regions[0]
            stack.append(field)
        products: dict[str, InlandFields] = {}
        build = CoastalBuild(store.directory, first.report["tiers"])
        if generator is Terrain720m.VALLEYS:
            factor = first.report["tiers"]["720m"]["factor"]
            build.intermediate_m = native_landscape.landscape(store, box, factor)
        report = review_lake(store, box, tuple(stack), products, build)
        if generator is Terrain720m.VALLEYS:
            report["tiers"]["720m"]["terrain_cost"].update(native_landscape.recipe(store))
        for tier, product in products.items():
            ground = product.elevation_m
            mask = (product.receiver[-ground.size :] < 0).reshape(ground.shape)
            for item in pieces:
                verify_lake_piece(mask, box, tuple(item.report["box"]), item.report["tiers"][tier])
        report["lake_join"] = {
            "recipe": "lake-rectangles-v1",
            "pairs": [item.revision for item in pieces],
        }
        return cls._commit(store, None, store.revision, report, products)

    @classmethod
    def adopt(
        cls,
        store: TerrainPyramid,
        preview_revision: str,
        box: Box,
        split: int,
        *,
        fine_box: Box | None = None,
    ) -> InlandPair:
        """Read the original model output, never an edited surface or a caller-supplied verdict."""
        preview = _preview(store, preview_revision)
        products: dict[str, InlandFields] = {}
        fine = None
        if fine_box is not None:
            _interior_tiles(box, split, fine_box)
            fine = (fine_box, _read_coverage(preview, "30m", fine_box))
        report = review_inland(
            store,
            box,
            split,
            _read_coverage(preview, "intermediate", box),
            _read_coverage(preview, "90m", box),
            fine=fine,
            products=products,
        )
        return cls._publish(preview, preview_revision, report, products)

    @classmethod
    def build_coast(
        cls,
        store: TerrainPyramid,
        box: Box,
        tier: str,
        *,
        prior: InlandPair | None = None,
        terrain_720m: str | None = None,
    ) -> InlandPair:
        """Generate and replay an aligned shore stack without publishing partial water."""
        return cls._build_shore(
            store, box, tier, prior=prior, lake=False, terrain_720m=terrain_720m
        )

    @classmethod
    def _build_shore(
        cls,
        store: TerrainPyramid,
        box: Box,
        tier: str,
        *,
        lake: bool,
        prior: InlandPair | None = None,
        terrain_720m: str | None = None,
    ) -> InlandPair:
        from .coastal_review import CoastalBuild, coastal_surfaces, review_coast
        from .native_water import LakeRoutingError, MarineRoutingError

        if prior is not None and terrain_720m is not None:
            raise ValueError("Omit --terrain-720m with a pinned parent")
        count = TIERS.index(tier)
        schema = LAKE_REVIEW if lake else "coastal-water-review-v1"
        if not count or (
            prior is not None
            and (
                prior.report["root"] != store.revision
                or prior.report["schema"] != schema
                or tuple(prior.report["box"]) != box
                or len(prior.tiers) >= count
            )
        ):
            raise ValueError("Expected a coarser coastal parent on the same root rectangle")
        previous = (
            tuple(prior.tiers[key].elevation_m for key in TIERS[1 : 1 + len(prior.tiers)])
            if prior
            else ()
        )
        margin = prior.report["margin"] if prior and not lake else 8
        padding = prior.report["padding"] if prior and not lake else 4
        parent = prior.revision if prior else store.revision
        products: dict[str, InlandFields] = {}
        with TemporaryDirectory(dir=store.directory) as temporary:
            build = CoastalBuild(Path(temporary), prior.report["tiers"] if prior else {})
            generator = prior._shore_generator() if prior else DEFAULT_TERRAIN_720M
            if terrain_720m is not None:
                generator = Terrain720m(terrain_720m)
            valleys = generator is Terrain720m.VALLEYS
            if valleys:
                factor = TerrainPreview(store).scales["intermediate"]
                build.intermediate_m = native_landscape.landscape(store, box, factor)
            candidates = list(previous)
            costs = {}
            for index, (base, ground, weights, _) in enumerate(
                coastal_surfaces(store, box, count, previous, intermediate_m=build.intermediate_m)
            ):
                if index < len(previous):
                    continue
                path = Path(temporary) / f"{index}.npy"
                np.save(path, base, allow_pickle=False)
                candidates.append(np.load(path, allow_pickle=False))
                costs[TIERS[index + 1]] = adjustment(
                    base, candidates[-1], _relief(store, box, ground, weights.shape[1])
                )
            try:
                if lake:
                    report = review_lake(store, box, tuple(candidates), products, build)
                else:
                    report = review_coast(
                        store,
                        box,
                        tuple(candidates),
                        margin=margin,
                        padding=padding,
                        products=products,
                        build=build,
                    )
            except (
                LakeRoutingError,
                MarineRoutingError,
                UnsupportedFootprintError,
                ParentMeanError,
            ) as error:
                if len(products) < len(previous):
                    raise ValueError("Verified shore parent failed replay") from error
                failed = TIERS[len(products) + 1]
                failure = "lake_replay" if lake else "coastal_replay"
                if isinstance(error, UnsupportedFootprintError):
                    failure = "unsupported_footprint"
                elif isinstance(error, ParentMeanError):
                    failure = "parent_mean"
                report = {
                    "root": store.revision,
                    "box": box,
                    "reason": str(error),
                    "tiers": {failed: {"failures": [failure]}},
                }
            else:
                if valleys:
                    report["tiers"]["720m"]["terrain_cost"].update(native_landscape.recipe(store))
                if prior is not None:
                    if len(products) < len(previous):
                        raise ValueError("Verified shore parent failed replay")
                    cls._check_parents(prior, report)
                if len(products) == count:
                    return cls._commit(store, None, store.revision, report, products)
                failed = next(level for level, item in report["tiers"].items() if item["failures"])
            attempts = []
            for index in range(len(previous), count):
                level = TIERS[index + 1]
                field = candidates[index]
                attempt = {
                    "stage": "retained_unverified",
                    "tier": level,
                    "ground": _digest(field),
                    "adjustment": costs[level],
                    "trials": build.attempts.get(level, []),
                    "changed_pixels": 0,
                    "failures": report["tiers"]
                    .get(level, {})
                    .get("failures", [] if index < len(products) else ["ancestor_rejected"]),
                    "reason": report.get("reason"),
                }
                attempts.append(attempt)
                parent = _retain_unverified(store, field, box, parent, level, [attempt])
            report.update(
                requested_candidate=parent,
                requested_tier=tier,
                accepted_parent=prior.revision if prior else None,
                attempts=attempts,
            )
            raise InlandRejectionError(report, failed)

    @classmethod
    def adopt_coast(
        cls,
        store: TerrainPyramid,
        box: Box,
        candidates: tuple[np.ndarray, ...],
        *,
        margin: int,
        padding: int,
    ) -> InlandPair:
        """Rebuild a complete coastal stack without accepting any supplied water fields."""
        from .coastal_review import review_coast

        products: dict[str, InlandFields] = {}
        report = review_coast(
            store,
            box,
            tuple(field.copy() for field in candidates),
            margin=margin,
            padding=padding,
            products=products,
        )
        return cls._commit(store, None, store.revision, report, products)

    @classmethod
    def _publish(
        cls,
        preview: TerrainPreview,
        preview_revision: str,
        report: dict[str, Any],
        products: dict[str, InlandFields],
    ) -> InlandPair:
        return cls._commit(preview.store, preview, preview_revision, report, products)

    @classmethod
    def _commit(
        cls,
        store: TerrainPyramid,
        preview: TerrainPreview | None,
        preview_revision: str,
        report: dict[str, Any],
        products: dict[str, InlandFields],
    ) -> InlandPair:
        for tier, record in report["tiers"].items():
            if tier not in products or record["failures"]:
                raise InlandRejectionError(report, tier)
        schema = PAIR_SCHEMAS[report["schema"]]
        payload = _encode({"schema": schema, "preview": preview_revision, "report": report})
        revision = hashlib.sha256(payload).hexdigest()
        directory = store.directory / "pairs"
        directory.mkdir(exist_ok=True)
        target = directory / revision
        with TemporaryDirectory(dir=directory) as temporary:
            staged = Path(temporary) / "pair"
            staged.mkdir()
            for tier, product in products.items():
                for field in fields(product):
                    path = staged / f"{tier}-{field.name}.npy"
                    np.save(path, getattr(product, field.name), allow_pickle=False)
            (staged / "manifest.json").write_bytes(payload)
            cls._read(store, staged, revision)
            current = (store.directory.parent / "current").read_text(encoding="utf-8").strip()
            if preview is not None:
                index = json.loads((preview.directory / "index.json").read_bytes())
                if index != {"parent": current, "revision": preview_revision}:
                    raise ValueError("Stale joint inputs")
            inputs = store.meta["inputs"]
            if current != store.revision or _sources(store.planet, inputs) != inputs:
                raise ValueError("Stale joint inputs")
            if not target.exists():
                staged.rename(target)
        return cls.open(store, revision)

    @classmethod
    def open(cls, store: TerrainPyramid, revision: str) -> InlandPair:
        if not re.fullmatch("[0-9a-f]{64}", revision):
            raise ValueError("Expected a pinned inland pair")
        return cls._read(store, store.directory / "pairs" / revision, revision)

    @classmethod
    def _read(cls, store: TerrainPyramid, directory: Path, revision: str) -> InlandPair:
        payload = (directory / "manifest.json").read_bytes()
        if hashlib.sha256(payload).hexdigest() != revision:
            raise ValueError("Corrupt inland pair")
        manifest = json.loads(payload)
        report = manifest["report"]
        separated = report.get("fine_boxes")
        if separated and (report["fine_box"] is not None or len(separated) < 2):
            raise ValueError("Ambiguous native coverage")
        expected: tuple[str, ...] = (
            TIERS[1:] if report["fine_box"] is not None or separated else TIERS[1:3]
        )
        lake = report["schema"] == LAKE_REVIEW
        if report["schema"] not in PAIR_SCHEMAS:
            raise ValueError("Incomplete or stale inland pair")
        coastal = report["schema"] == "coastal-water-review-v1" or lake
        if set(report["tiers"]) == {"720m"} and report["fine_box"] is None and not separated:
            expected = ("720m",)
        if expected == ("720m",) and not coastal:
            cost = report["tiers"]["720m"]["terrain_cost"]
            budget = {
                "native-shortwave-v1": "relative_to_short",
                "native-candidate-v1": "adjustment",
            }.get(cost["recipe"])
            if budget is None or cost[budget]["tier"] != "normal":
                raise ValueError("Unverified intermediate terrain")
        if coastal and (
            manifest["preview"] != store.revision
            or separated
            or ("30m" in expected and report["fine_box"] != report["box"])
        ):
            raise ValueError("Incomplete shore stack")
        if (
            manifest["schema"] != PAIR_SCHEMAS[report["schema"]]
            or report["root"] != store.revision
            or set(report["tiers"]) != set(expected)
        ):
            raise ValueError("Incomplete or stale inland pair")
        products = {}
        for tier in expected:
            record = report["tiers"][tier]
            if coastal and record["terrain_cost"]["tier"] != "normal":
                raise ValueError("Unverified coastal terrain")
            if record["failures"] or not record["season"]:
                raise ValueError("Unverified inland pair")
            product = InlandFields(
                *(
                    np.load(
                        directory / f"{tier}-{field.name}.npy", mmap_mode="r", allow_pickle=False
                    )
                    for field in fields(InlandFields)
                )
            )
            shape = tuple(record["grids"][-1]["shape"])
            if tier == "30m" and separated:
                north, west = report["box"][:2]
                factor = record["factor"]
                packed_size = 0
                for bounds, grid in zip(separated, record["grids"][-len(separated) :], strict=True):
                    top, left, bottom, right = bounds
                    rows, cols = (bottom - top) * factor, (right - left) * factor
                    if (grid["top"], grid["left"], grid["factor"], grid["shape"]) != (
                        top - north,
                        left - west,
                        factor,
                        [rows, cols],
                    ):
                        raise ValueError("Invalid separated ground descriptor")
                    packed_size += rows * cols
                shape = (packed_size,)
            count = sum(grid["shape"][0] * grid["shape"][1] for grid in record["grids"])
            for array, dtype, size, digest in (
                (product.elevation_m, "<f4", shape, record["ground"]),
                (product.receiver, "<i4", (count,), record["receiver"]),
                (product.discharge_m3s, "<f8", (count,), record["discharge_m3s"]),
                (product.active_months, "u1", (count,), record["season"]["active_months_sha256"]),
            ):
                if (
                    array.shape != size
                    or array.dtype != np.dtype(dtype)
                    or _digest(array) != digest
                ):
                    raise ValueError(f"Corrupt joint {tier} asset")
            if lake:
                code = report["lake"]["code"]
                mask = product.receiver[-product.elevation_m.size :] < 0
                if (
                    not -len(store.water.lake_levels_m) <= code < 0
                    or report["lake"]["identity"] != f"lake/{-code}"
                    or report["lake"]["level_m"] != store.water.lake_levels_m[-code - 1]
                    or report["lake"]["outlet"] != store.water.lake_outlets[-code - 1]
                    or not mask.any()
                    or _digest(mask) != record["lake_mask"]
                ):
                    raise ValueError("Corrupt lake registration")
            products[tier] = product
        return cls(revision, manifest["preview"], report, products)
