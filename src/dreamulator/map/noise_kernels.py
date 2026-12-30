"""Seeded Perlin and Worley noise kernels.

Replaces the per-cell scalar ``opensimplex.noise3`` calls (~44 µs each,
~1.4M of them on a demo-world build) with compiled 3D Perlin gradient noise
(~0.1 µs each). The noise field is statistically similar to OpenSimplex
(smooth, zero-mean, fractal via fBm composition) but **not bit-identical**
— swapping the backend changes terrain detail on rebuild (documented,
same treatment as the crc32 determinism fix).

Perlin shares the same arithmetic between compiled points and NumPy batches.
Permutation tables derive from explicit seeds and are cached per seed.
"""

from __future__ import annotations

import sys

import numpy as np

from ._kernel_runtime import njit, prange

_BATCH_SIZE = 32768 if sys.platform == "emscripten" else 1

# 12 gradient directions (cube edges) — classic Perlin 3D.
_GRADS = np.array(
    [
        [1, 1, 0],
        [-1, 1, 0],
        [1, -1, 0],
        [-1, -1, 0],
        [1, 0, 1],
        [-1, 0, 1],
        [1, 0, -1],
        [-1, 0, -1],
        [0, 1, 1],
        [0, -1, 1],
        [0, 1, -1],
        [0, -1, -1],
    ],
    dtype=np.float64,
)

PERLIN_ABS_BOUND = float(np.abs(_GRADS).sum(axis=1).max())

_perm_cache: dict[int, np.ndarray] = {}


def _get_perm(seed: int) -> np.ndarray:
    """Cached 512-entry permutation table for *seed*."""
    key = int(seed) & 0x7FFFFFFF
    table = _perm_cache.get(key)
    if table is None:
        rng = np.random.default_rng(key)
        p = rng.permutation(256).astype(np.intp)
        table = np.ascontiguousarray(np.concatenate((p, p)))
        _perm_cache[key] = table
    return table


@njit(cache=True)
def _fade(t: np.ndarray) -> np.ndarray:
    value: np.ndarray = t * t * t * (t * (t * 6.0 - 15.0) + 10.0)
    return value


@njit(cache=True)
def _lerp(a: np.ndarray, b: np.ndarray, t: np.ndarray) -> np.ndarray:
    value: np.ndarray = a + t * (b - a)
    return value


@njit(cache=True)
def _grad(
    gradients: np.ndarray, indices: np.ndarray, x: np.ndarray, y: np.ndarray, z: np.ndarray
) -> np.ndarray:
    value: np.ndarray = (
        gradients[indices, 0] * x + gradients[indices, 1] * y + gradients[indices, 2] * z
    )
    return value


@njit(cache=True)
def _perlin3(
    x: np.ndarray, y: np.ndarray, z: np.ndarray, perm: np.ndarray, gradients: np.ndarray
) -> np.ndarray:
    """3D Perlin gradient-noise samples, ≈ [-1, 1]."""
    fx = np.floor(x)
    fy = np.floor(y)
    fz = np.floor(z)
    # Reduce lattice coordinates before converting to the platform index size.
    xi = np.intp(np.int64(fx) & 255)
    yi = np.intp(np.int64(fy) & 255)
    zi = np.intp(np.int64(fz) & 255)
    xf = x - fx
    yf = y - fy
    zf = z - fz
    u = _fade(xf)
    v = _fade(yf)
    w = _fade(zf)

    # Corners sharing x or (x, y) share the corresponding hash prefix.
    a = perm[xi] + yi
    b = perm[xi + 1] + yi
    aa, ab = perm[a] + zi, perm[a + 1] + zi
    ba, bb = perm[b] + zi, perm[b + 1] + zi
    xf1, yf1, zf1 = xf - 1.0, yf - 1.0, zf - 1.0

    x1 = _lerp(_grad(gradients, aa, xf, yf, zf), _grad(gradients, ba, xf1, yf, zf), u)
    x2 = _lerp(_grad(gradients, ab, xf, yf1, zf), _grad(gradients, bb, xf1, yf1, zf), u)
    y1 = _lerp(x1, x2, v)
    x1 = _lerp(_grad(gradients, aa + 1, xf, yf, zf1), _grad(gradients, ba + 1, xf1, yf, zf1), u)
    x2 = _lerp(_grad(gradients, ab + 1, xf, yf1, zf1), _grad(gradients, bb + 1, xf1, yf1, zf1), u)
    y2 = _lerp(x1, x2, v)
    return _lerp(y1, y2, w)


def noise_on_points(x: np.ndarray, y: np.ndarray, z: np.ndarray, seed: int) -> np.ndarray:
    """Single-octave noise at scattered 3D points, ≈ [-1, 1]."""
    return fbm_on_points(x, y, z, seed, 1)


def fbm_on_points(
    x: np.ndarray,
    y: np.ndarray,
    z: np.ndarray,
    seed: int,
    octaves: int,
    lacunarity: float = 2.0,
    persistence: float = 0.5,
    base_freq: float = 1.0,
) -> np.ndarray:
    """Normalized fBm at scattered 3D points, ≈ [-1, 1]."""
    perm = _get_perm(seed)
    # Combine the final permutation lookup and the gradient lookup for this seed.
    gradients = _GRADS[perm & 11]
    x, y, z = (np.asarray(values, dtype=np.float64) for values in (x, y, z))
    if x.ndim != 1 or x.shape != y.shape or x.shape != z.shape:
        raise ValueError("Expected matching vectors of point coordinates")
    return _fbm(x, y, z, perm, gradients, octaves, lacunarity, persistence, base_freq)


@njit(cache=True, nogil=True, error_model="numpy")
def _fbm(
    x: np.ndarray,
    y: np.ndarray,
    z: np.ndarray,
    perm: np.ndarray,
    gradients: np.ndarray,
    octaves: int,
    lacunarity: float,
    persistence: float,
    base_freq: float,
) -> np.ndarray:
    """Fuse octaves per point under LLVM; bound vector temporaries without a JIT."""
    out = np.empty(len(x), dtype=np.float64)
    for start in range(0, len(x), _BATCH_SIZE):
        rows = start if _BATCH_SIZE == 1 else slice(start, start + _BATCH_SIZE)
        out[rows] = 0.0
        amplitude, frequency, norm = 1.0, base_freq, 0.0
        for _ in range(octaves):
            out[rows] += amplitude * _perlin3(
                x[rows] * frequency, y[rows] * frequency, z[rows] * frequency, perm, gradients
            )
            norm += amplitude
            amplitude *= persistence
            frequency *= lacunarity
        out[rows] /= norm
    return out


@njit(cache=True)
def _worley_hash(ix: int, iy: int, iz: int, seed: int) -> float:
    """Deterministic per-lattice-cell hash in [0, 1)."""
    h = (ix * 73856093) ^ (iy * 19349663) ^ (iz * 83492791) ^ (seed * 2654435761)
    h = (h ^ (h >> 13)) * 1274126177
    h = h ^ (h >> 16)
    return (h & 0x7FFFFFFF) / 2147483647.0


@njit(cache=True)
def worley_f1(x: float, y: float, z: float, seed: int, jitter: float) -> float:
    """Distance to the nearest jittered lattice feature point (3D Worley F1).

    Returns roughly [0, ~1.2]; 0 at feature points, large at cell boundaries.
    Convex blob shapes (cumulus elements) come from 1 - clip(F1/r, 0, 1),
    which Perlin iso-contours cannot produce (they yield wavy interlocked
    shapes) — second research pass 2026-10-19.
    """
    ix = int(np.floor(x))
    iy = int(np.floor(y))
    iz = int(np.floor(z))
    best = 1e9
    for dx in range(-1, 2):
        for dy in range(-1, 2):
            for dz in range(-1, 2):
                cx = ix + dx
                cy = iy + dy
                cz = iz + dz
                fx = cx + 0.5 + jitter * (_worley_hash(cx, cy, cz, seed) - 0.5)
                fy = cy + 0.5 + jitter * (_worley_hash(cx, cy, cz, seed + 1) - 0.5)
                fz = cz + 0.5 + jitter * (_worley_hash(cx, cy, cz, seed + 2) - 0.5)
                d = (x - fx) * (x - fx) + (y - fy) * (y - fy) + (z - fz) * (z - fz)
                if d < best:
                    best = d
    return float(np.sqrt(best))


@njit(cache=True, parallel=True, fastmath=True)
def _worley_points(
    xs: np.ndarray, ys: np.ndarray, zs: np.ndarray, seed: int, jitter: float
) -> np.ndarray:
    n = len(xs)
    out = np.empty(n, dtype=np.float64)
    for i in prange(n):  # type: ignore[no-untyped-call,attr-defined]
        out[i] = worley_f1(xs[i], ys[i], zs[i], seed, jitter)
    return out


def worley_on_points(
    x: np.ndarray, y: np.ndarray, z: np.ndarray, seed: int, jitter: float = 0.8
) -> np.ndarray:
    """Worley F1 at scattered 3D points (per-point, numba-parallel)."""
    return _worley_points(
        np.ascontiguousarray(x, dtype=np.float64),
        np.ascontiguousarray(y, dtype=np.float64),
        np.ascontiguousarray(z, dtype=np.float64),
        int(seed),
        float(jitter),
    )
