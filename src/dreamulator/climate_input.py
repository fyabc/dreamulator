"""Resolved physical conditions shared by the climate adapters."""

from __future__ import annotations

from typing import TYPE_CHECKING, Literal

from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel

if TYPE_CHECKING:
    from dreamulator.map.pipeline_types import TerrainPipelineConfig


class ClimateInput(BaseModel):
    """Physical parameters in SI units and orbital angles in degrees."""

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, allow_inf_nan=False)

    version: Literal[1] = 1
    rotation_period_s: float = Field(gt=0)
    orbital_period_s: float = Field(gt=0)
    stellar_flux_w_per_m2: float = Field(gt=0)
    stellar_temperature_k: float = Field(gt=0)
    obliquity_deg: float = Field(ge=0, le=180)
    eccentricity: float = Field(ge=0, lt=1)
    radius_m: float = Field(gt=0)
    gravity_m_per_s2: float = Field(gt=0)
    sea_level_pressure_pa: float = Field(gt=0)
    co2_mole_fraction: float | None = Field(default=None, ge=0, le=1)
    periapsis_solar_longitude_deg: float = Field(ge=0, lt=360)
    epoch_mean_anomaly_deg: float | None = Field(default=None, ge=0, lt=360)
    substellar_longitude_at_epoch_deg: float | None = Field(
        default=None, ge=-180, le=180, exclude_if=lambda value: value is None
    )
    background_atmosphere: Literal["other"] | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    legacy_sub_planet_warming_k: float = 0.0
    legacy_albedo_override: float | None = Field(default=None, ge=0, le=1)
    legacy_greenhouse_override_k: float | None = Field(default=None, ge=0)

    @classmethod
    def from_config(
        cls,
        config: TerrainPipelineConfig,
        co2: float | None,
        epoch_mean_anomaly_deg: float | None = None,
        *,
        legacy_albedo_override: float | None = None,
        legacy_greenhouse_override_k: float | None = None,
        substellar_longitude_at_epoch_deg: float | None = None,
        background_atmosphere: Literal["other"] | None = None,
    ) -> ClimateInput:
        """Translate resolved world settings without applying a model's defaults."""
        from dreamulator.engine.climate_physics import SOLAR_CONSTANT
        from dreamulator.gcm.mapping import mvelp_from_perihelion_day

        year = config.orbital_period_days
        return cls(
            version=1,
            rotation_period_s=config.rotation_period_days * 86400,
            orbital_period_s=year * 86400,
            stellar_flux_w_per_m2=SOLAR_CONSTANT
            * config.stellar_luminosity_sol
            / config.orbital_distance_au**2,
            stellar_temperature_k=config.stellar_temperature_k,
            obliquity_deg=config.axial_tilt_deg,
            eccentricity=config.eccentricity,
            radius_m=config.radius_km * 1000,
            gravity_m_per_s2=config.gravity_m_s2,
            sea_level_pressure_pa=config.surface_pressure_hpa * 100,
            co2_mole_fraction=co2,
            periapsis_solar_longitude_deg=(
                mvelp_from_perihelion_day(config.perihelion_day, year) + 180
            )
            % 360,
            epoch_mean_anomaly_deg=(
                epoch_mean_anomaly_deg % 360 if epoch_mean_anomaly_deg is not None else None
            ),
            legacy_sub_planet_warming_k=config.sub_planet_warming_c,
            legacy_albedo_override=legacy_albedo_override,
            legacy_greenhouse_override_k=legacy_greenhouse_override_k,
            substellar_longitude_at_epoch_deg=substellar_longitude_at_epoch_deg,
            background_atmosphere=background_atmosphere,
        )
