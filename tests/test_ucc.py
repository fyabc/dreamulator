"""L0 tests for the UCC continuous descriptors (ucc-review §4.2 / §7 第一步).

These pin the *semantics* (time weights, rate→total, supply–demand edge cases,
applicability states) so the descriptors do not silently drop valid fields or
smuggle infinities into a class.
"""

from __future__ import annotations

import numpy as np
import pytest

from dreamulator.map.ucc import (
    MISSING_INPUT,
    NO_POSITIVE_DEMAND,
    NOT_APPLICABLE,
    OUT_OF_DOMAIN,
    PROFILE_V0,
    PROFILE_V1,
    THERMAL_CODE_LETTERS_V2,
    VALID,
    ClimateDescriptors,
    classify_v0,
    classify_v1,
    classify_v2,
    compute_descriptors,
    status_short,
)


def test_equal_bins_and_weighted_mean() -> None:
    # Unequal bins: the duration-weighted mean must use dt, not the plain mean.
    d = compute_descriptors(
        t=np.array([10.0, 20.0]),
        p_rate=np.array([1.0, 1.0]),
        dt=np.array([1.0, 3.0]),
    )
    assert d.t_mean == pytest.approx((10.0 * 1 + 20.0 * 3) / 4.0)  # 17.5, not 15.0
    assert d.t_range == 10.0
    assert d.p_total == pytest.approx(1.0 * 4.0)  # Σ P·Δt


def test_constant_temperature_keeps_precipitation_seasonality() -> None:
    # 恒温 (constant T): temperature stats are valid and flat, but the
    # precipitation concentration (seasonality) is preserved (§7 完成条件).
    t = np.full(4, 15.0)
    p = np.array([0.0, 0.0, 10.0, 10.0])  # strongly seasonal precipitation
    d = compute_descriptors(t, p)
    assert d.t_mean == 15.0
    assert d.t_range == 0.0
    assert d.concentration is not None and d.concentration > 0.0


def test_missing_pet_does_not_drop_temperature() -> None:
    # 缺需求 (§4.4): AI/deficit are missing, but temperature/precipitation stay.
    d = compute_descriptors(np.array([10.0, 20.0]), np.array([1.0, 1.0]), et_rate=None)
    assert d.ai is None and d.ai_status == MISSING_INPUT
    assert d.deficit is None and d.deficit_status == MISSING_INPUT
    assert d.t_mean == 15.0 and d.p_total == 2.0  # valid fields survive


def test_supply_demand_edge_cases() -> None:
    # P=0, Eref>0 → AI=0 (valid).
    d = compute_descriptors(np.array([10.0]), np.array([0.0]), et_rate=np.array([1.0]))
    assert d.ai == 0.0 and d.ai_status == VALID
    # P=Eref=0 → AI undefined.
    d = compute_descriptors(np.array([10.0]), np.array([0.0]), et_rate=np.array([0.0]))
    assert d.ai is None and d.ai_status == NOT_APPLICABLE
    # P>0, Eref=0 → "no positive demand", not inf.
    d = compute_descriptors(np.array([10.0]), np.array([1.0]), et_rate=np.array([0.0]))
    assert d.ai is None and d.ai_status == NO_POSITIVE_DEMAND


def test_demand_out_of_domain_below_freeze() -> None:
    # No bin above freezing (ice cap): the Hamon reference demand — an empirical
    # liquid-water formula — leaves its validity domain; AI/deficit report
    # out_of_domain instead of a meaningless inflated ratio (南极「湿润」反例).
    t_cold = np.array([-30.0, -10.0])
    p_some = np.array([5.0, 5.0])
    et_tiny = np.array([0.1, 0.2])
    d = compute_descriptors(t_cold, p_some, et_rate=et_tiny)
    assert d.ai is None and d.ai_status == OUT_OF_DOMAIN
    assert d.deficit is None and d.deficit_status == OUT_OF_DOMAIN
    # t_max exactly at the freeze threshold → still in domain (strict <).
    d = compute_descriptors(np.array([-10.0, 0.0]), p_some, et_rate=et_tiny)
    assert d.ai is not None and d.ai_status == VALID
    # missing PET is the stronger statement — the gate must not overwrite it.
    d = compute_descriptors(t_cold, p_some, et_rate=None)
    assert d.ai_status == MISSING_INPUT and d.deficit_status == MISSING_INPUT


def test_seasonal_deficit() -> None:
    # P >= Eref everywhere → deficit 0 (no same-period shortfall).
    d = compute_descriptors(np.array([10.0]), np.array([2.0]), et_rate=np.array([1.0]))
    assert d.deficit == 0.0 and d.deficit_status == VALID
    # P=0, Eref=1 → deficit 1 (full shortfall).
    d = compute_descriptors(np.array([10.0]), np.array([0.0]), et_rate=np.array([1.0]))
    assert d.deficit == 1.0


def test_same_ai_phase_pair_deficit_diverges() -> None:
    # 同 AI 同步/错季反例对 (§4.2/§5.2): two series with identical annual AI but
    # opposite P–Eref phase differ in deficit — only the out-of-phase one earns
    # the water_stress modifier.  The annual supply–demand ratio structurally
    # cannot see this difference; the deficit must.
    et = np.array([1.0, 3.0, 1.0, 3.0])
    p_in_phase = np.array([1.0, 3.0, 1.0, 3.0])  # P tracks Eref: AI=1, deficit=0
    p_anti_phase = np.array([3.0, 1.0, 3.0, 1.0])  # same AI=1, deficit=0.5
    d1 = compute_descriptors(np.full(4, 20.0), p_in_phase, et)
    d2 = compute_descriptors(np.full(4, 20.0), p_anti_phase, et)
    assert d1.ai == pytest.approx(1.0) and d2.ai == pytest.approx(1.0)
    assert d1.deficit == pytest.approx(0.0)
    assert d2.deficit == pytest.approx(0.5)
    c1, c2 = classify_v1(d1, is_land=True), classify_v1(d2, is_land=True)
    assert c1.supply == c2.supply == "humid"  # main class identical
    assert c1.water_stress is False and c2.water_stress is True  # modifier separates


def test_concentration_uniform_and_undefined() -> None:
    # Uniform precipitation → concentration 0.
    d = compute_descriptors(np.array([10.0] * 4), np.array([1.0] * 4))
    assert d.concentration == pytest.approx(0.0)
    # No precipitation → concentration undefined (not 0).
    d = compute_descriptors(np.array([10.0] * 4), np.array([0.0] * 4))
    assert d.concentration is None


def test_below_freeze_fraction() -> None:
    d = compute_descriptors(np.array([-5.0, -1.0, 5.0, 15.0]), np.array([1.0] * 4))
    assert d.t_below_frac == pytest.approx(0.5)  # two of four bins below 0°C


# ---------------------------------------------------------------------------
# L1: classification profile v0 (ucc-review §4.3 / §7 第二步 — frozen
# thresholds, boundary behaviour, partial validity)
# ---------------------------------------------------------------------------


def _desc(t: list[float], p: list[float], et: list[float] | None = None) -> ClimateDescriptors:
    et_arr = None if et is None else np.array(et)
    return compute_descriptors(np.array(t), np.array(p), et_arr)


def test_v0_thermal_band_boundaries() -> None:
    # t_max exactly 10 °C is NOT polar (strict <); t_min exactly −3 is NOT cold;
    # t_min exactly 18 IS tropical.
    d = _desc([9.0, 10.0], [1.0, 1.0], [2.0, 2.0])  # t_max=10, t_min=9
    assert classify_v0(d, is_land=True).thermal == "temperate"
    d = _desc([-3.0, 15.0], [1.0, 1.0], [2.0, 2.0])  # t_min=-3 boundary
    assert classify_v0(d, is_land=True).thermal == "temperate"
    d = _desc([18.0, 25.0], [1.0, 1.0], [2.0, 2.0])  # t_min=18 boundary
    assert classify_v0(d, is_land=True).thermal == "tropical"
    d = _desc([-30.0, 9.9], [1.0, 1.0], [0.5, 0.5])  # t_max<10 → polar
    assert classify_v0(d, is_land=True).thermal == "polar"
    d = _desc([-10.0, 15.0], [1.0, 1.0], [1.0, 1.0])  # t_min<−3, t_max≥10 → cold
    assert classify_v0(d, is_land=True).thermal == "cold"


def test_v0_supply_band_boundaries() -> None:
    # AI = P/Eref; boundaries 0.5 and 1.0 (digitize semantics: edge → upper band).
    d = _desc([20.0, 20.0], [0.5, 0.5], [1.0, 1.0])  # AI = 0.5 → transitional
    assert classify_v0(d, is_land=True).supply == "transitional"
    d = _desc([20.0, 20.0], [1.0, 1.0], [1.0, 1.0])  # AI = 1.0 → humid
    assert classify_v0(d, is_land=True).supply == "humid"
    d = _desc([20.0, 20.0], [0.4, 0.4], [1.0, 1.0])  # AI = 0.4 → arid
    assert classify_v0(d, is_land=True).supply == "arid"


def test_v0_ocean_supply_not_applicable() -> None:
    # Ocean keeps its thermal band; the land wet/dry axis is not applicable.
    d = _desc([20.0, 22.0], [0.1, 0.1], [1.0, 1.0])  # would be arid on land
    c = classify_v0(d, is_land=False)
    assert c.thermal == "tropical"
    assert c.supply is None and c.supply_status == NOT_APPLICABLE
    assert c.label == "tropical"
    assert c.water_stress is None


def test_v0_partial_validity_propagates() -> None:
    # Missing PET on land: temperature band survives, supply carries the status.
    d = _desc([5.0, 15.0], [1.0, 1.0], et=None)
    c = classify_v0(d, is_land=True)
    assert c.thermal == "temperate"
    assert c.supply is None and c.supply_status == MISSING_INPUT
    assert c.water_stress is None
    # P=Eref=0 → AI not_applicable propagates (not a fake "arid").
    d = _desc([-5.0, 15.0], [0.0, 0.0], [0.0, 0.0])
    c = classify_v0(d, is_land=True)
    assert c.thermal == "cold"
    assert c.supply is None and c.supply_status == NOT_APPLICABLE
    # Ice cap (no month above freezing): demand out of domain → supply carries it.
    d = _desc([-30.0, -10.0], [5.0, 5.0], [0.1, 0.2])
    c = classify_v0(d, is_land=True)
    assert c.thermal == "polar"
    assert c.supply is None and c.supply_status == OUT_OF_DOMAIN
    assert c.label == "polar"


def test_v0_modifiers() -> None:
    # continental: t_range ≥ 25 °C.
    d = _desc([-5.0, 20.0], [1.0, 1.0], [1.0, 1.0])  # range 25 → boundary True
    assert classify_v0(d, is_land=True).continental is True
    d = _desc([-5.1, 20.0], [1.0, 1.0], [1.0, 1.0])  # range 25.1 → True
    assert classify_v0(d, is_land=True).continental is True
    d = _desc([0.0, 24.9], [1.0, 1.0], [1.0, 1.0])  # range 24.9 → False
    assert classify_v0(d, is_land=True).continental is False
    # water_stress: deficit ≥ 0.5 (P half of Eref, all in the same bins).
    d = _desc([20.0, 20.0], [0.5, 0.5], [1.0, 1.0])  # deficit = 0.5 → True
    assert classify_v0(d, is_land=True).water_stress is True
    d = _desc([20.0, 20.0], [2.0, 2.0], [1.0, 1.0])  # deficit = 0 → False
    assert classify_v0(d, is_land=True).water_stress is False


def test_v0_constant_temperature_classifies() -> None:
    # 恒温 (§3.1): thermal band still applies; continental is False (range 0).
    d = _desc([25.0] * 4, [1.0] * 4, [0.5] * 4)
    c = classify_v0(d, is_land=True)
    assert c.thermal == "tropical"
    assert c.supply == "humid"  # AI = 2
    assert c.continental is False
    assert c.profile == PROFILE_V0


def test_short_codes() -> None:
    # Compact display codes: thermal uppercase + supply lowercase; ocean "o";
    # land n/a bare letter; modifiers after a hyphen (x = continental,
    # w = water stress).  NOT Köppen letters.
    assert classify_v0(_desc([25.0] * 2, [2.0] * 2, [1.0] * 2), is_land=True).code == "Rh"
    assert classify_v0(_desc([-30.0, -10.0], [5.0, 5.0], [0.1, 0.2]), is_land=True).code == "Pn"
    assert classify_v0(_desc([20.0, 22.0], [1.0, 1.0], [1.0, 1.0]), is_land=False).code == "Ro"
    # range 30 → continental; deficit 0.6 → water stress; AI 0.4 → arid (v0)
    d = _desc([-5.0, 25.0], [0.4, 0.4], [1.0, 1.0])
    assert classify_v0(d, is_land=True).code == "Ca-xw"
    assert classify_v1(d, is_land=True).code == "Cs-xw"  # v1 splits arid at 0.2


def test_status_short_codes() -> None:
    # Table-cell short forms (doc legend explains them); unmapped passes through.
    assert status_short(OUT_OF_DOMAIN) == "OOD"
    assert status_short(MISSING_INPUT) == "MI"
    assert status_short(VALID) == VALID


def test_v1_splits_arid_at_02() -> None:
    # v1 = v0 + arid split at AI = 0.2 (desert core vs steppe margin).
    def supply_for(ai: float) -> str | None:
        d = _desc([20.0, 20.0], [ai, ai], [1.0, 1.0])
        return classify_v1(d, is_land=True).supply

    assert supply_for(0.19) == "arid"
    assert supply_for(0.2) == "semi_arid"  # edge → upper band (digitize semantics)
    assert supply_for(0.49) == "semi_arid"
    assert supply_for(0.5) == "transitional"
    assert supply_for(1.0) == "humid"
    # Thermal bands and modifiers unchanged from v0.
    d = _desc([20.0, 20.0], [0.3, 0.3], [1.0, 1.0])
    c0, c1 = classify_v0(d, is_land=True), classify_v1(d, is_land=True)
    assert c0.thermal == c1.thermal and c0.continental == c1.continental
    assert c0.water_stress == c1.water_stress
    assert c0.supply == "arid" and c1.supply == "semi_arid"  # the only divergence
    assert c1.profile == PROFILE_V1


# ---------------------------------------------------------------------------
# v2-α descriptors: seasonal-shape harmonics, rain–demand phase, hot-side gate
# ---------------------------------------------------------------------------


def test_harmonics_unimodal_vs_bimodal() -> None:
    # Shape, not just strength: a single wet season and two opposite wet
    # seasons can carry similar concentration C_TV but must separate in the
    # harmonic amplitudes (C_TV's known blind spot, specification §6).
    # NB a *delta* spike has every harmonic at amplitude 1 — the bimodality
    # discriminator is the comparison (R2 > R1), never R2 alone.
    m = 12
    t = np.full(m, 20.0)
    p_uni = np.zeros(m)
    p_uni[2:5] = 4.0  # one wet season spread over ~3 months
    p_bi = np.zeros(m)
    p_bi[0] = 6.0
    p_bi[6] = 6.0  # two wet seasons half a cycle apart
    p_spike = np.zeros(m)
    p_spike[3] = 12.0  # single-month spike: R1 = R2 = 1, not bimodal

    d_u = compute_descriptors(t, p_uni)
    d_b = compute_descriptors(t, p_bi)
    d_s = compute_descriptors(t, p_spike)
    assert d_u.p_harmonic1 is not None and d_u.p_harmonic1 > 0.85
    assert d_u.p_harmonic2 is not None and d_u.p_harmonic2 < 0.75
    assert d_u.p_harmonic2 < d_u.p_harmonic1  # unimodal: first harmonic dominates
    assert d_b.p_harmonic2 is not None and d_b.p_harmonic2 > 0.9
    assert d_b.p_harmonic1 is not None and d_b.p_harmonic1 < 0.2
    assert d_s.p_harmonic1 == pytest.approx(1.0) and d_s.p_harmonic2 == pytest.approx(1.0)
    assert d_s.p_harmonic2 <= d_s.p_harmonic1 + 1e-9  # spike is not bimodal
    # No precipitation at all → shape is undefined (None, matching concentration)
    d_zero = compute_descriptors(t, np.zeros(m))
    assert d_zero.p_harmonic1 is None and d_zero.p_harmonic2 is None
    assert d_zero.concentration is None


def test_phase_monsoon_vs_mediterranean() -> None:
    # Same demand peak, rain with it vs rain half a cycle away: the signed
    # phase separates 雨热同季 (monsoon) from 雨热反季 (Mediterranean), which
    # the v1 descriptors cannot (§7.2's pair shares AI and diverges only in
    # deficit; these two can even share deficit).
    m = 12
    t = np.full(m, 20.0)
    et = np.zeros(m)
    et[6] = 12.0  # demand peaks in bin 6

    p_monsoon = np.zeros(m)
    p_monsoon[6] = 12.0  # rain with demand
    p_medi = np.zeros(m)
    p_medi[0] = 12.0  # rain half a cycle away

    d_m = compute_descriptors(t, p_monsoon, et_rate=et)
    d_x = compute_descriptors(t, p_medi, et_rate=et)
    assert d_m.p_phase_status == VALID
    assert d_m.p_phase is not None and abs(d_m.p_phase) < 0.05  # ≈0 → in phase
    assert d_x.p_phase is not None and abs(d_x.p_phase) > 0.45  # ≈±0.5 → anti-phase


def test_phase_partial_validity() -> None:
    m = 12
    et = np.zeros(m)
    et[6] = 12.0
    p_flat = np.full(m, 1.0)  # uniform rain: no dominant cycle → NA
    p_seasonal = np.zeros(m)
    p_seasonal[6] = 12.0
    et_flat = np.full(m, 1.0)  # uniform demand (constant T world): NA too

    d = compute_descriptors(np.full(m, 20.0), p_flat, et_rate=et)
    assert d.p_phase is None and d.p_phase_status == NOT_APPLICABLE

    # Constant-temperature world with seasonal rain: the rain season itself
    # survives (harmonics valid) but phase against demand is NA (§7.1:
    # 恒温 ≠ 无季节 — but there is no demand season to be out of phase with).
    d = compute_descriptors(np.full(m, 20.0), p_seasonal, et_rate=et_flat)
    assert d.p_harmonic1 is not None and d.p_harmonic1 > 0.9
    assert d.p_phase is None and d.p_phase_status == NOT_APPLICABLE

    # No demand series at all → missing_input; no rain → NA.
    d = compute_descriptors(np.full(m, 20.0), p_seasonal, et_rate=None)
    assert d.p_phase is None and d.p_phase_status == MISSING_INPUT
    d = compute_descriptors(np.full(m, 20.0), np.zeros(m), et_rate=et)
    assert d.p_phase is None and d.p_phase_status == NOT_APPLICABLE


def test_hot_side_domain_gate() -> None:
    # Symmetric with the cold-side freeze rule: a year with *no* bin mean
    # below HOT_DOMAIN_GATE_C is beyond the Hamon calibration envelope —
    # the supply–demand family (AI, deficit, phase) refuses to report.
    m = 12
    t_hot = np.full(m, 60.0)  # Venus-like: every bin above the gate
    p = np.full(m, 1.0)
    et = np.full(m, 2.0)
    d = compute_descriptors(t_hot, p, et_rate=et)
    assert d.ai is None and d.ai_status == OUT_OF_DOMAIN
    assert d.deficit is None and d.deficit_status == OUT_OF_DOMAIN
    assert d.p_phase is None and d.p_phase_status == OUT_OF_DOMAIN
    # Temperature/precipitation/shape fields survive the gate.
    assert d.t_mean == 60.0 and d.p_total == m
    assert d.p_harmonic1 is not None

    # Just below the gate everywhere → still in domain (boundary check).
    d = compute_descriptors(np.full(m, 34.9), p, et_rate=et)
    assert d.ai is not None and d.ai_status == VALID

    # Mixed year (one bin dips below the gate) → not gated.
    t_mixed = np.full(m, 40.0)
    t_mixed[0] = 20.0
    d = compute_descriptors(t_mixed, p, et_rate=et)
    assert d.ai is not None and d.ai_status == VALID


# ---------------------------------------------------------------------------
# profile v2: alphabet rework + seasonality suffix letters
# ---------------------------------------------------------------------------


def test_v2_alphabet_and_grammar() -> None:
    # Köppen-direction thermal letters with B permanently blank; modifiers
    # l (陆) / g (干季); grammar {thermal}{supply}-{mods}{shape}{phase}.
    d = compute_descriptors(
        np.array([10.0, 22.0] * 6),  # t_min 10 ≥ ... temperate; mild season
        np.full(12, 1.0),
        et_rate=np.full(12, 1.0),
        dt=np.full(12, 30.4375),
    )
    c = classify_v2(d, is_land=True)
    assert c.thermal == "temperate"
    assert c.code[0] == "C"  # temperate → C (Köppen-direction, not T)
    # Venus-like hothouse: tropical + OOD supply → "An" under the hot gate.
    d_hot = compute_descriptors(np.full(12, 60.0), np.full(12, 1.0), et_rate=np.full(12, 2.0))
    c_hot = classify_v2(d_hot, is_land=True)
    assert c_hot.thermal == "tropical" and c_hot.code == "An"
    # Polar ocean → Eo; B never appears in any thermal letter.
    assert THERMAL_CODE_LETTERS_V2["tropical"] == "A"
    assert THERMAL_CODE_LETTERS_V2["temperate"] == "C"
    assert THERMAL_CODE_LETTERS_V2["cold"] == "D"
    assert THERMAL_CODE_LETTERS_V2["polar"] == "E"
    assert "B" not in THERMAL_CODE_LETTERS_V2.values()
    # Supply ladder a/p/t/u — alphabetically ascending with wetness; s and h
    # are retired (Köppen Cs echo / suffix-h double duty).
    from dreamulator.map.ucc import SUPPLY_CODE_LETTERS_V2

    assert SUPPLY_CODE_LETTERS_V2 == {
        "arid": "a",
        "semi_arid": "p",
        "transitional": "t",
        "humid": "u",
    }
    d_humid = compute_descriptors(
        np.full(12, 20.0), np.full(12, 2.0), et_rate=np.full(12, 1.0), dt=np.full(12, 30.0)
    )
    assert classify_v2(d_humid, is_land=True).code[1] == "u"


def test_v2_seasonality_suffix_letters() -> None:
    m = 12
    et = np.zeros(m)
    et[6] = 12.0  # single-peak demand in bin 6 (strong first harmonic)

    def make(p: np.ndarray, t_lo: float, t_hi: float) -> ClimateDescriptors:
        t = np.linspace(t_lo, t_hi, m)  # thermal band set-up only
        return compute_descriptors(t, p, et_rate=et, dt=np.full(m, 30.4375))

    # Monsoon: single wet season with the demand peak, strong season → m + h
    # (aligned P and demand → no deficit → no g).
    p_monsoon = np.zeros(m)
    p_monsoon[6] = 12.0
    d = make(p_monsoon, 5.0, 25.0)
    c = classify_v2(d, is_land=True)
    assert c.shape == "unimodal" and c.phase == "in_phase"
    assert c.code.endswith("Smh")

    # Mediterranean mirror: wet season half a cycle away → m + o (misalignment
    # also earns the g dry-season modifier, so the suffix reads "-gmo").
    p_medi = np.zeros(m)
    p_medi[0] = 12.0
    d = make(p_medi, 5.0, 25.0)
    c = classify_v2(d, is_land=True)
    assert c.shape == "unimodal" and c.phase == "anti_phase"
    assert c.code.endswith("Sgmo")

    # Uniform rain: C_TV below the gate → shape silent (no "u" letter), phase NA.
    d = make(np.full(m, 1.0), 5.0, 25.0)
    c = classify_v2(d, is_land=True)
    assert c.shape is None and c.phase is None
    assert "-" not in c.code or c.code.split("-")[1] in ("Sl", "Sg", "Slg")

    # Bimodal wet seasons → d letter (Kashmir-type double rain peak).
    p_bi = np.zeros(m)
    p_bi[0] = 6.0
    p_bi[6] = 6.0
    d = make(p_bi, 5.0, 25.0)
    c = classify_v2(d, is_land=True)
    assert c.shape == "bimodal" and c.phase is None  # R1 → 0: phase gate blocks
    assert c.code.endswith("Sgd")

    # Suffixes never change the main class: same thermal/supply as v1.
    d = make(p_monsoon, 5.0, 25.0)
    c1 = classify_v1(d, is_land=True)
    c2 = classify_v2(d, is_land=True)
    assert c1.thermal == c2.thermal and c1.supply == c2.supply


def test_v2_modifier_letters_renamed() -> None:
    # continental → l (x avoided as the wildcard convention); water_stress → g.
    t = np.array([0.0, 40.0] * 6)  # t_range 40 → continental
    p = np.array([0.0, 4.0] * 6)  # deficit against demand → likely g
    et = np.array([4.0, 0.1] * 6)  # demand in the cold half (anti-phase set-up)
    d = compute_descriptors(t, p, et_rate=et, dt=np.full(12, 30.4375))
    c = classify_v2(d, is_land=True)
    assert c.continental and "l" in c.code
    if c.water_stress:
        assert "g" in c.code and "w" not in c.code and "x" not in c.code


# ---------------------------------------------------------------------------
# v2 world-level climate state (axis F) + the -H highland modifier
# ---------------------------------------------------------------------------


def test_climate_states_vocabulary() -> None:
    # Axis F vocabulary (world-archive declaration, not a per-cell axis).
    from dreamulator.map.ucc import CLIMATE_STATES

    assert CLIMATE_STATES == (
        "temperate",
        "runaway_greenhouse",
        "thin_co2_cold",
        "methane_hydrology",
        "airless",
    )


def test_highland_modifier_band_change() -> None:
    # design-anchors §3.7: reducing the bin extremes to sea level with the
    # declared lapse rate moves this cell to a *different* thermal band → the
    # band is elevation-made → -H.  Main class never changes.
    m = 12
    t = np.array([2.0, 12.0] * 6)  # t_min 2 ≥ −3, t_max 12 ≥ 10 → temperate
    p = np.full(m, 1.0)
    et = np.full(m, 1.0)
    d = compute_descriptors(t, p, et_rate=et)
    c_plain = classify_v2(d, is_land=True)
    assert c_plain.thermal == "temperate" and not c_plain.highland

    # Same cell at 5 km with the Earth ISA lapse (6.5 K/km): the counterfactual
    # sea-level t_min = 2 + 32.5 = 34.5 ≥ 18 → tropical → -H fires.
    c_alt = classify_v2(d, is_land=True, elevation_m=5000.0, lapse_rate_c_per_km=6.5)
    assert c_alt.highland is True
    assert c_alt.thermal == "temperate"  # cause marker only — band unchanged
    assert "-H" in c_alt.code
    assert c_plain.code == c_alt.code.replace("-H", "")  # pure suffix insertion

    # Depression is symmetric: a temperate cell in a −3 km basin whose
    # sea-level reduction crosses the 10 °C node downward also earns the
    # marker (t_max 11 − 19.5 = −8.5 < 10 → polar).
    t_dep = np.array([-2.0, 11.0] * 6)
    d_dep = compute_descriptors(t_dep, p, et_rate=et)
    c_dep = classify_v2(d_dep, is_land=True, elevation_m=-3000.0, lapse_rate_c_per_km=6.5)
    assert c_dep.highland is True and c_dep.thermal == "temperate"


def test_highland_no_fire_cases() -> None:
    m = 12
    p = np.full(m, 1.0)
    et = np.full(m, 2.0)

    # Venus-like: every bin far inside the tropical band — no threshold lies
    # between 408 and 469 °C, so even an 11 km Maxwell at 8 K/km (+88 K)
    # cannot change the band (the taxonomy's "highland/lowland split" line
    # does not survive the strict criterion; documented as the known blind
    # spot — elevation stays a descriptor-layer story there).
    d_hot = compute_descriptors(np.full(m, 430.0), p, et_rate=et)
    c_hot = classify_v2(d_hot, is_land=True, elevation_m=11_000.0, lapse_rate_c_per_km=8.0)
    assert c_hot.thermal == "tropical" and c_hot.highland is False

    # Ocean cells never carry the marker (a submarine "sea level" is
    # meaningless), and airless worlds declare no lapse rate at all.
    d = compute_descriptors(np.array([2.0, 12.0] * 6), p, et_rate=et)
    c_ocean = classify_v2(d, is_land=False, elevation_m=5000.0, lapse_rate_c_per_km=6.5)
    assert c_ocean.highland is False
    assert classify_v2(d, is_land=True, elevation_m=5000.0).highland is False
    assert classify_v2(d, is_land=True, lapse_rate_c_per_km=6.5).highland is False


def test_yearly_cell_arrays_highland_bit() -> None:
    # The shared per-cell writer encodes -H as modifiers bit 2 (bit 0
    # continental, bit 1 water_stress) and leaves the payload keys in the
    # climate_yearly.msgpack vocabulary.
    from dreamulator.map.ucc import yearly_cell_arrays

    t = np.tile(np.array([2.0, 12.0] * 6), (2, 1))  # (2, 12)
    p = np.full((2, 12), 1.0)
    et = np.full((2, 12), 1.0)
    arrays = yearly_cell_arrays(
        t,
        p,
        et,
        is_land=np.array([True, False]),
        elevation_m=np.array([5000.0, 5000.0]),
        lapse_rate_c_per_km=6.5,
    )
    assert arrays["ucc_modifiers"].dtype == np.uint8
    assert arrays["ucc_modifiers"][0] & 4  # land at 5 km → highland bit
    assert not arrays["ucc_modifiers"][1] & 4  # ocean → never
    assert arrays["ucc_thermal"].shape == (2,)
    assert arrays["ai"][0] == pytest.approx(1.0)


def test_yearly_batch_keeps_independent_missing_demand_and_ocean_slots() -> None:
    from dreamulator.map.ucc import STATUS_CODES, yearly_cell_arrays

    temperature = np.repeat(np.array([[20.0], [-5.0], [20.0]]), 12, axis=1)
    rain = np.ones_like(temperature)
    demand = np.repeat(np.array([[0.0], [1.0], [1.0]]), 12, axis=1)
    land = np.array([True, True, False])

    data = yearly_cell_arrays(temperature, rain, demand, land)
    assert tuple(STATUS_CODES[code] for code in data["ai_status"]) == (
        "no_positive_demand",
        "out_of_domain",
        "valid",
    )
    assert tuple(STATUS_CODES[code] for code in data["ucc_supply_status"]) == (
        "no_positive_demand",
        "out_of_domain",
        "not_applicable",
    )
    np.testing.assert_array_equal(data["ucc_supply"], 255)
    np.testing.assert_array_equal(data["p_total_mm"], 12)
    without_demand = yearly_cell_arrays(temperature, rain, None, land)
    assert all(STATUS_CODES[code] == "missing_input" for code in without_demand["ai_status"])


# ---------------------------------------------------------------------------
# zone grammar: parse_ucc_code (§5.4) — structure, rejection, round trip
# ---------------------------------------------------------------------------


def test_zone_grammar_parse_valid() -> None:
    from dreamulator.map.ucc import parse_ucc_code

    p = parse_ucc_code("Dp-Slgmo-H")
    assert p.thermal == "cold" and p.supply == "semi_arid"
    assert p.continental and p.water_stress
    assert p.shape == "unimodal" and p.phase == "anti_phase" and p.highland
    p_an = parse_ucc_code("An")
    assert p_an.thermal == "tropical" and p_an.supply is None and p_an.slot == "n"
    p_eo = parse_ucc_code("Eo")
    assert p_eo.thermal == "polar" and p_eo.slot == "o"
    p_ct = parse_ucc_code("Ct-Smo")
    assert p_ct.supply == "transitional" and p_ct.phase == "anti_phase"
    assert not p_ct.continental and not p_ct.water_stress
    p_dt = parse_ucc_code("Dt-H")
    assert p_dt.highland and p_dt.shape is None and p_dt.phase is None


def test_zone_grammar_parse_rejects() -> None:
    import pytest as _pytest

    from dreamulator.map.ucc import UCCGrammarError, parse_ucc_code

    for bad in (
        "Bt",  # B globally retired
        "Xt",  # unknown thermal letter
        "Dq",  # unknown supply letter
        "Dp-S",  # seasonality zone must carry at least one letter
        "Dp-Sml",  # followers out of canonical order
        "Dp-Smd",  # m and d share a rank — both cannot appear
        "Dp-Sx",  # unknown seasonality letter
        "Dp-SM",  # uppercase follower
        "Dp-Hl",  # H zone has no followers in the registry
        "Dp-H-Sl",  # zones out of registry order
        "Dp-Sl-Sg",  # duplicate zone
        "Dp-",  # empty zone
        "D",  # main segment length
        "",  # nothing
    ):
        with _pytest.raises(UCCGrammarError):
            parse_ucc_code(bad)


def test_zone_grammar_round_trip() -> None:
    # classify → code → parse → render must be the identity, and the parsed
    # fields must equal the classified ones (the grammar has one renderer).
    from dreamulator.map.ucc import parse_ucc_code

    m = 12
    et_peak = np.zeros(m)
    et_peak[6] = 12.0
    cases = [
        (np.linspace(5.0, 25.0, m), np.full(m, 1.0), et_peak, None, None),  # uniform
        (np.linspace(5.0, 25.0, m), _peak(m, 6), et_peak, None, None),  # monsoon
        (np.linspace(5.0, 25.0, m), _peak(m, 0), et_peak, None, None),  # mediterranean
        (np.linspace(0.0, 40.0, m), _peak(m, 6), et_peak, 5000.0, 6.5),  # highland + l
        (np.full(m, 60.0), np.full(m, 1.0), np.full(m, 2.0), None, None),  # Venus-like An
        (np.array([2.0, 12.0] * 6), np.full(m, 1.0), np.full(m, 1.0), 5000.0, 6.5),  # -H
    ]
    for t, p, et, z, lapse in cases:
        d = compute_descriptors(np.asarray(t), np.asarray(p), et_rate=np.asarray(et))
        cls = classify_v2(d, is_land=True, elevation_m=z, lapse_rate_c_per_km=lapse)
        parts = parse_ucc_code(cls.code)
        assert parts.render() == cls.code
        assert parts.thermal == cls.thermal and parts.supply == cls.supply
        assert parts.continental == cls.continental
        assert bool(parts.water_stress) == bool(cls.water_stress)
        assert parts.shape == cls.shape and parts.phase == cls.phase
        assert parts.highland == cls.highland


def _peak(m: int, idx: int) -> np.ndarray:
    arr = np.zeros(m)
    arr[idx] = 12.0
    return arr


def test_extension_slot_reserved() -> None:
    # Reserved hatch (§5.4): braced lowercase words ride in the S zone after
    # its registered letters, alphabetically.  No vocabulary is registered —
    # classify never emits them; the parser accepts and round-trips them.
    from dreamulator.map.ucc import parse_ucc_code

    p = parse_ucc_code("Ct-Smo{melt}")
    assert p.extensions == ("melt",)
    assert p.render() == "Ct-Smo{melt}"  # round trip preserves the token
    p2 = parse_ucc_code("Dp-Slgh{a}{b}")  # extensions rank after ALL registered letters
    assert p2.extensions == ("a", "b") and p2.phase == "in_phase"
    assert parse_ucc_code("An").extensions == ()  # zone-free codes stay clean
    # classify never emits extensions; render of a parts-with-extensions works
    cls = classify_v2(compute_descriptors(np.full(12, 20.0), np.full(12, 1.0)), is_land=True)
    assert parse_ucc_code(cls.code).extensions == ()

    from dreamulator.map.ucc import UCCGrammarError

    for bad in (
        "Ct-S{Melt}mo",  # uppercase inside the word
        "Ct-S{}",  # empty word
        "Ct-S{f1}",  # digit inside the word
        "Ct-S{a}m",  # extension before a registered letter
        "Ct-S{b}{a}",  # extensions must be alphabetical
        "Ct-S{unterminated",
        "Dt-H{x}",  # the H zone has no followers, extensions included
    ):
        with pytest.raises(UCCGrammarError):
            parse_ucc_code(bad)
