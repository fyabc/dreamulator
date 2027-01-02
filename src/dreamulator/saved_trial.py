"""Saved climate metadata shared by native computation and browser archives."""

from datetime import datetime
from typing import Literal

from pydantic import BaseModel

from dreamulator.climate_trial import TrialInputs
from dreamulator.map.models import MapMetadata

BROWSER_RESULT_ID = r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"


class SavedTrial(BaseModel):
    format: Literal[2] = 2
    solver: Literal["ebm", "orogen"] = "ebm"
    id: str
    planet: str
    branch: str | None
    saved_at: datetime
    cells: int
    elapsed_seconds: float
    inputs: TrialInputs
    surface: MapMetadata
