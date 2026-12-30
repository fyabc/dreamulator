"""Bound independent native relief work without changing the order of reductions."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Callable

_BLOCK_SIZE = 150000


def relief_blocks[Result](
    length: int, workers: int, evaluate: Callable[[slice], Result], *, size: int | None = None
) -> list[Result]:
    """Write disjoint slices in place and collect only small receipts in slice order."""
    step = size or _BLOCK_SIZE
    blocks = (slice(start, min(start + step, length)) for start in range(0, length, step))
    if workers <= 1 or length <= step:
        return list(map(evaluate, blocks))
    with ThreadPoolExecutor(max_workers=workers) as pool:
        return list(pool.map(evaluate, blocks))
