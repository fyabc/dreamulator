"""Numba kernels for the hydrology primitives (private module).

Everything here is the hot loop of :mod:`dreamulator.map.prog_erosion`:
the heap-walk Priority-Flood and the downstream-first accumulation.
Callers go through the public wrappers, which guarantee contiguous
typed arrays before entering JIT land.  (The implicit SPL update kernel
was retired with the SPL erosion path, 2026-11-08.)
"""

from __future__ import annotations

import numpy as np

from . import _kernel_runtime as numba


@numba.njit(cache=True)
def _push(heap: np.ndarray, heap_len: int, prio: float, cell: int) -> int:
    """Binary min-heap push into (prio, cell) parallel arrays."""
    i = heap_len
    heap_len += 1
    while i > 0:
        parent = (i - 1) // 2
        if heap[0, parent] <= prio:
            break
        heap[0, i], heap[1, i] = heap[0, parent], heap[1, parent]
        i = parent
    heap[0, i], heap[1, i] = prio, cell
    return heap_len


@numba.njit(cache=True)
def _pop(heap: np.ndarray, heap_len: int) -> tuple[int, float, float]:
    prio = heap[0, 0]
    cell = heap[1, 0]
    heap_len -= 1
    if heap_len > 0:
        prio_last, cell_last = heap[0, heap_len], heap[1, heap_len]
        i = 0
        while True:
            left = 2 * i + 1
            if left >= heap_len:
                break
            child = left
            right = left + 1
            if right < heap_len and heap[0, right] < heap[0, left]:
                child = right
            if heap[0, child] >= prio_last:
                break
            heap[0, i], heap[1, i] = heap[0, child], heap[1, child]
            i = child
        heap[0, i], heap[1, i] = prio_last, cell_last
    return heap_len, prio, cell


@numba.njit(cache=True, nogil=True)
def _priority_flood_numba(
    dem: np.ndarray,
    land: np.ndarray,
    eps: float,
    breach: bool = False,
    globe: bool = False,
    top: int = 0,
    global_rows: int = 0,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    n = dem.size
    filled = np.empty_like(dem)
    order = np.empty(n, dtype=np.int64)
    receiver = np.full(n, -1, dtype=np.int64)
    _pf_core(dem, land, eps, filled, order, receiver, breach, globe, top, global_rows)
    return filled, order, receiver


@numba.njit(cache=True)
def _priority_flood_into(
    dem: np.ndarray,
    land: np.ndarray,
    eps: float,
    filled: np.ndarray,
    order: np.ndarray,
    receiver: np.ndarray,
    breach: bool = False,
) -> None:
    _pf_core(dem, land, eps, filled, order, receiver, breach)


@numba.njit(cache=True)
def _neighbour(row: int, col: int, height: int, width: int, globe: bool) -> tuple[int, int]:
    if not globe:
        return row, col
    if row < 0 or row >= height:
        row = 0 if row < 0 else height - 1
        col += width // 2
    return row, col % width


def routing_rows(
    shape: tuple[int, ...], globe: bool, native_rows: tuple[int, int] | None
) -> tuple[int, int]:
    if native_rows is None:
        return 0, shape[0] if globe else 0
    top, total = native_rows
    if globe or top < 0 or top + shape[0] > total or shape[1] > 2 * total:
        raise ValueError("Expected a regional window within the native global grid")
    return top, total


@numba.njit(cache=True)
def _angular_steps(height: int, top: int = 0, global_rows: int = 0) -> np.ndarray:
    """Great-circle distances in row pitches for both receiver rings."""
    step = np.pi / (global_rows or height)
    cosine = np.sin((top + np.arange(height) + 0.5) * step)
    result = np.ones((height, 5, 3))
    for row in range(height):
        for offset in range(-2, 3):
            other = row + offset
            if not 0 <= other < height:
                continue
            for delta in range(3):
                chord = np.sin(step * offset / 2) ** 2
                chord += cosine[row] * cosine[other] * np.sin(step * delta / 2) ** 2
                result[row, 2 + offset, delta] = 2 * np.arcsin(np.sqrt(min(1.0, chord))) / step
    return result


@numba.njit(cache=True)
def _pf_core(
    dem: np.ndarray,
    land: np.ndarray,
    eps: float,
    filled: np.ndarray,
    order: np.ndarray,
    receiver: np.ndarray,
    breach: bool,
    globe: bool = False,
    top: int = 0,
    global_rows: int = 0,
    seam: tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray] | None = None,
) -> None:
    h, w = dem.shape
    # Boundary cells act as outlets (the window edge truncates the world;
    # rivers may leave the frame, same semantics as the Gaea build) — a
    # fully landlocked window still drains.
    if not globe and seam is None:
        land = land.copy()
        land[0, :] = 0
        land[-1, :] = 0
        land[:, 0] = 0
        land[:, -1] = 0
    # State: 0 unseen, 1 in heap, 2 popped.
    state = np.zeros((h, w), dtype=np.uint8)
    heap = np.empty((2, h * w), dtype=np.float64)
    heap[1] = 0.0  # cell ids stored as float — safe below 2^52 cells
    heap_len = 0
    order_len = 0

    # Seed: every outlet (ocean and frame cells) enters the heap at its own
    # height, so the lowest outlet discovers each shore cell first (Barnes'
    # Priority-Flood + ε).  Seeding the outlets' land neighbours directly in
    # scan order instead let a high frame cell fix a neighbour's fill level
    # before a lower outlet could reach it (HANDOFF 2026-10-21).
    for y in range(h):
        for x in range(w):
            if seam is not None and land[y, x] == 2:
                state[y, x] = 2
                filled[y, x] = np.inf
                continue
            if not land[y, x]:
                state[y, x] = 1
                filled[y, x] = dem[y, x]
                if globe:
                    coastal = False
                    for dy in range(-1, 2):
                        for dx in range(-1, 2):
                            ny, nx = _neighbour(y + dy, x + dx, h, w, globe)
                            if land[ny, nx]:
                                coastal = True
                    if not coastal:
                        continue
                heap_len = _push(heap, heap_len, filled[y, x], y * w + x)

    while heap_len > 0:
        heap_len, _prio, cell = _pop(heap, heap_len)
        cell = int(cell)
        y0, x0 = cell // w, cell % w
        if state[y0, x0] == 2:
            continue  # stale entry (pushed twice before pop)
        state[y0, x0] = 2
        outlet = not land[y0, x0]
        if not outlet:
            order[order_len] = cell
            order_len += 1
        for dy in range(-1, 2):
            for dx in range(-1, 2):
                if dx == 0 and dy == 0:
                    continue
                ny, nx = _neighbour(y0 + dy, x0 + dx, h, w, globe)
                if 0 <= ny < h and 0 <= nx < w and land[ny, nx] and state[ny, nx] == 0:
                    state[ny, nx] = 1
                    # shore cells next to an outlet may breach just below it
                    base = filled[y0, x0] - eps if (outlet and breach) else filled[y0, x0] + eps
                    filled[ny, nx] = max(dem[ny, nx], base)
                    receiver[ny * w + nx] = cell
                    heap_len = _push(heap, heap_len, filled[ny, nx], ny * w + nx)
        if seam is not None:
            for edge in range(seam[0][cell], seam[0][cell + 1]):
                neighbour = seam[1][edge]
                if state.flat[neighbour] == 0:
                    state.flat[neighbour] = 1
                    level = max(dem.flat[neighbour], filled[y0, x0])
                    filled.flat[neighbour] = level
                    receiver[neighbour] = cell
                    heap_len = _push(heap, heap_len, level, neighbour)

    # Unused tail slots would hold garbage int64s - downstream consumers
    # index receiver[order[a]]; -1 marks 'no cell' and is skipped there.
    for a in range(order_len, order.size):
        order[a] = -1

    # Steepest descent receiver on the filled surface (D8), with the
    # discovery-order predecessor (recorded above) as the tie-break.
    # A filled depression grades at eps/step toward its spill; on that
    # near-flat rim band every strictly-lower neighbour has an eps-scale
    # slope, so the plain steepest rule picks by scan order and the path
    # wanders the perimeter — channels hugged the shoreline instead of
    # entering the lake (user-reported 2026-10-17).  Preferring the
    # predecessor when its slope ties the best (within eps) makes fill
    # cells follow the Barnes Priority-Flood +FlowDirs convention: the
    # discovery chain is the direct ramp descent to the spill.  On
    # ordinary terrain the true gradient dwarfs eps, the predecessor
    # loses, and the receiver is bit-identical to plain steepest descent.
    # Predecessors are always popped first (they discovered this cell),
    # so `order` stays a topological order of the tree; filled[predecessor]
    # <= filled[cell] - eps keeps it acyclic.
    dist_card = 1.0
    dist_diag = np.sqrt(2.0)
    spherical = globe or global_rows > 0 or seam is not None
    if seam is not None:
        steps = seam[3]
    else:
        steps = _angular_steps(h, top, global_rows) if spherical else np.empty((0, 0, 0))
    for a in range(order_len):
        cell = order[a]
        y0, x0 = cell // w, cell % w
        f0 = filled[y0, x0]
        best = -1
        best_slope = 0.0
        for dy in range(-1, 2):
            for dx in range(-1, 2):
                if dx == 0 and dy == 0:
                    continue
                ny, nx = _neighbour(y0 + dy, x0 + dx, h, w, globe)
                if 0 <= ny < h and 0 <= nx < w:
                    fj = filled[ny, nx]
                    if land[ny, nx] and fj >= f0:
                        continue
                    dist = dist_diag if (dx != 0 and dy != 0) else dist_card
                    if spherical:
                        dist = steps[y0, dy + 2, abs(dx)]
                    slope = (f0 - fj) / dist
                    if slope > best_slope:
                        best_slope = slope
                        best = ny * w + nx
        if seam is not None:
            for edge in range(seam[0][cell], seam[0][cell + 1]):
                neighbour = seam[1][edge]
                slope = (f0 - filled.flat[neighbour]) / seam[2][edge]
                if slope > best_slope:
                    best_slope = slope
                    best = neighbour
        pred = receiver[cell]
        if spherical:
            receiver[cell] = best if best >= 0 else pred
            continue
        if pred >= 0:
            py, px = pred // w, pred % w
            fp = filled[py, px]
            dy = abs(py - y0) + abs(px - x0)
            dist = dist_diag if dy == 2 else dist_card
            pred_slope = (f0 - fp) / dist
            if fp < f0 and best_slope - pred_slope <= eps:
                best = pred
            elif eps == 0.0 and best < 0 and fp == f0:
                # Zero-epsilon filling leaves exact flats. The discovery
                # predecessor was popped first and supplies a valid equal-
                # height route without adding a synthetic surface gradient.
                best = pred
        receiver[cell] = best


@numba.njit(cache=True, nogil=True)
def _accumulate_numba(order: np.ndarray, receiver: np.ndarray, weight: np.ndarray) -> np.ndarray:
    out = weight.copy()
    flat = out.reshape(-1)
    for a in range(order.size - 1, -1, -1):
        i = order[a]
        if i < 0:
            continue
        r = receiver[i]
        if r >= 0:
            flat[r] += flat[i]
    return out


@numba.njit(cache=True)
def _accumulate_into(order: np.ndarray, receiver: np.ndarray, out: np.ndarray) -> None:
    """In-place variant of :func:`_accumulate_numba`: ``out`` must already
    hold the weights; the upstream sums overwrite it.  Same loop order, so
    the results are bit-identical."""
    flat = out.reshape(-1)
    for a in range(order.size - 1, -1, -1):
        i = order[a]
        if i < 0:
            continue
        r = receiver[i]
        if r >= 0:
            flat[r] += flat[i]


@numba.njit(cache=True)
def _lake_inflow_numba(
    rec_flat: np.ndarray, lake_flat: np.ndarray, acc_flat: np.ndarray, n: int
) -> np.ndarray:
    """Accumulation entering each lake from cells outside it, in one pass.

    Cell-id order and float64 sums, as ``np.bincount`` over the donor list
    does, so the result is bit-identical to that formulation; float32
    accumulations are read in place without a whole-grid copy.
    """
    inflow = np.zeros(n + 1)
    for i in range(rec_flat.size):
        r = rec_flat[i]
        if r < 0:
            continue
        lab = lake_flat[r]
        if lab > 0 and lab != lake_flat[i]:
            inflow[lab] += np.float64(acc_flat[i])
    return inflow


@numba.njit(cache=True)
def _exit_targets_numba(
    receiver: np.ndarray, lake_label: np.ndarray, exits: np.ndarray
) -> np.ndarray:
    """Lake label each exit cell's drainage path reaches next (0 = sea or frame).

    The walk starts at the exit's receiver and follows the receivers over
    non-lake cells; a dendritic arm that re-enters its own lake returns that
    lake's label, which callers treat as internal.
    """
    out = np.zeros(exits.size, dtype=np.int64)
    for k in range(exits.size):
        t = receiver[exits[k]]
        while t >= 0 and lake_label[t] == 0:
            t = receiver[t]
        out[k] = lake_label[t] if t >= 0 else 0
    return out
