import gzip
import json
from pathlib import Path

import numpy as np
import pytest

from dreamulator.map.cube_display import cube_packet, display_source, encode_cube, padded_face
from dreamulator.map.cube_grid import pixel_stencils
from dreamulator.map.terrain_truth import truth_pixel_sha256


def decode(payload: bytes, size: int) -> np.ndarray:
    values = np.frombuffer(gzip.decompress(payload), "<u2").reshape(6, size + 2, size + 2)
    return values.cumsum(axis=2, dtype=np.uint16)


def test_all_rotated_edges_and_quantized_levels() -> None:
    size = 16
    codes = np.arange(6 * size**2, dtype=np.uint16).reshape(6, size, size)
    codes[0, 0, 0] = 65535
    padded = decode(encode_cube(codes, size), size)
    np.testing.assert_array_equal(padded[:, 1:-1, 1:-1], codes)
    for face in range(6):
        margin = padded_face(codes, face)
        for row, col in ((0, 4), (size - 1, 5), (7, 0), (3, size - 1)):
            centre = (face * size + row) * size + col
            stencil = pixel_stencils(np.array([centre]), size)[0]
            np.testing.assert_array_equal(
                margin[row : row + 3, col : col + 3], codes.ravel()[stencil]
            )
    preview = decode(encode_cube(codes, 4), 4)
    expected = codes.reshape(6, 4, 4, 4, 4).mean(axis=(2, 4)).round()
    np.testing.assert_array_equal(preview[:, 1:-1, 1:-1], expected)


def test_source_requires_matching_terrain_generation(tmp_path: Path) -> None:
    root = tmp_path / "base"
    child = tmp_path / "branch"
    (root / "terrain").mkdir(parents=True)
    codes = np.zeros((6, 8, 8), dtype=np.uint16)
    digest = truth_pixel_sha256(codes)
    truth = {
        "sha256": "a" * 64,
        "cube": {"projection": "eac-v1", "face_pixels": 8, "sha256": digest},
        "encoding": {"dtype": "uint16", "offset_m": -12000, "scale_m": 0.4},
    }
    meta = {"truth": {"hash": truth["sha256"]}}
    (root / "terrain/truth.json").write_text(json.dumps(truth), encoding="utf-8")
    assert display_source([root], meta) is None
    np.save(root / "terrain/truth.cube.npy", codes)
    parent = display_source([child, root], meta)
    assert parent and parent.source["preview"] == 8
    assert cube_packet(parent, digest, 8) == encode_cube(codes, 8)
    with pytest.raises(ValueError, match="Unavailable"):
        cube_packet(parent, digest, 4)
    with pytest.raises(ValueError, match="Unavailable"):
        cube_packet(parent, "b" * 64, 8)
    assert display_source([root], {"truth": {"hash": "b" * 64}}) is None
    (child / "terrain").mkdir(parents=True)
    (child / "terrain/truth.json").write_text("{}", encoding="utf-8")
    assert display_source([child, root], meta) is None
    np.save(root / "terrain/truth.cube.npy", codes + 1)
    with pytest.raises(ValueError, match="Corrupt"):
        cube_packet(parent, digest, 8)
