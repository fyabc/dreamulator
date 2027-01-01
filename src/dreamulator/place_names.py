"""Carry the original naming context into compact UI summaries."""

from typing import Any


def naming_traditions(document: dict[str, Any]) -> dict[str, str]:
    regions = (document.get("naming") or {}).get("regions") or []
    return {
        region["center_id"]: region["tradition"]
        for region in regions
        if region.get("center_id") and region.get("tradition")
    }


def name_context(site: dict[str, Any], traditions: dict[str, str]) -> dict[str, str]:
    fields = {}
    if name := site.get("name_zh"):
        fields["name_zh"] = name
    if tradition := traditions.get(site.get("naming_center_id", "")):
        fields["tradition"] = tradition
    return fields
