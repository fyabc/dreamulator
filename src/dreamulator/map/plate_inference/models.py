"""Package-model loading and boundary-field prediction."""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal, cast

import numpy as np

from .features import FEATURE_NAMES, FEATURE_RESOLUTION
from .trees import TreeModel, predict_tree_model

if TYPE_CHECKING:
    from .types import CellFeatures

MODEL_DIR = Path(__file__).with_name("model_data")
MANIFEST_NAME = "manifest.json"


@dataclass(frozen=True)
class BoundaryModelSet:
    variant: str
    models: dict[str, TreeModel]
    manifest: dict[str, object]
    manifest_path: Path


def package_model_dir() -> Path:
    return MODEL_DIR


def load_manifest(model_dir: Path | None = None) -> dict[str, object]:
    root = Path(model_dir) if model_dir is not None else MODEL_DIR
    raw = json.loads((root / MANIFEST_NAME).read_text(encoding="utf-8"))
    manifest = cast("dict[str, object]", raw)
    if manifest.get("schema_version") != 1:
        raise ValueError("unsupported plate-model manifest schema")
    if manifest.get("model_format") != "hgb-tree-npz-v1":
        raise ValueError("unsupported plate-model format")
    manifest_features = cast("list[str]", manifest.get("features", []))
    if tuple(manifest_features) != FEATURE_NAMES:
        raise ValueError("plate-model feature order does not match the code")
    manifest_resolution = cast("list[int]", manifest.get("feature_resolution", []))
    if tuple(manifest_resolution) != FEATURE_RESOLUTION:
        raise ValueError("plate-model feature resolution does not match the code")
    return manifest


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _load_domain(data: Any, name: str) -> TreeModel:
    arrays = {
        key: np.asarray(data[f"{name}_{key}"])
        for key in (
            "feature",
            "threshold",
            "left",
            "right",
            "is_leaf",
            "value",
            "tree_offsets",
        )
    }
    n_features = int(data[f"{name}_n_features"][0])
    n_trees = int(data[f"{name}_n_trees"][0])
    if n_features != len(FEATURE_NAMES):
        raise ValueError(f"plate model '{name}' expects {n_features} features, not 11")
    return TreeModel(
        feature=arrays["feature"].astype(np.int32, copy=False),
        threshold=arrays["threshold"].astype(np.float64, copy=False),
        left=arrays["left"].astype(np.int32, copy=False),
        right=arrays["right"].astype(np.int32, copy=False),
        is_leaf=arrays["is_leaf"].astype(np.uint8, copy=False),
        value=arrays["value"].astype(np.float64, copy=False),
        tree_offsets=arrays["tree_offsets"].astype(np.int32, copy=False),
        baseline=float(data[f"{name}_baseline"][0]),
        n_features=n_features,
        n_trees=n_trees,
    )


@lru_cache(maxsize=4)
def _load_model_set_cached(variant: str, model_dir: str) -> BoundaryModelSet:
    root = Path(model_dir)
    manifest = load_manifest(root)
    variants = cast("dict[str, dict[str, object]]", manifest.get("variants", {}))
    if variant not in variants:
        raise ValueError(f"unknown plate-model variant '{variant}'")
    info = variants[variant]
    path = root / str(info["file"])
    if not path.exists():
        raise FileNotFoundError(f"plate model file is missing: {path}")
    if path.stat().st_size != int(cast("int", info["bytes"])):
        raise ValueError(f"plate model byte size mismatch: {path}")
    if _sha256(path) != str(info["sha256"]):
        raise ValueError(f"plate model checksum mismatch: {path}")

    with np.load(path, allow_pickle=False) as data:
        models = {name: _load_domain(data, name) for name in ("coastal", "inland", "ocean")}
    return BoundaryModelSet(variant=variant, models=models, manifest=manifest, manifest_path=path)


def load_model_set(variant: str, *, model_dir: Path | None = None) -> BoundaryModelSet:
    if variant not in ("full", "backfill"):
        raise ValueError("variant must be 'full' or 'backfill'")
    return _load_model_set_cached(variant, str(Path(model_dir) if model_dir else MODEL_DIR))


def choose_variant(
    requested: Literal["auto", "full", "backfill"],
    *,
    seafloor_assumed: bool,
    land_fraction: float,
    ocean_depth_std_m: float,
) -> str:
    if requested in ("full", "backfill"):
        return requested
    if requested != "auto":
        raise ValueError("ocean mode must be auto, full, or backfill")
    if seafloor_assumed or land_fraction >= 0.99 or ocean_depth_std_m < 50.0:
        return "backfill"
    return "full"


def predict_boundary_field(features: CellFeatures, model_set: BoundaryModelSet) -> np.ndarray:
    field = np.zeros(len(features.land), dtype=np.float32)
    domains = (
        ("ocean", features.ocean, features.matrix_ocean),
        ("coastal", features.coastal, features.matrix_land),
        ("inland", features.inland, features.matrix_land),
    )
    for name, mask, matrix in domains:
        if not mask.any():
            continue
        field[mask] = predict_tree_model(model_set.models[name], matrix[mask]).astype(np.float32)
    return field
