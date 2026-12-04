# Plate-inference model data

These are project-generated gradient-boosted tree ensembles used by
`dreamulator map plates`.

- Training calibration: global Earth elevation at 4096×2048, with PB2002
  plate-boundary cells as positive examples and cells more than 60 km from a
  boundary as negatives.
- `earth_full_trees.npz`: trained with the real seafloor elevation.
- `earth_backfill_trees.npz`: trained with the ocean replaced by the
  medial-axis + age-depth + 84 km shelf backfill used for land-only inputs.
- Each file contains the `land`, `ocean`, `coastal`, and `inland` ensembles as
  flat tree-node arrays. Runtime evaluation uses NumPy + Numba only; no
  scikit-learn is needed. The original training used scikit-learn 1.9.1.
- The PB2002 polygons are not redistributed; only derived model weights are
  included. Cite Bird (2003), *An updated digital model of plate boundaries*,
  for the calibration labels.

The checksums and byte sizes in `manifest.json` are verified when the models
are loaded.
