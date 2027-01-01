"""Integrate finite rifts and strike-slip faults from continuous contact intervals."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np
from scipy.spatial import cKDTree
from scipy.special import ndtr

from ._material_blocks import relief_blocks
from .noise_kernels import fbm_on_points
from .plate_transport import _unit
from .rift_sections import stretch_columns
from .tectonic_contacts import ContactKind, joined_sections

if TYPE_CHECKING:
    from collections.abc import Iterator

    from .display_raster import DisplayFields
    from .pipeline_types import TerrainPipelineConfig
    from .ridge_surface import RidgeSurface
    from .tectonic_contacts import ContactRegister


@dataclass(frozen=True)
class FaultBands:
    """Applied once at native resolution; the raster only replaces the interpolated part."""

    thinning: np.ndarray
    shoulder_m: np.ndarray
    basin_m: np.ndarray
    shear: np.ndarray


def _sections(contacts: ContactRegister) -> Iterator[np.ndarray]:
    kind = contacts.kind
    selected = np.flatnonzero((kind == ContactKind.RIFT) | (kind == ContactKind.TRANSFORM))
    if not len(selected):
        return
    breaks = (np.diff(selected) != 1) | (np.diff(contacts.parent_edge[selected]) != 0)
    breaks |= np.diff(kind[selected]) != 0
    breaks |= np.diff(np.sign(contacts.closing_cm_yr[selected])) != 0
    yield from np.split(selected, np.flatnonzero(breaks) + 1)


def rift_opening(contacts: ContactRegister, config: TerrainPipelineConfig) -> np.ndarray:
    """Vary effective rift maturity without changing integrated separation on any one reach."""
    opening = np.zeros(len(contacts.kind))
    if config.initial_boundary_age_my <= 0:
        return opening
    parts = [part for part in _sections(contacts) if contacts.kind[part[0]] == ContactKind.RIFT]
    if not parts:
        return opening
    ids = np.concatenate(parts)
    centres = _unit(contacts.arcs_xyz[ids].sum(axis=1))
    signal = np.zeros_like(opening)
    scale = max(config.rift_thinning_width_km, config.rift_valley_base_km)
    if scale > 0:
        first, north, east = centres.T
        noise = fbm_on_points(
            first, north, east, config.seed, 2, base_freq=config.radius_km / (4 * scale)
        )
        signal[ids] = np.tanh(4 * noise)
    opening[ids] = np.maximum(0, -contacts.closing_cm_yr[ids]) * 10 * config.initial_boundary_age_my
    for rows in joined_sections(contacts, parts, directed=False):
        weights = contacts.length_km[rows] * opening[rows]
        if weights.sum() > 0:
            mean = np.average(signal[rows], weights=weights)
            variation = (signal[rows] - mean) / (1 + abs(mean))
            opening[rows] *= 1 + config.advanced.rift_opening_variation * variation
    return opening


def shear_response(
    closing: float, sliding: float, config: TerrainPipelineConfig
) -> tuple[float, float]:
    """Preserve the calibrated pull-apart law; pure shear only amplifies existing relief."""
    velocity = np.hypot(sliding, closing)
    if not velocity or not sliding:
        return 0.0, 0.0
    fraction = abs(sliding) / velocity
    threshold = config.transform_leaky_threshold
    opening = max(0.0, threshold - fraction) if closing < 0 else 0.0
    strength = min(1.0, opening / max(threshold - 0.7, 1e-12))
    return -config.transform_leaky_basin_depth_m * strength, 0.5 * fraction


def fault_bands(
    contacts: ContactRegister,
    config: TerrainPipelineConfig,
    *,
    sites: np.ndarray | None = None,
    shape: tuple[int, ...] | None = None,
) -> FaultBands:
    """Convolve signed normal profiles with the exact along-strike Gaussian interval mass.

    Width and shoulder placement use the continental graben calibration. Finite extension
    is a quick-mode prior, not a measured crustal age. A Gaussian of four standard
    deviations bounds the numerical support; no block or nearest-segment ownership cut.
    """
    from .ridge_surface import _positions, _strip_pixels, _window

    if (sites is None) == (shape is None):
        raise ValueError("Expected either unit sample points or a global raster shape")
    tree = cKDTree(sites) if sites is not None else None
    count = len(sites) if sites is not None else int(np.prod(shape or ()))
    dtype = np.float64 if sites is not None else np.float32
    thinning, shoulder, basin, shear = np.zeros((4, count), dtype=dtype)
    support = np.zeros_like(thinning)
    radius = config.radius_km
    extension = rift_opening(contacts, config)
    for section in _sections(contacts):
        first, last = section[0], section[-1]
        left, right = contacts.arcs_xyz[[first, last], [0, 1]]
        middle = _unit(left + right)
        normal = contacts.toward_second_xyz[first]
        tangent = np.cross(normal, middle)
        weights = contacts.length_km[section]
        half = weights.sum() / 2
        closing = float(np.average(contacts.closing_cm_yr[section], weights=weights))
        sliding = float(np.average(contacts.sliding_cm_yr[section], weights=weights))
        rift = contacts.kind[first] == ContactKind.RIFT
        if rift:
            opening = float(np.average(extension[section], weights=weights))
            width = min(
                config.rift_valley_max_km,
                config.rift_valley_base_km + config.rift_valley_rate * opening,
            )
            shoulders = np.full((1, 2), config.rift_thinning_width_km)
            _, remaining = stretch_columns(shoulders, np.ones_like(shoulders), np.array([opening]))
            loss = 1 - remaining[0, 0]
            labels = contacts.probe_labels[section, 0]
            resistant = weights @ ((labels > 0).astype(float) + (labels == 1))
            sides = contacts.edge_plates[contacts.parent_edge[first]]
            second = (
                resistant[1] > resistant[0] if resistant[0] != resistant[1] else sides[1] < sides[0]
            )
            sign = 1 if second else -1
            flank = config.divergent_width_km
            foot = width + 0.6 * flank
            reach = max(4 * width, foot + 1.2 * flank)
        else:
            depth, gain = shear_response(closing, sliding, config)
            if not gain:
                continue
            width = config.transform_width_km
            reach = 4 * width
        if width <= 0:
            continue
        cap = min(np.pi, np.hypot(half + 4 * width, reach) / radius)
        if sites is not None and tree is not None:
            index = np.asarray(tree.query_ball_point(middle, 2 * np.sin(cap / 2)), dtype=int)
            points = sites[index]
        else:
            assert shape is not None
            index = _window(middle, cap, shape)
            if len(shape) == 3:
                index = _strip_pixels(index, shape[1], normal, -reach / radius, reach / radius)
            points = _positions(index, shape)
        along = radius * np.arctan2(points @ tangent, points @ middle)
        across = radius * np.arcsin(np.clip(points @ normal, -1, 1))
        active = (abs(along) < half + 4 * width) & (abs(across) < reach)
        index, along, across = index[active], along[active], across[active]
        mass = ndtr((along + half) / width) - ndtr((along - half) / width)
        profile = mass * np.exp(-0.5 * (across / width) ** 2)
        if rift:
            thinning[index] += loss * profile
            support[index] += profile
            if flank > 0:
                flank_profile = np.exp(-0.5 * ((sign * across - foot) / (0.3 * flank)) ** 2)
                shoulder[index] += loss * mass * flank_profile
        else:
            basin[index] += depth * profile
            shear[index] += gain * profile
    np.divide(thinning, support, out=thinning, where=support > 1)
    np.minimum(shoulder, 1, out=shoulder)
    shoulder *= 0.7 * config.divergent_depth_m
    np.maximum(basin, -config.transform_leaky_basin_depth_m, out=basin)
    np.minimum(shear, 0.5, out=shear)
    return FaultBands(thinning, shoulder, basin, shear)


@dataclass(frozen=True)
class FaultInputs:
    scale_m: np.ndarray
    noise_m: np.ndarray
    native_m: np.ndarray
    basin_fill_m: np.ndarray

    @classmethod
    def capture(cls, fields: dict[str, np.ndarray]) -> FaultInputs:
        noise = fields["detail_noise_m"] / fields["transform_factor"]
        native = fields["rift_profile_m"] + fields["shear_basin_m"]
        native += noise * (fields["transform_factor"] - 1)
        fill = fields["after_deposition_fill_m"] - fields["after_hillslope_diffusion_m"]
        return cls(fields["rift_scale_m"], noise, native, fill)

    def surface_change(self, nodes: np.ndarray, bary: np.ndarray, change: np.ndarray) -> np.ndarray:
        """Keep the spill surface until the reconstructed bedrock rises through it."""
        fill = self.basin_fill_m[nodes]
        buried = np.any(fill > 0, axis=1)
        if not buried.any():
            return change
        cover = fill[buried]
        residual = change[buried, None]
        exposed = np.where(cover > 0, np.maximum(residual - cover, 0), residual)
        result = change.copy()
        result[buried] = np.sum(bary[buried] * exposed, axis=1)
        return result

    def apply(
        self, surface: RidgeSurface, codes: np.ndarray, fields: DisplayFields, *, workers: int = 1
    ) -> dict[str, int]:
        """Replace only the native fault response, retaining platform and slope constraints."""
        from .display_raster import _encode_dem
        from .ridge_surface import _positions

        bands = fault_bands(surface.contacts, surface.config, shape=codes.shape)
        active = np.flatnonzero((bands.thinning > 0) | (bands.shear > 0) | (bands.shoulder_m > 0))
        linear = fields.c1.linear
        offset = fields.elevation_min_m
        step = (fields.elevation_max_m - offset) / 65535

        def evaluate(block: slice) -> int:
            pixel = active[block]
            faces, bary = linear.locate(_positions(pixel, codes.shape))
            nodes = linear.faces[faces]
            land = surface.state.owner[nodes] > 0
            target = (
                bands.shoulder_m[pixel, None] * land
                - bands.thinning[pixel, None] * self.scale_m[nodes]
            )
            target += bands.basin_m[pixel, None] + bands.shear[pixel, None] * self.noise_m[nodes]
            change = surface.seafloor.response(nodes, bary, target - self.native_m[nodes])
            change = self.surface_change(nodes, bary, change)
            original = codes.flat[pixel]
            result = _encode_dem(original * step + offset + change, fields)
            codes.flat[pixel] = result
            return int(np.count_nonzero(result != original))

        changed = sum(relief_blocks(len(active), workers, evaluate, size=65536))
        return {
            "pixels": changed,
            "rift_pixels": int(np.count_nonzero(bands.thinning)),
            "shear_pixels": int(np.count_nonzero(bands.shear)),
        }
