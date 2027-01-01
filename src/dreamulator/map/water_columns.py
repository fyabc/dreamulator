"""Keep root identities tied to NPY bytes, independent of their storage encoding."""

from __future__ import annotations

import gzip
import hashlib
import io
import zlib
from concurrent.futures import ThreadPoolExecutor
from typing import TYPE_CHECKING

import numpy as np

from dreamulator.utils.resources import cpu_quota

from .region_inputs import file_sha256

if TYPE_CHECKING:
    from pathlib import Path

_TYPES = {
    "active_months": "u1",
    "bodies": "i4",
    "receiver": "i4",
    "discharge_m3s": "f8",
    "catchment_km2": "f8",
}
_BLOCK = 2**20
_SHUFFLED = ("receiver", "discharge_m3s", "catchment_km2")
_SHUFFLE_SUFFIX = ".shuffle-v1.gz"


def column_path(directory: Path, name: str) -> Path:
    if name in _SHUFFLED:
        shuffled = directory / f"{name}{_SHUFFLE_SUFFIX}"
        if shuffled.is_file():
            return shuffled
    if name in _TYPES:
        packed = directory / f"{name}.npy.gz"
        if packed.is_file():
            return packed
    return directory / f"{name}.npy"


def _header(values: np.ndarray) -> bytes:
    stream = io.BytesIO()
    np.lib.format.write_array_header_1_0(stream, np.lib.format.header_data_from_array_1_0(values))
    return stream.getvalue()


def column_digest(values: np.ndarray) -> str:
    """Compute the canonical NPY identity without writing a redundant native column."""
    digest = hashlib.sha256(_header(values))
    digest.update(memoryview(values).cast("B"))
    return digest.hexdigest()


def write_columns(
    directory: Path, columns: dict[str, np.ndarray], *, native: bool
) -> dict[str, str]:
    """Write independent, single-member gzip streams with bounded per-thread buffers."""

    def write(name: str) -> tuple[str, str]:
        return name, _write_column(directory, name, columns[name], native=native)

    if not native:
        return dict(map(write, columns))
    with ThreadPoolExecutor(min(cpu_quota(), 4)) as pool:
        return dict(pool.map(write, columns))


def _write_column(directory: Path, name: str, values: np.ndarray, *, native: bool) -> str:
    path = directory / f"{name}.npy"
    if not native or name not in _TYPES:
        np.save(path, values, allow_pickle=False)
        return file_sha256(path)
    if values.dtype != _TYPES[name] or not values.flags.c_contiguous:
        raise ValueError(f"Unexpected layout for native water column: {name}")
    header = _header(values)
    digest = hashlib.sha256(header)
    data = memoryview(values).cast("B")
    shuffled = name in _SHUFFLED and len(data) >= _BLOCK
    suffix = _SHUFFLE_SUFFIX if shuffled else ".npy.gz"
    level = 5 if values.itemsize <= 4 else 1
    with (
        path.with_suffix(suffix).open("wb") as target,
        gzip.GzipFile(
            filename="", fileobj=target, mode="wb", compresslevel=level, mtime=0
        ) as stream,
    ):
        stream.write(header)
        for start in range(0, len(data), _BLOCK):
            part = data[start : start + _BLOCK]
            digest.update(part)
            if shuffled:
                stream.write(np.frombuffer(part, np.uint8).reshape(-1, values.itemsize).T.tobytes())
            else:
                stream.write(part)
    return digest.hexdigest()


def read_column(directory: Path, name: str, expected: str, size: int) -> np.ndarray:
    path = column_path(directory, name)
    error = f"Corrupt hydrology data: {name}"
    if path.suffix != ".gz":
        if file_sha256(path) != expected:
            raise ValueError(error)
        mapped: np.ndarray = np.load(path, mmap_mode="r", allow_pickle=False)
        return mapped
    if size < 2:
        raise ValueError(error)
    values = np.empty((6, size, size), dtype=_TYPES[name])
    header = _header(values)
    digest = hashlib.sha256(header)
    data = memoryview(values).cast("B")
    shuffled = path.name.endswith(_SHUFFLE_SUFFIX)
    try:
        with gzip.open(path, "rb") as stream:
            if stream.read(len(header)) != header:
                raise ValueError(error)
            for start in range(0, len(data), _BLOCK):
                part = data[start : start + _BLOCK]
                if shuffled:
                    block = stream.read(len(part))
                    if len(block) != len(part):
                        raise ValueError(error)
                    target = np.frombuffer(part, np.uint8).reshape(-1, values.itemsize)
                    target[:] = np.frombuffer(block, np.uint8).reshape(values.itemsize, -1).T
                elif stream.readinto(part) != len(part):
                    raise ValueError(error)
                digest.update(part)
            if stream.read(1) or digest.hexdigest() != expected:
                raise ValueError(error)
    except (EOFError, gzip.BadGzipFile, zlib.error) as exc:
        raise ValueError(error) from exc
    values.setflags(write=False)
    return values
