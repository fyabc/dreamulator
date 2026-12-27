"""Map manager — CRUD operations for planet map data with branch inheritance.

Integrates with the LayerResolver to support branch inheritance: a branch
that forks at the geological layer inherits (or overrides) map data from
the root world.
"""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any

import numpy as np
import yaml

from dreamulator.resolver import LayerResolver

from .elevation_codec import decode_elevation, encode_elevation
from .layout import PlanetLayout, is_map_product
from .models import (
    ElevationImportProvenance,
    MapLayerRegistry,
    MapLayerType,
    MapMetadata,
    RasterLayerMeta,
    TectonicPlate,
    VectorLayerMeta,
    VoronoiNetwork,
    map_metadata_result,
)

if TYPE_CHECKING:
    from pathlib import Path


class MapManager:
    """Manages map data for all planets in a world.

    Args:
        world_dir: Path to the world root directory.
        branch: Branch name (None for root world).
    """

    def __init__(self, world_dir: Path, branch: str | None = None) -> None:
        self.world_dir = world_dir
        self.branch = branch
        self._resolver = LayerResolver(world_dir, branch)

    # -------------------------------------------------------------------
    # Path resolution
    # -------------------------------------------------------------------

    def _maps_dir(self, planet_id: str) -> Path | None:
        """Resolve the effective maps directory for a planet.

        Resolution order:
        1. Branch's own maps/ directory (if branch)
        2. Parent world's maps/ directory
        3. Fallback: old layer-based locations (backward compatibility)
        """
        # 1. Branch's own maps/
        if self.branch is not None:
            branch_maps = self.world_dir / "branches" / self.branch / "maps" / planet_id
            if branch_maps.exists() and any(branch_maps.iterdir()):
                return branch_maps

        # 2. Parent world's maps/
        root_maps = self.world_dir / "maps" / planet_id
        if root_maps.exists() and any(root_maps.iterdir()):
            return root_maps

        # 3. Fallback: old locations (geological derived → input → climate derived)
        for layer in ("geological", "climate"):
            derived_dir = self._resolver.get_derived_dir(layer)
            if derived_dir is not None:
                old_dir = derived_dir / "maps" / planet_id
                if old_dir.exists() and any(old_dir.iterdir()):
                    return old_dir
        input_dir = self._resolver.get_input_dir("geological")
        if input_dir is not None:
            old_dir = input_dir / "maps" / planet_id
            if old_dir.exists() and any(old_dir.iterdir()):
                return old_dir

        return None

    # Backward-compatible aliases
    def _map_input_dir(self, planet_id: str) -> Path | None:
        """Resolve the effective directory for a planet's map data."""
        return self._maps_dir(planet_id)

    def map_overlay_dirs(self, planet_id: str) -> list[Path]:
        """Search branch products followed by the map products of its ancestors."""
        if self.branch is None:
            return [root] if (root := self._maps_dir(planet_id)) is not None else []
        branch = self.world_dir / "branches" / self.branch
        scopes = (
            self._resolver.iter_scope_dirs()[:-1]
            if (branch / "branch.yaml").is_file()
            else [branch]
        )
        overlays = [scope / "maps" / planet_id for scope in scopes]
        root = MapManager(self.world_dir)._maps_dir(planet_id)
        return [path for path in (*overlays, root) if path is not None and path.is_dir()]

    def find_map_artifact(self, planet_id: str, key: str) -> Path | None:
        """Find the first existing logical artifact across the map overlays."""
        for directory in self.map_overlay_dirs(planet_id):
            layout = PlanetLayout.for_planet(directory, planet_id)
            path = layout.read_path(key)
            if path is not None:
                return path
            if key in ("climate_yearly_msgpack", "climate_monthly_npz"):
                metadata = layout.read_path("climate_metadata_json")
                if metadata is not None:
                    with metadata.open(encoding="utf-8") as stream:
                        if json.load(stream).get("time_kind") in ("steady", "solar-day-phase"):
                            return None
        return None

    def _map_derived_dir(self, planet_id: str, layer: str = "geological") -> Path | None:
        """Resolve the effective directory for a planet's derived map data.

        For climate layer, checks climate-specific files in the unified maps dir.
        """
        maps_dir = self._maps_dir(planet_id)
        if maps_dir is None:
            return None
        # For climate layer, verify climate files exist
        if layer == "climate":
            layout = PlanetLayout.for_planet(maps_dir)
            if layout.exists("temperature_png") or layout.exists("koppen_json"):
                return maps_dir
            return None
        return maps_dir

    def _ensure_maps_dir(self, planet_id: str) -> Path:
        """Create and return the maps directory for a planet.

        Always writes to the branch's own maps/ (or root maps/ if no branch).
        """
        if self.branch is not None:
            base = self.world_dir / "branches" / self.branch
        else:
            base = self.world_dir
        maps_dir = base / "maps" / planet_id
        maps_dir.mkdir(parents=True, exist_ok=True)
        return maps_dir

    # Backward-compatible aliases for old code paths
    def _ensure_input_dir(self, planet_id: str) -> Path:
        """Create and return the maps directory for a planet."""
        return self._ensure_maps_dir(planet_id)

    def _ensure_derived_dir(self, planet_id: str, layer: str = "geological") -> Path:
        """Create and return the maps directory for a planet."""
        return self._ensure_maps_dir(planet_id)

    # -------------------------------------------------------------------
    # Metadata
    # -------------------------------------------------------------------

    def get_map_metadata(self, planet_id: str) -> MapMetadata | None:
        """Load map metadata for a planet."""
        map_dir = self._map_input_dir(planet_id)
        if map_dir is None:
            return None
        yaml_path = map_dir / "map.yaml"
        if not yaml_path.exists():
            return None
        with yaml_path.open("r", encoding="utf-8") as f:
            data = yaml.safe_load(f)
        if data is None:
            return None
        return MapMetadata.model_validate(data)

    def get_map_metadata_result(self, planet_id: str) -> dict[str, Any] | None:
        """Load metadata for transport, with contract defaults and provenance."""
        path = self.find_map_artifact(planet_id, "map_yaml")
        if path is None:
            return None
        with path.open(encoding="utf-8") as stream:
            data = yaml.safe_load(stream)
        if data is None:
            return None
        return map_metadata_result(
            data, has_mesh=self.find_map_artifact(planet_id, "mesh_combined") is not None
        )

    def save_map_metadata(self, planet_id: str, metadata: MapMetadata) -> None:
        """Save map metadata for a planet."""
        map_dir = self._ensure_input_dir(planet_id)
        yaml_path = map_dir / "map.yaml"
        with yaml_path.open("w", encoding="utf-8") as f:
            yaml.dump(
                metadata.model_dump(mode="json"),
                f,
                default_flow_style=False,
                allow_unicode=True,
                sort_keys=False,
            )

    def record_elevation_import(
        self, planet_id: str, provenance: ElevationImportProvenance
    ) -> None:
        """Record heightmap import provenance in map.yaml.

        Marks the map as externally imported (no pipeline plate/tectonic
        data).  Creates a minimal metadata record when none exists yet.
        """
        metadata = self.get_map_metadata(planet_id)
        if metadata is None:
            metadata = MapMetadata(planet_id=planet_id)
        metadata.elevation_import = provenance
        self.save_map_metadata(planet_id, metadata)

    # -------------------------------------------------------------------
    # Elevation (raster)
    # -------------------------------------------------------------------

    def get_elevation(self, planet_id: str) -> np.ndarray | None:
        """Load the elevation heightmap for a planet.

        Returns:
            Normalised 2-D numpy array [0, 1], or None if not found.
        """
        map_dir = self._map_input_dir(planet_id)
        if map_dir is None:
            return None
        png_path = PlanetLayout.for_planet(map_dir).read_path("exchange_png")
        if png_path is None:
            return None
        with png_path.open("rb") as f:
            return decode_elevation(f.read())

    def save_elevation(self, planet_id: str, elevation: np.ndarray) -> None:
        """Save the elevation heightmap for a planet.

        Uses the current map metadata for min/max elevation.
        If no metadata exists, defaults are used.
        """
        metadata = self.get_map_metadata(planet_id)
        min_m = metadata.elevation_min_m if metadata else -11_000.0
        max_m = metadata.elevation_max_m if metadata else 9_000.0

        map_dir = self._ensure_input_dir(planet_id)
        layout = PlanetLayout.for_planet(map_dir, planet_id)
        png_path = layout.path("exchange_png", for_write=True)
        with png_path.open("wb") as f:
            f.write(encode_elevation(elevation, min_m, max_m))
        layout.remove_legacy("exchange_png")

    def save_elevation_metres(self, planet_id: str, metres: np.ndarray) -> tuple[float, float]:
        """Save a heightmap given in metres; returns the (min, max) written to ``map.yaml``.

        The stored raster stays the normalised 16-bit ``elevation.png``; its scale is the
        map's ``elevation_min_m``/``elevation_max_m``, which this sets to whole metres just
        outside the data so nothing is clipped.  One 16-bit level is then (max − min) / 65535.
        """
        lo = float(np.floor(np.nanmin(metres)))
        hi = float(np.ceil(np.nanmax(metres)))
        if hi <= lo:
            hi = lo + 1.0
        metadata = self.get_map_metadata(planet_id) or MapMetadata(planet_id=planet_id)
        metadata.elevation_min_m = lo
        metadata.elevation_max_m = hi
        self.save_map_metadata(planet_id, metadata)
        self.save_elevation(planet_id, (np.asarray(metres, np.float64) - lo) / (hi - lo))
        return lo, hi

    # -------------------------------------------------------------------
    # Voronoi network
    # -------------------------------------------------------------------

    def get_voronoi(self, planet_id: str) -> VoronoiNetwork | None:
        """Load the Voronoi network for a planet.

        Supports both legacy voronoi.json and new CVT mesh format.
        """
        map_dir = self._map_input_dir(planet_id)
        if map_dir is None:
            return None

        # Try legacy voronoi.json first
        json_path = map_dir / "voronoi.json"
        if json_path.exists():
            with json_path.open("r", encoding="utf-8") as f:
                data = json.load(f)
            if data is not None:
                return VoronoiNetwork.model_validate(data)

        # Fall back to CVT mesh format — convert to VoronoiNetwork
        from .export import find_mesh_file, load_cvt_mesh

        cvt_path = find_mesh_file(map_dir)
        if cvt_path is not None:
            cvt_data = load_cvt_mesh(cvt_path)
            if cvt_data is not None:
                return self._cvt_mesh_to_voronoi_network(cvt_data)

        return None

    @staticmethod
    def _cvt_mesh_to_voronoi_network(cvt_data: dict[str, Any]) -> VoronoiNetwork:
        """Convert CVT mesh JSON to legacy VoronoiNetwork format."""
        from .models import VoronoiCell

        cells = []
        for c in cvt_data.get("cells", []):
            cell = VoronoiCell(
                id=c["id"],
                lon=c.get("lon", 0.0),
                lat=c.get("lat", 0.0),
                x=c.get("x", 0.0),
                y=c.get("y", 0.0),
                z=c.get("z", 0.0),
                elevation=c.get("elevation", 0.0),
                crust_type=c.get("crust_type", "oceanic"),
                plate_id=c.get("plate_id"),
                boundary_type=c.get("boundary_type"),
                convergence_rate_cm_yr=c.get("convergence_rate_cm_yr", 0.0),
                tangential_fraction=c.get("tangential_fraction", 0.0),
                distance_to_boundary_km=c.get("distance_to_boundary_km", float("inf")),
                biome=c.get("biome"),
                neighbors=c.get("neighbors", []),
            )
            cells.append(cell)

        return VoronoiNetwork(
            seed=cvt_data.get("seed", 0),
            num_cells=cvt_data.get("num_cells", len(cells)),
            relaxation_iterations=cvt_data.get("lloyd_iterations", 0),
            cells=cells,
        )

    def save_voronoi(self, planet_id: str, network: VoronoiNetwork) -> None:
        """Save the Voronoi network for a planet."""
        from .models import sanitize_nonfinite

        map_dir = self._ensure_input_dir(planet_id)
        json_path = map_dir / "voronoi.json"
        with json_path.open("w", encoding="utf-8") as f:
            json.dump(
                sanitize_nonfinite(network.model_dump(mode="json")),
                f,
                ensure_ascii=False,
            )

    # -------------------------------------------------------------------
    # Tectonic plates
    # -------------------------------------------------------------------

    def get_plates(self, planet_id: str) -> list[TectonicPlate]:
        """Load tectonic plate definitions for a planet."""
        json_path = self.find_map_artifact(planet_id, "plates_json")
        if json_path is None:
            return []
        with json_path.open("r", encoding="utf-8") as f:
            data = json.load(f)
        if data is None:
            return []
        # Support both formats: plain list and {"plates": [...]}
        if isinstance(data, list):
            plates_data = data
        elif isinstance(data, dict):
            plates_data = data.get("plates", [])
        else:
            return []
        return [TectonicPlate.model_validate(p) for p in plates_data]

    def save_plates(self, planet_id: str, plates: list[TectonicPlate]) -> None:
        """Save tectonic plate definitions for a planet."""
        map_dir = self._ensure_input_dir(planet_id)
        layout = PlanetLayout.for_planet(map_dir, planet_id)
        json_path = layout.path("plates_json", for_write=True)
        data = {"plates": [p.model_dump(mode="json") for p in plates]}
        with json_path.open("w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False)
        layout.remove_legacy("plates_json")

    # -------------------------------------------------------------------
    # Derived layer images
    # -------------------------------------------------------------------
    # Listing & queries
    # -------------------------------------------------------------------

    def list_planets_with_maps(self) -> list[str]:
        """List planet IDs that have map data.

        Searches unified maps/ directory first, then old layer-based locations.
        The branch's own maps come first (matching ``_maps_dir`` resolution
        priority), followed by root-world maps, so the first entry is always
        the most specific map available for the current branch.
        """
        ordered: list[str] = []
        seen: set[str] = set()

        def _collect(maps_root: Path, *, overlay: bool = False) -> None:
            # Climate forks can supply only a subset of the map products.
            # A known product distinguishes an overlay from a diagnostic directory.
            overlay_keys = (
                "climate_monthly_msgpack",
                "climate_yearly_msgpack",
                "mesh_combined",
                "plates_json",
                "temperature_png",
                "koppen_json",
            )
            names = []
            for d in maps_root.iterdir():
                if not d.is_dir() or d.name.startswith(("_", ".")):
                    continue
                layout = PlanetLayout.for_planet(d)
                if is_map_product(d) or (
                    overlay and any(layout.exists(key) for key in overlay_keys)
                ):
                    names.append(d.name)
            names.sort()
            for name in names:
                if name not in seen:
                    seen.add(name)
                    ordered.append(name)

        # 1. New unified maps/ directory (branch overlay → root)
        search_roots: list[Path] = []
        if self.branch is not None:
            branch_maps = self.world_dir / "branches" / self.branch / "maps"
            if branch_maps.exists():
                _collect(branch_maps, overlay=True)
        root_maps = self.world_dir / "maps"
        if root_maps.exists():
            search_roots.append(root_maps)

        for maps_root in search_roots:
            _collect(maps_root)

        # 2. Fallback: old layer-based locations
        if not ordered:
            for layer in ("geological", "climate"):
                derived_dir = self._resolver.get_derived_dir(layer)
                if derived_dir is not None:
                    maps_dir = derived_dir / "maps"
                    if maps_dir.exists():
                        _collect(maps_dir)
            input_dir = self._resolver.get_input_dir("geological")
            if input_dir is not None:
                maps_dir = input_dir / "maps"
                if maps_dir.exists():
                    _collect(maps_dir)

        return ordered

    def has_map(self, planet_id: str) -> bool:
        """Check if a planet has map data."""
        return self._map_input_dir(planet_id) is not None

    # -------------------------------------------------------------------
    # Sync operations
    # -------------------------------------------------------------------

    def sync_voronoi_from_elevation(self, planet_id: str) -> None:
        """Re-sample Voronoi cell elevations from the current heightmap.

        Call this after the heightmap is edited to keep the Voronoi network
        in sync.
        """
        from .voronoi_generator import sample_heightmap

        elevation = self.get_elevation(planet_id)
        network = self.get_voronoi(planet_id)
        if elevation is None or network is None:
            return

        metadata = self.get_map_metadata(planet_id)
        min_m = metadata.elevation_min_m if metadata else -11_000.0
        max_m = metadata.elevation_max_m if metadata else 9_000.0

        updated = sample_heightmap(network, elevation, min_m, max_m)
        self.save_voronoi(planet_id, updated)

    # -------------------------------------------------------------------
    # Layer registry
    # -------------------------------------------------------------------

    def get_registry(self, planet_id: str) -> MapLayerRegistry | None:
        """Load the layer registry for a planet.

        If no registry file exists, returns ``None`` (callers may create one
        via :meth:`build_registry`).
        """
        map_dir = self._map_input_dir(planet_id)
        if map_dir is None:
            return None
        yaml_path = map_dir / "registry.yaml"
        if not yaml_path.exists():
            return None
        with yaml_path.open("r", encoding="utf-8") as f:
            data = yaml.safe_load(f)
        if data is None:
            return None
        return MapLayerRegistry.model_validate(data)

    def save_registry(self, planet_id: str, registry: MapLayerRegistry) -> None:
        """Save the layer registry for a planet."""
        map_dir = self._ensure_input_dir(planet_id)
        yaml_path = map_dir / "registry.yaml"
        with yaml_path.open("w", encoding="utf-8") as f:
            yaml.dump(
                registry.model_dump(mode="json"),
                f,
                default_flow_style=False,
                allow_unicode=True,
                sort_keys=False,
            )

    def build_registry(self, planet_id: str) -> MapLayerRegistry:
        """Build a fresh layer registry by scanning existing map data.

        This creates or rebuilds the registry from the actual files on disk.
        """
        meta = self.get_map_metadata(planet_id)
        resolution = (meta.width, meta.height) if meta else (2048, 1024)

        registry = MapLayerRegistry(planet_id=planet_id)

        # Elevation raster
        map_dir = self._map_input_dir(planet_id)
        layout = PlanetLayout.for_planet(map_dir) if map_dir else None
        if layout is not None and layout.exists("exchange_png"):
            registry.raster_layers[MapLayerType.ELEVATION.value] = RasterLayerMeta(
                layer_type=MapLayerType.ELEVATION,
                source="imported",
                file_path="terrain/exchange.png",
                resolution=resolution,
            )

        # Voronoi network
        if map_dir and (map_dir / "voronoi.json").exists():
            registry.vector_layers["voronoi"] = VectorLayerMeta(
                layer_id="voronoi",
                format="voronoi-json",
                file_path="voronoi.json",
                depends_on=[MapLayerType.ELEVATION.value],
            )

        # Tectonic plates
        if layout is not None and layout.exists("plates_json"):
            registry.vector_layers["plates"] = VectorLayerMeta(
                layer_id="plates",
                format="plates-json",
                file_path="geology/plates.json",
                depends_on=["voronoi"],
            )

        self.save_registry(planet_id, registry)
        return registry

    def update_registry_on_elevation_change(self, planet_id: str) -> MapLayerRegistry:
        """Update the registry after the elevation heightmap changes.

        Marks all downstream layers as stale and updates the elevation entry.
        """
        registry = self.get_registry(planet_id)
        if registry is None:
            registry = self.build_registry(planet_id)

        meta = self.get_map_metadata(planet_id)
        resolution = (meta.width, meta.height) if meta else (2048, 1024)

        # Update elevation entry
        registry.raster_layers[MapLayerType.ELEVATION.value] = RasterLayerMeta(
            layer_type=MapLayerType.ELEVATION,
            source="imported",
            file_path="terrain/exchange.png",
            resolution=resolution,
        )

        # Mark downstream layers as stale
        registry.mark_downstream_stale(MapLayerType.ELEVATION.value)

        self.save_registry(planet_id, registry)
        return registry

    # -------------------------------------------------------------------
    # Full generation
    # -------------------------------------------------------------------
