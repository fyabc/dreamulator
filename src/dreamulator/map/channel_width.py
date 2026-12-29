"""Mean-flow channel geometry shared by settlements and flight rendering."""

import numpy as np

#: Width at 1 m³/s from the Leopold–Maddock width law W = a·Q^0.5 fitted to the
#: 33 calibration sections of the USGS mean-discharge table in scripts/geology/data/
#: (fit via scripts/geology/channel_geometry.py).
WIDTH_AT_1_M3S_M = 9.303920653210266


def hydraulic_width_m(discharge_m3s: np.ndarray) -> np.ndarray:
    """Mean-flow river width in metres from the calibrated square-root law."""
    q = np.clip(np.asarray(discharge_m3s, dtype=np.float64), 0.0, None)
    return WIDTH_AT_1_M3S_M * np.sqrt(q)
