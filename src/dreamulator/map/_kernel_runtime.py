"""Select the acceleration available for kernels shared with Pyodide."""

import sys
from collections.abc import Callable

if sys.platform == "emscripten":
    prange = range

    def njit[Kernel: Callable[..., object]](**_options: object) -> Callable[[Kernel], Kernel]:
        """Run the same kernel in Python when LLVM JIT compilation is unavailable."""
        return lambda kernel: kernel

else:
    from numba import njit, prange

__all__ = ["njit", "prange"]
