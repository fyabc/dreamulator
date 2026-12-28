"""Dependency-free evaluator for the exported HistGradientBoosting trees."""

from __future__ import annotations

import sys
from dataclasses import dataclass

import numpy as np

from .._kernel_runtime import njit, prange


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


@njit(cache=True, parallel=True)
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
    for i in prange(n):  # type: ignore[attr-defined,no-untyped-call]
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


def _predict_numpy(model: TreeModel, x: np.ndarray) -> np.ndarray:
    """Traverse one tree at a time in batches on runtimes without LLVM.

    A leaf points to itself so shallower paths keep their prediction until
    the longest path finishes. Accumulate trees in the native model order.
    """
    rows = np.arange(len(x))
    total = np.full(len(x), model.baseline, dtype=np.float64)
    leaf = model.is_leaf != 0
    ids = np.arange(len(leaf), dtype=np.int32)
    left = np.where(leaf, ids, model.left)
    right = np.where(leaf, ids, model.right)
    feature = np.where(leaf, 0, model.feature)
    for start in model.tree_offsets[:-1]:
        nodes = np.full(len(x), start, dtype=np.int32)
        while not leaf[nodes].all():
            test = x[rows, feature[nodes]] <= model.threshold[nodes]
            nodes = np.where(test, left[nodes], right[nodes])
        total += model.value[nodes]
    return np.asarray(1.0 / (1.0 + np.exp(-np.clip(total, -40.0, 40.0))))


def predict_tree_model(model: TreeModel, x: np.ndarray) -> np.ndarray:
    if x.ndim != 2 or x.shape[1] != model.n_features:
        raise ValueError(f"expected feature matrix with {model.n_features} columns")
    x = np.ascontiguousarray(x, dtype=np.float32)
    if sys.platform == "emscripten":
        return _predict_numpy(model, x)
    return _predict_raw(
        x,
        model.feature,
        model.threshold,
        model.left,
        model.right,
        model.is_leaf,
        model.value,
        model.tree_offsets,
        model.baseline,
    )
