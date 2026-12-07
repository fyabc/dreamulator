"""Prepare the NOAA PSL GPCP 1981–2010 precipitation reference for T21 EPS."""

import argparse
import calendar
import hashlib
import json
from pathlib import Path

import numpy as np
from netCDF4 import Dataset, num2date

from dreamulator.gcm.seasonal_validation import regular_to_gaussian_zonal

DATA_SOURCE = "https://downloads.psl.noaa.gov/Datasets/gpcp/precip.mon.ltm.1981-2010.nc"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    with args.source.open("rb") as source_file:
        source_digest = hashlib.file_digest(source_file, "sha256").hexdigest()
    with Dataset(args.source) as dataset:
        time = dataset["time"]
        if (
            dataset.version != "V2.3"
            or time.climo_period != "1981/01/01 - 2010/12/31"
            or dataset["precip"].units != "mm/day"
        ):
            raise ValueError("Expected NOAA PSL GPCP v2.3 1981–2010 monthly rates in mm/day")
        months = num2date(dataset[time.climatology][:], time.units)
        expected_months = np.arange(1, 13)
        np.testing.assert_array_equal(
            [[start.month, end.month] for start, end in months],
            np.repeat(expected_months[:, None], 2, axis=1),
        )
        np.testing.assert_array_equal(
            [[start.year, end.year] for start, end in months], np.tile([1981, 2010], (12, 1))
        )
        np.testing.assert_array_equal(dataset["valid_yr_count"][:], np.full((12, 72, 144), 30))
        np.testing.assert_array_equal(dataset["lat"][:], np.arange(-88.75, 90, 2.5))
        np.testing.assert_array_equal(dataset["lon"][:], np.arange(1.25, 360, 2.5))
        precip = dataset["precip"][:]
        if precip.shape != (12, 72, 144) or np.ma.getmaskarray(precip).any():
            raise ValueError("Expected every monthly precipitation cell on the full globe")
    nodes, row_areas = np.polynomial.legendre.leggauss(32)
    zonal = regular_to_gaussian_zonal(precip[:, ::-1, :].mean(axis=2, dtype=np.float64), nodes.size)
    month_days = np.array(
        [
            np.mean([calendar.monthrange(year, month)[1] for year in range(1981, 2011)])
            for month in expected_months.tolist()
        ]
    )
    report = {
        "source": DATA_SOURCE,
        "sourceSha256": source_digest,
        "version": "GPCP V2.3",
        "period": [1981, 2010],
        "units": "mm/day (equivalent to kg/m²/day of liquid water)",
        "latitudeBands": "T21 Gaussian weights, north to south; source cell-area overlap",
        "latitudeDeg": np.rad2deg(np.arcsin(nodes[::-1])).tolist(),
        "meanCalendarDaysByMonth": month_days.tolist(),
        "zonalMonthlyRate": zonal.tolist(),
        "globalMonthlyRate": (zonal @ (row_areas[::-1] / 2)).tolist(),
        "globalAnnualRate": float(month_days @ zonal @ (row_areas[::-1] / 2) / month_days.sum()),
    }
    with args.output.open("x", encoding="utf-8") as output:
        json.dump(report, output, indent=2, allow_nan=False)
        output.write("\n")


if __name__ == "__main__":
    main()
