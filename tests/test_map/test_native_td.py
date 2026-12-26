from __future__ import annotations

import numpy as np
import pytest

from dreamulator.map.native_spline import NativeSpline, parent_means, row_weights
from dreamulator.map.native_td import transfer


@pytest.mark.parametrize("ratio", [3, 8])
def test_td_uses_shared_parent_support_and_keeps_the_outer_contact(ratio: int) -> None:
    rng = np.random.default_rng(42)
    full = rng.normal(1500, 175, (28, 32))
    weights = row_weights(217, len(full), 2048, ratio)
    base = NativeSpline.fit(full, weights).render(6, 6, 22, 26)
    parent = full[6:-6, 6:-6]
    donor = rng.normal(100, 18, base.shape).astype("<f4")
    ground = transfer(parent, base, donor, weights[6:-6])
    assert ground.dtype == np.dtype("<f4") and np.std(ground - base) > 1
    np.testing.assert_array_equal(ground[[0, -1]], base[[0, -1]])
    np.testing.assert_array_equal(ground[:, [0, -1]], base[:, [0, -1]])
    np.testing.assert_allclose(parent_means(ground, weights[6:-6]), parent, atol=1e-4, rtol=0)
    np.testing.assert_array_equal(ground, transfer(parent, base, donor, weights[6:-6]))


def test_td_preserves_a_flat_parent_and_rejects_nonfinite_donors() -> None:
    parent = np.full((8, 12), 15.0)
    weights = row_weights(20, len(parent), 128, 8)
    base = np.full((64, 96), 15.0, dtype="<f4")
    donor = np.random.default_rng(27).normal(200, 30, base.shape)
    np.testing.assert_array_equal(transfer(parent, base, donor, weights), base)
    donor[5, 9] = np.nan
    with pytest.raises(ValueError, match="finite TD"):
        transfer(parent, base, donor, weights)
