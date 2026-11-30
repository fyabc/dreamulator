"""One Rich progress-bar style for every CLI stage.

The terrain, Lloyd and display loops used slightly different columns.  Keeping
the factory here makes the terminal output consistent without forcing library
modules to know about Rich's column classes.
"""

from __future__ import annotations

import sys
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from rich.progress import Progress


def make_progress(*, transient: bool = True) -> Progress:
    """Create the shared CLI progress bar (description, bar, count, ETA)."""
    from rich.progress import (
        BarColumn,
        MofNCompleteColumn,
        Progress,
        TextColumn,
        TimeRemainingColumn,
    )

    return Progress(
        TextColumn("[progress.description]{task.description}"),
        BarColumn(),
        MofNCompleteColumn(),
        TimeRemainingColumn(),
        transient=transient,
        disable=sys.platform in ("emscripten", "wasi"),
    )
