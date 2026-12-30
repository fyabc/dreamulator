"""Transfer finite spreading axes and active shear troughs onto the global elevation grid."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np
from scipy.fft import irfft, rfft
from scipy.ndimage import map_coordinates
from scipy.sparse import coo_matrix
from scipy.sparse.linalg import spsolve

from ._material_blocks import relief_blocks
from .circle_contact import sample_circle
from .cube_grid import (
    cap_candidates,
    from_engine_xyz,
    interpolate,
    inverse,
    pixel_directions,
    snap_pixel_edges,
    to_engine_xyz,
)
from .display_raster import _bilinear, _encode_dem, _smoothstep
from .fault_surface import FaultInputs
from .grid_columns import cell_column
from .opening_strip import _profile
from .pipeline_types import raster_axes, xyz_to_lonlat
from .plate_transport import _unit
from .ridge_lengths import PROFILE_STEP_KM, TRANSFORM_DEFICIT_M, TRANSFORM_DURATION_MYR
from .spherical_terrain import SphericalC1Field
from .subduction_surface import SubductionInputs
from .tectonic_contacts import ContactKind
from .terrain_synthesizer import _shelf_receiver_elevation, ocean_floor_m

if TYPE_CHECKING:
    from .display_raster import DisplayFields
    from .island_catalog import IslandCatalog
    from .models import SurfaceGrid
    from .orogen_surface import MountainSources
    from .pipeline_types import TerrainPipelineConfig
    from .ridge_relays import RidgeRelays
    from .tectonic_contacts import ContactRegister
    from .tectonic_initialization import InitialTectonics


@dataclass(frozen=True)
class SeafloorInputs:
    """Cell-wise cooling substrate and the shelf response above that substrate."""

    base_m: np.ndarray
    floor_m: np.ndarray
    slope_limit_m: np.ndarray
    platform: np.ndarray
    faults: FaultInputs | None = None
    subduction: SubductionInputs | None = None
    mountains: MountainSources | None = None
    native_orogen_m: np.ndarray | None = None

    @classmethod
    def capture(
        cls,
        fields: dict[str, np.ndarray],
        config: TerrainPipelineConfig,
        mountains: MountainSources | None = None,
    ) -> SeafloorInputs:
        floor = fields["before_shelf_m"]
        limit = np.full_like(floor, -np.inf)
        platform = np.zeros(len(floor), dtype=bool)
        if "shelf_coast_cell_id" in fields:
            valid = (
                (floor <= config.sea_level_offset_m)
                & ~fields["subducting_mask"]
                & (fields["shelf_coast_cell_id"] >= 0)
                & np.isfinite(fields["shelf_distance_m"])
            )
            limit[valid], platform[valid] = _shelf_receiver_elevation(
                limit[valid],
                distance_km=fields["shelf_distance_m"][valid] / 1000,
                width_km=fields["shelf_coast_width_m"][valid] / 1000,
                footprint_radius_km=np.sqrt(fields["cell_area_km2"][valid] / np.pi),
                noise_fraction=fields["shelf_noise_fraction"][valid],
                sea_level_m=config.sea_level_offset_m,
                shore_depth_m=float(fields["shelf_shore_depth_m"][0]),
                break_depth_m=config.shelf_break_depth_m,
            )
        faults = FaultInputs.capture(fields) if "rift_scale_m" in fields else None
        subduction = None
        if "arc_edifice_m" in fields:
            native = fields["trench_m"] + fields["arc_platform_m"]
            subduction = SubductionInputs(
                native,
                fields["trench_axis_offset_m"],
                fields["arc_edifice_m"],
                fields.get("hotspot_edifice_m"),
            )
        native = fields.get("active_orogen_m") if mountains is not None else None
        return cls(
            fields["crust_base_m"], floor, limit, platform, faults, subduction, mountains, native
        )

    def response(self, nodes: np.ndarray, bary: np.ndarray, change: np.ndarray) -> np.ndarray:
        floor = self.floor_m[nodes]
        limit = self.slope_limit_m[nodes]
        if change.ndim == 1:
            change = change[:, None]
        delta = np.maximum(limit, floor + change) - np.maximum(limit, floor)
        delta[self.platform[nodes]] = 0
        return np.asarray(np.sum(delta * bary, axis=1))


def _window(centre: np.ndarray, reach: float, shape: tuple[int, ...]) -> np.ndarray:
    if len(shape) == 3:
        parts = list(cap_candidates(from_engine_xyz(centre), reach, shape[1]))
        return np.concatenate(parts) if parts else np.empty(0, np.int64)
    height, width = shape
    latitude = np.arcsin(np.clip(centre[1], -1, 1))
    longitude = np.arctan2(centre[2], centre[0])
    top = max(0, int(np.floor((np.pi / 2 - latitude - reach) * height / np.pi)))
    end = min(height, int(np.ceil((np.pi / 2 - latitude + reach) * height / np.pi)))
    if abs(latitude) + reach >= np.pi / 2:
        columns = np.arange(width)
    else:
        angle = np.arcsin(np.sin(reach) / np.cos(latitude))
        first = int(np.floor((longitude + np.pi - angle) * width / (2 * np.pi)))
        last = int(np.ceil((longitude + np.pi + angle) * width / (2 * np.pi)))
        columns = np.arange(first, last) % width
    return np.asarray((np.arange(top, end)[:, None] * width + columns).ravel())


def _positions(pixel: np.ndarray, shape: tuple[int, ...]) -> np.ndarray:
    if len(shape) == 3:
        return to_engine_xyz(pixel_directions(pixel, shape[1]))
    row, column = np.divmod(pixel, shape[1])
    first, east, scale, north = raster_axes(shape[0], shape[1])
    parallel = scale[row]
    return np.column_stack((parallel * first[column], north[row], parallel * east[column]))


def _strip_pixels(
    pixels: np.ndarray, size: int, normal: np.ndarray, lower: float, upper: float
) -> np.ndarray:
    """Cull runs of a cube window outside a signed angular strip, retaining pixel order.

    On a fixed equiangular row the spherical distance per column is at most pi/(2*size).
    The dot product with the normal changes by at most that distance times its norm.
    Runs that straddle rows or faces are kept for the exact profile test.
    """
    width = 16
    stop = len(pixels) // width * width
    if not stop:
        return pixels
    runs = pixels[:stop].reshape(-1, width)
    middle = runs[:, width // 2]
    projected = pixel_directions(middle, size) @ from_engine_xyz(normal)
    margin = width // 2 * (np.pi / (2 * size)) * np.linalg.norm(normal)
    low, high = np.sin(np.clip([lower, upper], -np.pi / 2, np.pi / 2))
    keep = (projected >= low - margin) & (projected <= high + margin)
    keep |= runs[:, 0] // size != runs[:, -1] // size
    return np.concatenate((runs[keep].ravel(), pixels[stop:]))


def _exchange(
    pixel: np.ndarray,
    shape: tuple[int, int],
    radius_km: float,
    effective_myr: np.ndarray,
    floor_m: np.ndarray,
) -> np.ndarray:
    """Balance closed seafloor columns on one plate pair, using the midpoint of the
    1.05–1.30 mm²/s oceanic diffusivity range and harmonic-mean face conductances.
    """
    height, width = shape
    angle = np.pi / height
    row, column = np.divmod(pixel, width)
    cosine = np.sin((row + 0.5) * angle)
    area = radius_km**2 * angle * 2 * np.sin(angle / 2) * cosine
    target = np.stack((row * width + (column + 1) % width, pixel + width))
    address = np.searchsorted(pixel, target).clip(max=len(pixel) - 1)
    direction, left = np.nonzero(pixel[address] == target)
    right = address[direction, left]
    ratio = np.where(direction == 0, 1 / cosine[left], np.sin((row[left] + 1) * angle))
    diffusion = effective_myr * (1.175e-6 * 365.25 * 86400)
    total = diffusion[left] + diffusion[right]
    flux = ratio * np.divide(
        2 * diffusion[left] * diffusion[right], total, out=np.zeros_like(total), where=total > 0
    )
    diagonal = area + np.bincount(left, weights=flux, minlength=len(pixel))
    diagonal += np.bincount(right, weights=flux, minlength=len(pixel))
    index = np.arange(len(pixel))
    matrix = coo_matrix(
        (np.r_[diagonal, -flux, -flux], (np.r_[index, left, right], np.r_[index, right, left])),
        shape=(len(pixel), len(pixel)),
    ).tocsc()
    return np.asarray(
        spsolve(matrix, area * floor_m, permc_spec="MMD_AT_PLUS_A", use_umfpack=False)
    )


def join_gradients(
    source_m: np.ndarray, chain: np.ndarray, radius_km: float, length_km: float
) -> np.ndarray:
    """Screened Poisson projection on a sphere. Only same-chain edges carry measured slopes."""
    rows, cols = source_m.shape
    if cols != rows * 2 or chain.shape != source_m.shape or min(radius_km, length_km) <= 0:
        raise ValueError("Expected a 2:1 global grid and positive screening scale")
    step = np.pi / rows
    faces = np.sin(np.arange(rows + 1) * step)
    faces[-1] = 0
    cosine = np.sin((np.arange(rows) + 0.5) * step)
    weight = cosine * step * 2 * np.sin(step / 2) * (radius_km / length_km) ** 2
    rhs = np.zeros_like(source_m, dtype=float)
    for start in range(0, rows, 128):
        part = slice(start, start + 128)
        block = source_m[part]
        group = chain[part]
        east = (np.roll(block, -1, axis=1) - block) / cosine[part, None]
        east[(group < 0) | (group != np.roll(group, -1, axis=1))] = 0
        rhs[part] += np.roll(east, 1, axis=1) - east
        stop = min(start + 128, rows - 1)
        south = np.diff(source_m[start : stop + 1], axis=0) * faces[start + 1 : stop + 1, None]
        near, far = chain[start:stop], chain[start + 1 : stop + 1]
        south[(near < 0) | (near != far)] = 0
        rhs[start + 1 : stop + 1] += south
        rhs[start:stop] -= south
    spectrum = rfft(rhs, axis=1)
    del rhs
    modes = 4 * np.sin(np.arange(cols // 2 + 1) * np.pi / cols) ** 2
    inverse = np.empty(spectrum.shape, float)
    for row in range(rows):
        diagonal = weight[row] + faces[row] + faces[row + 1] + modes / cosine[row]
        if row:
            factor = faces[row] * inverse[row - 1]
            diagonal -= faces[row] * factor
            spectrum[row] += factor * spectrum[row - 1]
        inverse[row] = 1 / diagonal
    spectrum[-1] *= inverse[-1]
    for row in range(rows - 2, -1, -1):
        spectrum[row] += faces[row + 1] * spectrum[row + 1]
        spectrum[row] *= inverse[row]
    return np.asarray(irfft(spectrum, axis=1))


def _pixel_clock(center: np.ndarray, east: np.ndarray, north: np.ndarray, cap: float) -> np.ndarray:
    """Average capped absolute travel time over a tangent pixel, including axis crossings."""
    major = np.maximum(abs(east), abs(north))
    minor = np.minimum(abs(east), abs(north))

    def tail(distance: np.ndarray) -> np.ndarray:
        result = np.zeros_like(distance)
        inner = (major > 0) & (distance <= major - minor)
        width = major[inner]
        result[inner] = ((width - distance[inner]) ** 2 + minor[inner] ** 2 / 3) / (4 * width)
        outer = (~inner) & (distance < major + minor) & (minor > 0)
        result[outer] = (major[outer] + minor[outer] - distance[outer]) ** 3 / (
            24 * major[outer] * minor[outer]
        )
        return result

    age = abs(center)
    mean = np.minimum(age, cap) + 2 * tail(age) - tail(abs(age - cap)) - tail(age + cap)
    return np.asarray(np.clip(mean, 0, cap))


def _spread(
    arc: np.ndarray,
    omega: np.ndarray,
    chain_id: int,
    radius_km: float,
    reach_km: float,
    age: np.ndarray,
    chain: np.ndarray,
    clock: np.ndarray | None = None,
    age_scale: float = 1.0,
    cap_myr: float = np.inf,
) -> None:
    """Backtrack both sides at half rate, choosing the first admissible arrival."""
    speed = np.linalg.norm(omega)
    if not speed:
        return
    pole = omega / speed
    first, last = arc
    if (last - first) @ pole < 0:
        first, last = last, first
    if (last - first) @ pole <= 1e-12:
        return
    east = _unit(np.cross(pole, first))
    frame = np.stack((np.cross(east, pole), east, pole))
    profile = _profile(np.stack((first, last))[None], frame)
    reach = np.arcsin(np.linalg.norm(first - last) / 2) + reach_km / radius_km
    pixels = _window(_unit(first + last), reach, age.shape)
    for start in range(0, len(pixels), 65536):
        address = pixels[start : start + 65536]
        local = _positions(address, age.shape) @ frame.T
        inside = (local[:, 2] >= profile.levels[0]) & (local[:, 2] <= profile.levels[-1])
        if not inside.any():
            continue
        address = address[inside]
        local = local[inside]
        phase = np.arctan2(local[:, 1], local[:, 0])
        phase -= profile.at(local[:, 2], np.zeros(len(local), dtype=int))
        angle = abs(np.arctan2(np.sin(phase), np.cos(phase)))
        time = angle * (2e-6 / speed)
        distance = angle * radius_km * np.hypot(local[:, 0], local[:, 1])
        take = (time < age.flat[address]) & (angle < np.pi / 2) & (distance <= reach_km)
        age.flat[address[take]] = time[take]
        chain.flat[address[take]] = chain_id
        if clock is None or not take.any():
            continue
        points = local[take] @ frame
        normal = _unit(np.cross(first, last - first))
        turn = phase[take, None]
        moved = normal + (pole * (pole @ normal) - normal) * (2 * np.sin(turn / 2) ** 2)
        moved += np.cross(pole, normal) * np.sin(turn)
        angular = abs(np.sum(np.cross(omega, points) * moved, axis=1))
        factor = np.pi * age_scale * 1e-6 / (age.shape[0] * np.maximum(angular, 1e-30))
        horizontal = np.column_stack((-points[:, 2], np.zeros(len(points)), points[:, 0]))
        vertical = np.cross(_unit(horizontal), points)
        clock.flat[address[take]] = _pixel_clock(
            time[take] * age_scale,
            factor * np.sum(horizontal * moved, axis=1),
            factor * np.sum(vertical * moved, axis=1),
            cap_myr,
        )


def _troughs(
    ridges: RidgeRelays,
    change: np.ndarray,
    codes: np.ndarray,
    offset: float,
    step: float,
    radius_km: float,
    owner: np.ndarray,
    pairs: np.ndarray,
) -> np.ndarray:
    """Apply only the deficit not already present in the two cooled flanks."""
    relief = np.zeros(codes.shape, dtype=np.float32)
    if not len(ridges.arcs_xyz):
        return relief
    centre = sample_circle(ridges.arcs_xyz[:, 1], ridges.axes_xyz[:, 1], np.array([0.5]))[:, 0]
    axes = ridges.axes_xyz[:, 1]
    levels = np.sum(axes * centre, axis=1)
    normal = _unit(axes - levels[:, None] * centre)
    offsets = np.arange(4) * PROFILE_STEP_KM
    phase = np.arange(-3, 4)[:, None] * PROFILE_STEP_KM / radius_km
    sites = centre[:, None] * np.cos(phase) + normal[:, None] * np.sin(phase)
    if codes.ndim == 3:
        faces, uv = inverse(from_engine_xyz(sites))
        section = interpolate(
            faces,
            uv,
            codes.shape[1],
            lambda ids: codes.flat[ids] * step + offset + change.flat[ids],
        )
    else:
        lon, lat = xyz_to_lonlat(*np.moveaxis(sites, -1, 0))
        position = [
            (90 - np.asarray(lat)) * codes.shape[0] / 180 - 0.5,
            (np.asarray(lon) + 180) * codes.shape[1] / 360 - 0.5,
        ]
        section = (
            map_coordinates(codes, position, output=float, order=1, mode="grid-wrap") * step
            + offset
        )
        section += map_coordinates(change, position, order=1, mode="grid-wrap")
    means = (section[:, 3:] + section[:, 3::-1]) / 2
    duration = ridges.length_km[:, 1] / (10 * abs(ridges.sliding_cm_yr[:, 1]))
    profiles = np.asarray(TRANSFORM_DEFICIT_M)[np.searchsorted(TRANSFORM_DURATION_MYR, duration)]
    remaining = np.minimum(profiles - np.minimum(means - means[:, -1:], 0), 0)
    for index, anchor in enumerate(centre):
        half = ridges.length_km[index, 1] / 2
        reach = (half + offsets[-1]) / radius_km
        pixel = _window(anchor, reach, codes.shape)
        group = owner.flat[pixel]
        pixel = pixel[(group >= 0) & (pairs[group] == ridges.sides[index]).all(axis=1)]
        if not len(pixel):
            continue
        points = _positions(pixel, codes.shape)
        axis, level = axes[index], levels[index]
        height = points @ axis
        angle = np.arctan2(points @ np.cross(axis, anchor), points @ anchor - level * height)
        station = radius_km * np.sqrt(1 - level**2) * angle
        distance = radius_km * abs(np.arcsin(np.clip(height, -1, 1)) - np.arcsin(level))
        weight = _smoothstep((half - abs(station)) / min(PROFILE_STEP_KM, half))
        weight *= _smoothstep((offsets[-1] - distance) / PROFILE_STEP_KM)
        delta = weight * np.interp(distance, offsets, remaining[index])
        relief.flat[pixel] = np.minimum(relief.flat[pixel], delta)
    return relief


def _ridge_runs(parent: np.ndarray, kind: np.ndarray) -> np.ndarray:
    """Consecutive marine intervals on each edge, split at coasts and motion changes."""
    active = np.flatnonzero(kind == ContactKind.RIDGE)
    if not len(active):
        return np.empty((0, 2), dtype=int)
    breaks = np.flatnonzero((np.diff(active) != 1) | (np.diff(parent[active]) != 0))
    return np.column_stack((active[np.r_[0, breaks + 1]], active[np.r_[breaks, -1]]))


@dataclass(frozen=True)
class RidgeSurface:
    config: TerrainPipelineConfig
    state: InitialTectonics
    contacts: ContactRegister
    ridges: RidgeRelays
    seafloor: SeafloorInputs
    catalog: IslandCatalog | None = None

    def _cool(
        self,
        age: np.ndarray,
        chain: np.ndarray,
        source: np.ndarray,
        pairs: np.ndarray,
        workers: int,
    ) -> None:
        active = np.flatnonzero(chain >= 0)
        _, lookup = np.unique(pairs, axis=0, return_inverse=True)
        group = lookup.ravel()[chain.flat[active]]
        ordered = active[np.argsort(group, kind="stable")]
        regions = np.split(ordered, np.cumsum(np.bincount(group))[:-1])

        def cool_pair(block: slice) -> None:
            pixel = regions[block.start]
            if not len(pixel):
                return
            effective = age.flat[pixel].astype(float)
            floor = ocean_floor_m(effective, self.config)
            source.flat[pixel] += _exchange(
                pixel, age.shape, self.config.radius_km, effective, floor
            )

        relief_blocks(len(regions), min(workers, 2), cool_pair, size=1)

    def _arrival(self, shape: tuple[int, int]) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
        age = np.full(shape, np.inf, dtype=np.float32)
        clock = np.zeros(shape, dtype=np.float32)
        chain = np.full(shape, -1, dtype=np.int32)
        groups = self.ridges.edge_chain.copy()
        missing = groups < 0
        groups[missing] = groups.max(initial=-1) + 1 + np.arange(missing.sum())
        pairs = np.empty((groups.max(initial=-1) + 1, 2), dtype=int)
        pairs[groups] = np.sort(self.contacts.edge_plates, axis=1)
        radius = self.config.radius_km
        reach = -np.log(0.05) * self.contacts.probe_km[-1]
        used = set()
        for start, stop in _ridge_runs(self.contacts.parent_edge, self.contacts.kind):
            edge = self.contacts.parent_edge[start]
            relay = self.ridges.edge_relay[edge]
            if relay >= 0:
                if relay in used:
                    continue
                used.add(relay)
                arcs = self.ridges.arcs_xyz[relay, [0, 2]]
            else:
                arcs = self.contacts.arcs_xyz[[start, stop], [0, 1]][None]
            first, second = self.contacts.edge_plates[edge]
            omega = self.state.omega_rad_yr[first] - self.state.omega_rad_yr[second]
            for arc in arcs:
                _spread(
                    arc,
                    omega,
                    groups[edge],
                    radius,
                    reach,
                    age,
                    chain,
                    clock,
                    self.config.ocean_crust_age_scale,
                    self.config.ocean_crust_max_age_myr,
                )
        return clock, chain, pairs

    def apply(
        self, mesh: SurfaceGrid, codes: np.ndarray, fields: DisplayFields, *, workers: int = 1
    ) -> dict[str, int]:
        config = self.config
        shape = (fields.config.height, fields.config.width) if codes.ndim == 3 else codes.shape
        age, chain, pairs = self._arrival(shape)
        active = np.flatnonzero(chain >= 0)
        if not len(active):
            return {"pixels": 0}
        base = SphericalC1Field(mesh.cell_xyz, self.seafloor.base_m)
        faces = base.linear.faces
        locator = base.linear
        if (
            codes.ndim == 3
            and np.array_equal(faces, fields.c1.linear.faces)
            and np.array_equal(base.linear.points, fields.c1.linear.points)
        ):
            locator = fields.c1.linear
        elif codes.ndim == 3:
            locator.index_triangles()
        marine = np.isfinite(cell_column(mesh.cells, "crust_age_myr"))
        valid = marine[faces].all(axis=1)
        source = np.zeros(shape, dtype=float)

        def recover_floor(
            block: slice, pixels: np.ndarray = active, target: np.ndarray = source
        ) -> None:
            pixel = pixels[block]
            local, bary = locator.locate(_positions(pixel, shape))
            keep = valid[local]
            hosts = self.state.codes[faces[local]]
            sides = pairs[chain.flat[pixel]]
            keep &= ((hosts == sides[:, :1]) | (hosts == sides[:, 1:])).all(axis=1)
            chain.flat[pixel[~keep]] = -1
            pixel = pixel[keep]
            if not len(pixel):
                return
            local = local[keep]
            values = self.seafloor.base_m[faces[local]]
            original = base.evaluate_located(local, bary[keep], local.shape)
            original = np.clip(original, values.min(axis=1), values.max(axis=1))
            target.flat[pixel] = -original

        relief_blocks(len(active), workers, recover_floor, size=65536)
        del recover_floor, active
        self._cool(age, chain, source, pairs, workers)
        del age
        change = join_gradients(source, chain, config.radius_km, self.contacts.probe_km[-1])
        del source
        if codes.ndim == 3:
            projected = np.empty(codes.shape, dtype=float)
            groups = np.empty(codes.shape, dtype=chain.dtype)

            def project(block: slice) -> None:
                pixel = np.arange(block.start, block.stop)
                points = _positions(pixel, codes.shape)
                lon, lat = xyz_to_lonlat(*points.T)
                projected.ravel()[block] = _bilinear(change, np.asarray(lon), np.asarray(lat))
                row = snap_pixel_edges((90 - np.asarray(lat)) * shape[0] / 180, shape[0])
                col = snap_pixel_edges((np.asarray(lon) + 180) * shape[1] / 360, shape[1])
                rows = row.astype(int).clip(0, shape[0] - 1)
                cols = col.astype(int) % shape[1]
                groups.ravel()[block] = chain[rows, cols]

            relief_blocks(codes.size, workers, project, size=65536)
            change, chain = projected, groups
        offset = fields.elevation_min_m
        step = (fields.elevation_max_m - offset) / 65535
        trough = _troughs(self.ridges, change, codes, offset, step, config.radius_km, chain, pairs)
        change += trough
        del trough
        sea = config.sea_level_offset_m
        affected = np.flatnonzero(abs(change) >= step / 2)

        def evaluate(block: slice) -> int:
            pixel = affected[block]
            local, bary = locator.locate(_positions(pixel, codes.shape))
            nodes = faces[local]
            delta = change.flat[pixel]
            response = self.seafloor.response(nodes, bary, delta)
            original = codes.flat[pixel]
            before = original * step + offset
            proposal = _encode_dem(before + response, fields)
            floor = self.seafloor.floor_m[nodes]
            safe = ((floor + delta[:, None] > sea) == (floor > sea)).all(axis=1)
            take = valid[local] & safe & (before <= sea) & (proposal * step + offset <= sea)
            take &= proposal != original
            codes.flat[pixel[take]] = proposal[take]
            return int(take.sum())

        changed = sum(relief_blocks(len(affected), workers, evaluate, size=65536))
        return {
            "pixels": changed,
            "arrival_pixels": int((chain >= 0).sum()),
            "transform_candidates": len(self.ridges.arcs_xyz),
        }
