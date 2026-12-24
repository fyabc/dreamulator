"""Seeded, area-neutral bends shared by both plates of each spherical contact."""

from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np
from scipy.optimize import brentq

from .contact_repair import ContactObstructionError, repair_contact
from .plate_deflections import DEFLECTIONS
from .plate_rings import _check_simple, _projection, contact_rings, plate_ring_mesh
from .plate_transport import _unit

if TYPE_CHECKING:
    from .plate_fan import PlateFan
    from .terrane import MaterialMesh

_Loop = list[tuple[int, int]]


def _subdivide(
    first: np.ndarray, last: np.ndarray, radius_km: float, rng: np.random.Generator
) -> list[np.ndarray]:
    angle = 2 * np.arcsin(np.linalg.norm(last - first) / 2)
    scale = min(max(DEFLECTIONS), round(np.log2(radius_km * angle)))
    if scale < min(DEFLECTIONS):
        return []
    height = angle * rng.choice(DEFLECTIONS[scale]) * rng.choice([-1, 1])
    centre = _unit(first + last) * np.cos(height) + _unit(np.cross(first, last)) * np.sin(height)
    left = _subdivide(first, centre, radius_km, rng)
    right = _subdivide(centre, last, radius_km, rng)
    return [*left, centre, *right]


def _balanced_arc(ends: np.ndarray, radius_km: float, rng: np.random.Generator) -> np.ndarray:
    first, last = ends
    middle = _subdivide(first, last, radius_km, rng)
    if not middle:
        return ends
    path = np.vstack((first, *middle, last))
    normal = _unit(np.cross(first, last))
    steps = 2 * radius_km * np.arcsin(np.linalg.norm(np.diff(path, axis=0), axis=1) / 2)
    along = np.cumsum(steps)
    force = np.sin(np.pi * along[:-1] / along[-1])[:, None] * normal

    def area(amount: float) -> float:
        path[1:-1] = _unit(middle + amount * force)
        start, stop = path[1:-1], path[2:]
        above = np.cross(start - first, stop - first) @ first
        below = ((start + first) * (stop + first)).sum(axis=1)
        return float((2 * np.arctan2(above, below)).sum())

    if area(-1) * area(1) > 0:
        return ends
    area(brentq(area, -1, 1, xtol=1e-14))
    return ends if np.max(abs(np.cross(first, last) @ path.T)) < 1e-12 else path


def _loops(fan: PlateFan) -> list[_Loop]:
    lookup = {}
    for slot, (first, last) in enumerate(fan.endpoints):
        lookup[first, last] = slot, 1
        lookup[last, first] = slot, -1
    return [
        [lookup[pair] for pair in zip(ring, np.roll(ring, -1), strict=True)]
        for ring in contact_rings(fan.endpoints, fan.owners)
    ]


def _return_path(loop: _Loop, slot: int, paths: list[np.ndarray]) -> np.ndarray:
    index = next(index for index, (key, _) in enumerate(loop) if key == slot)
    ordered = loop[index + 1 :] + loop[:index]
    arcs = [paths[key][::way] for key, way in ordered]
    points = np.vstack([arc[:-1] for arc in arcs] + [arcs[-1][-1:]])
    return np.asarray(points[:: loop[index][1]])


def _assemble(fan: PlateFan, paths: list[np.ndarray]) -> MaterialMesh:
    vertices = [fan.junctions]
    edges = []
    offset = len(fan.junctions)
    for arc, (start, stop) in zip(paths, fan.endpoints, strict=True):
        vertices.append(arc[1:-1])
        ids = np.r_[start, np.arange(offset, offset + len(arc) - 2), stop]
        offset += len(arc) - 2
        edges.append(np.column_stack((ids[:-1], ids[1:])))
    pairs = np.repeat(fan.owners, list(map(len, edges)), axis=0)
    rings = contact_rings(np.vstack(edges), pairs)
    mesh = plate_ring_mesh(np.vstack(vertices), rings)
    areas = np.bincount(mesh.plate, weights=mesh.partition().area_sr)
    if not np.allclose(areas, fan.area_sr, atol=1e-11, rtol=0):
        raise ArithmeticError("Curved contacts changed plate solid angles")
    return mesh


def curved_plates(fan: PlateFan, radius_km: float, seed: int) -> MaterialMesh:
    """Apply the PB2002 mixed-contact prior, repairing obstructed arcs in stable order."""
    if not np.isfinite(radius_km) or radius_km <= 0:
        raise ValueError("Expected a finite positive planet radius")
    paths = list(fan.junctions[fan.endpoints])
    loops = _loops(fan)
    blocked = {}
    for slot, pair in enumerate(fan.owners):
        rng = np.random.default_rng([seed, 0x42454E44, *map(int, pair)])
        original = paths[slot]
        proposal = _balanced_arc(original, radius_km, rng)
        if proposal is original:
            continue
        paths[slot] = proposal
        try:
            for owner in pair:
                ring = np.vstack([paths[key][::way][:-1] for key, way in loops[owner]])
                _check_simple(_projection(ring))
        except ValueError:
            blocked[slot] = proposal
            paths[slot] = original
    for slot, proposal in blocked.items():
        first, last = fan.owners[slot]
        left = _return_path(loops[first], slot, paths)
        right = _return_path(loops[last], slot, paths)
        for retry in range(3):
            try:
                paths[slot] = repair_contact(proposal, left, right).points
                break
            except ContactObstructionError:
                if retry < 2:
                    rng = np.random.default_rng(
                        [seed, 0x42454E44, int(first), int(last), retry + 1]
                    )
                    proposal = _balanced_arc(paths[slot], radius_km, rng)
    return _assemble(fan, paths)
