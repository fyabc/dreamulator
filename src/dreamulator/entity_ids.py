"""Stable entity identifiers and their URL-safe local keys.

Entity IDs use the slash-delimited form ``<domain>/<kind>/<local-key>``.
URLs, API path segments and default filenames carry only the final local key
(:func:`entity_url_key`); the full ID stays in data files and internal
references.  Display names never replace IDs: an author override lives in
``name`` and the presentation fallback appends the URL key to a tier label.
"""

from __future__ import annotations

import re

SETTLEMENT_ID_PREFIX = "civ/settlement/"
SETTLEMENT_ID_PATTERN = r"^civ/settlement/\d{6,}(?:-[a-z0-9]+)?$"

SETTLEMENT_TIER_LABELS_ZH: dict[str, str] = {
    "hamlet": "小村",
    "village": "村庄",
    "town": "镇",
    "city": "城市",
    "metropolis": "都会",
}


def entity_url_key(entity_id: str) -> str:
    """Return the final slash-delimited segment used in URLs and filenames."""
    key = entity_id.rsplit("/", 1)[-1]
    if not key:
        raise ValueError(f"Entity ID has an empty URL key: {entity_id!r}")
    return key


def settlement_id_for_cell(cell_id: int) -> str:
    """Canonical settlement ID anchored to a CVT cell id."""
    if cell_id < 0:
        raise ValueError(f"Settlement cell_id must be non-negative, got {cell_id}")
    return f"{SETTLEMENT_ID_PREFIX}{cell_id:06d}"


def is_settlement_id(value: str) -> bool:
    """Return whether ``value`` matches the canonical settlement ID form."""
    return re.fullmatch(SETTLEMENT_ID_PATTERN, value) is not None


def settlement_display_name(
    settlement_id: str,
    name: str | None,
    tier: str | None,
) -> str:
    """Resolve the display label for a settlement.

    An author-supplied ``name`` wins.  Otherwise the label is the Chinese
    tier label plus the ID's URL key (for example ``城市050088``), falling
    back to the URL key alone when the tier is unknown.
    """
    if name is not None and name.strip():
        return name.strip()
    key = entity_url_key(settlement_id)
    label = SETTLEMENT_TIER_LABELS_ZH.get(tier or "", "")
    return f"{label}{key}" if label else key
