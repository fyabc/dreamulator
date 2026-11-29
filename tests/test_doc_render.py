"""Tests for dreamulator.doc_render — Jinja2 template rendering for world docs.

Covers the render_body semantics table (passthrough / degradation / source
echo), the filter set, parse_frontmatter, and one end-to-end anchor: a small
templated world document rendered against a built ``system_catalog.yaml``
through the entity-addressed fact context (``guard/facts.py``); its loading and
branch inheritance are tested in ``test_guard_facts.py``.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest
import yaml

from dreamulator.doc_render import (
    load_render_context,
    parse_frontmatter,
    render_body,
)

if TYPE_CHECKING:
    from pathlib import Path

# Synthetic context for render_body semantics tests. render_body is agnostic to
# the key structure, so arbitrary role-like keys are fine here — the real
# entity-addressed fact context is exercised via test_guard_facts.py and the
# anchor test at the bottom of this file.
CONTEXT: dict[str, object] = {
    "body": {
        "name": "Demo",
        "mass_earth": 1.2,
        "gravity_m_s2": 10.282,
        "axial_tilt_deg": 9.0,
    },
    "star": {"luminosity_sol": 0.0414, "ms_lifetime_gyr": 67.2803, "evolution_progress": 0.0877},
    "orbit": {"semi_major_axis_au": 0.2504, "period_days": 67.007},
    "derived": {"solar_day_days": 3.4157, "days_per_year": 19.62, "instellation_w_m2": 898.73},
    "satellite": {"orbital_period_days": 3.2451, "tidally_locked": True},
}


# ---------------------------------------------------------------------------
# render_body — semantics table
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("context", [None, CONTEXT])
def test_passthrough_without_markers(context: object) -> None:
    body = "# Title\n\nPlain markdown: 3.42 天, 67 d — no template markers at all.\n"
    text, rendered = render_body(body, context)
    assert text == body
    assert rendered is True


def test_normal_substitution() -> None:
    text, rendered = render_body("太阳日 {{ derived.solar_day_days | round2 }} 天", CONTEXT)
    assert text == "太阳日 3.42 天"
    assert rendered is True


def test_multi_section_substitution() -> None:
    template = (
        "{{ body.gravity_m_s2 | round2 }} / {{ orbit.period_days | round0 }} / "
        '{{ "%.2f" | format(body.mass_earth) }} / '
        "{{ satellite.orbital_period_days | hours | round0 }}h"
    )
    text, rendered = render_body(template, CONTEXT)
    assert text == "10.28 / 67 / 1.20 / 78h"
    assert rendered is True


def test_missing_section_echoes_full_chain() -> None:
    # Whole-section miss: the full attribute chain is echoed.
    context: dict[str, object] = {"body": {"name": "Earth"}}
    text, rendered = render_body("{{ satellite.orbital_period_days }}", context)
    assert text == "{{ satellite.orbital_period_days }}"
    assert rendered is True


def test_missing_deep_chain_does_not_crash() -> None:
    text, rendered = render_body("{{ satellite.moon.name }}", {})
    assert text == "{{ satellite.moon.name }}"
    assert rendered is True


def test_missing_key_on_existing_section_echoes_name() -> None:
    # When the parent mapping exists but the key is omitted, jinja reports
    # only the key name (the parent expression is not recoverable).
    text, rendered = render_body("{{ body.greenhouse_warming_k }}", CONTEXT)
    assert text == "{{ greenhouse_warming_k }}"
    assert rendered is True
    text, rendered = render_body("X {{ derived.nope }} Y", CONTEXT)
    assert text == "X {{ nope }} Y"
    assert rendered is True


def test_none_context_with_markers_degrades() -> None:
    body = "太阳日 {{ derived.solar_day_days }} 天"
    text, rendered = render_body(body, None)
    assert text == body
    assert rendered is False


def test_syntax_error_degrades() -> None:
    text, rendered = render_body("{{ unclosed", CONTEXT)
    assert text == "{{ unclosed"
    assert rendered is False


def test_sandbox_violation_degrades() -> None:
    text, rendered = render_body("{{ ''.__class__ }}", CONTEXT)
    assert text == "{{ ''.__class__ }}"
    assert rendered is False


def test_arithmetic_on_undefined_degrades() -> None:
    text, rendered = render_body("{{ nope + 1 }}", CONTEXT)
    assert text == "{{ nope + 1 }}"
    assert rendered is False


def test_trailing_newline_preserved() -> None:
    text, _ = render_body("x {{ body.mass_earth }}\n", CONTEXT)
    assert text == "x 1.2\n"


def test_comment_marker_counts_as_template() -> None:
    # {# ... #} marks a template: with context it is stripped by jinja.
    text, rendered = render_body("a{# comment #}b", CONTEXT)
    assert text == "ab"
    assert rendered is True


# ---------------------------------------------------------------------------
# Filters
# ---------------------------------------------------------------------------


def test_filter_round_values() -> None:
    assert render_body("{{ v | round0 }}", {"v": 67.007}) == ("67", True)
    assert render_body("{{ v | round1 }}", {"v": 19.62}) == ("19.6", True)
    assert render_body("{{ v | round2 }}", {"v": 3.4157}) == ("3.42", True)
    assert render_body("{{ v | round2 }}", {"v": 10.282}) == ("10.28", True)


def test_filter_hours() -> None:
    text, _ = render_body("{{ v | hours | round0 }}", {"v": 3.2451})
    assert text == "78"


def test_filter_pct() -> None:
    text, _ = render_body("{{ v | pct }}", {"v": 0.0877})
    assert text == "8.8%"


def test_builtin_format_fixed_decimals() -> None:
    text, _ = render_body('{{ "%.2f" | format(v) }}', {"v": 1.2})
    assert text == "1.20"


def test_builtin_round_precision() -> None:
    text, _ = render_body("{{ v | round(4) }}", {"v": 0.466493})
    assert text == "0.4665"


def test_filters_pass_through_undefined() -> None:
    text, rendered = render_body("{{ satellite.orbital_period_days | hours | round0 }}", {})
    assert text == "{{ satellite.orbital_period_days }}"
    assert rendered is True


def test_format_with_undefined_arg_echoes() -> None:
    text, rendered = render_body('{{ "%.2f" | format(body.mass_earth) }}', {})
    assert text == "{{ body.mass_earth }}"
    assert rendered is True


# ---------------------------------------------------------------------------
# parse_frontmatter
# ---------------------------------------------------------------------------


def test_parse_frontmatter_normal() -> None:
    text = '---\ntitle: "Doc"\ntags: [a, b]\n---\n\n# Body\n'
    fm, body = parse_frontmatter(text)
    assert fm == {"title": "Doc", "tags": ["a", "b"]}
    # The delimiter's ``\\s*`` consumes the blank line after ``---``
    # (identical regex to the previous worlds.py / export_static.py copies).
    assert body == "# Body\n"


def test_parse_frontmatter_absent() -> None:
    text = "# Just a body"
    fm, body = parse_frontmatter(text)
    assert fm == {}
    assert body == text


def test_parse_frontmatter_malformed_yaml() -> None:
    text = "---\ntitle: [unclosed\n---\nbody"
    fm, body = parse_frontmatter(text)
    assert fm == {}
    assert body == "body"


def test_frontmatter_placeholders_not_rendered() -> None:
    text = '---\ntitle: "{{ derived.solar_day_days }}"\n---\nbody {{ derived.solar_day_days }}'
    fm, body = parse_frontmatter(text)
    assert fm["title"] == "{{ derived.solar_day_days }}"  # literal, never rendered
    rendered_body, ok = render_body(body, CONTEXT)
    assert rendered_body == "body 3.4157"
    assert ok is True


# ---------------------------------------------------------------------------
# End-to-end anchor: a tiny world with one templated document
#
# This renders a document through the entity-addressed fact context built from
# a minimal ``system_catalog.yaml``, pinning the same placeholder/filter chain
# the real world documents use.
# ---------------------------------------------------------------------------

_ANCHOR_CATALOG: dict[str, object] = {
    "stars": [
        {"id": "star_test", "luminosity_sol": 0.1227, "mass_sol": 0.65, "temperature_k": 4365.0}
    ],
    "bodies": [
        {
            "id": "planet_test",
            "name": "Test Planet",
            "body_type": "planet",
            "parent_id": "star_test",
            "physical": {"mass_earth": 1.2, "radius_km": 6817.0, "gravity_m_s2": 10.282},
            "orbit": {"semi_major_axis_au": 0.3648, "period_days": 99.7025},
            "derived": {
                "solar_day_days": 3.2352,
                "days_per_year": 30.9,
                "instellation_w_m2": 1254.97,
            },
        }
    ],
}

_ANCHOR_DOC = """\
---
title: "Anchor"
---
太阳日 {{ entities.planet_test.solar_day_days | round2 }} 天
年长 {{ entities.planet_test.days_per_year | round2 }} 天
重力 {{ entities.planet_test.gravity_m_s2 | round2 }} m/s²
"""


def test_document_renders_anchored_values(tmp_path: Path) -> None:
    world = tmp_path / "anchor-world"
    doc_path = world / "layers" / "astronomy" / "input" / "anchor.md"
    catalog_path = world / "layers" / "astronomy" / "derived" / "system_catalog.yaml"
    doc_path.parent.mkdir(parents=True)
    catalog_path.parent.mkdir(parents=True)
    doc_path.write_text(_ANCHOR_DOC, encoding="utf-8")
    with catalog_path.open("w", encoding="utf-8") as f:
        yaml.safe_dump(_ANCHOR_CATALOG, f, allow_unicode=True)

    context = load_render_context(world)
    assert context is not None

    raw = doc_path.read_text(encoding="utf-8")
    _fm, body = parse_frontmatter(raw)
    text, rendered = render_body(body, context)

    assert rendered is True
    assert "{{" not in text
    assert "太阳日 3.24 天" in text
    assert "年长 30.9 天" in text
    assert "重力 10.28 m/s²" in text
