"""Dependency-free evaluator for the exported HistGradientBoosting trees."""

from __future__ import annotations

from dataclasses import dataclass

import numba
import numpy as np


@dataclass(frozen=True)
class TreeModel:
    feature: np.ndarray
    threshold: np.ndarray
    left: np.ndarray
    right: np.ndarray
    is_leaf: np.ndarray
    value: np.ndarray
    tree_offsets: np.ndarray
    baseline: float
    n_features: int
    n_trees: int


@numba.njit(cache=True, parallel=True)
def _predict_raw(
    x: np.ndarray,
    feature: np.ndarray,
    threshold: np.ndarray,
    left: np.ndarray,
    right: np.ndarray,
    is_leaf: np.ndarray,
    value: np.ndarray,
    tree_offsets: np.ndarray,
    baseline: float,
) -> np.ndarray:
    n = x.shape[0]
    out = np.empty(n, dtype=np.float64)
    n_trees = tree_offsets.shape[0] - 1
    for i in numba.prange(n):  # type: ignore[attr-defined,no-untyped-call]
        total = baseline
        for t in range(n_trees):
            node = tree_offsets[t]
            while is_leaf[node] == 0:
                node = left[node] if x[i, feature[node]] <= threshold[node] else right[node]
            total += value[node]
        if total < -40.0:
            total = -40.0
        elif total > 40.0:
            total = 40.0
        out[i] = 1.0 / (1.0 + np.exp(-total))
    return out


def predict_tree_model(model: TreeModel, x: np.ndarray) -> np.ndarray:
    if x.ndim != 2 or x.shape[1] != model.n_features:
        raise ValueError(f"expected feature matrix with {model.n_features} columns")
    return _predict_raw(
        np.ascontiguousarray(x, dtype=np.float32),
        model.feature,
        model.threshold,
        model.left,
        model.right,
        model.is_leaf,
        model.value,
        model.tree_offsets,
        model.baseline,
    )
