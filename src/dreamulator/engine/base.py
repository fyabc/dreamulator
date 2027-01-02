"""Base engine class and engine result model."""

from abc import ABC, abstractmethod
from pathlib import Path
from typing import TYPE_CHECKING, Any

from pydantic import BaseModel, Field

from dreamulator.engine.progress import EngineStep
from dreamulator.models.layers import Layer
from dreamulator.resolver import LayerResolver
from dreamulator.utils.rng import create_rng

if TYPE_CHECKING:
    from collections.abc import Callable


class EngineResult(BaseModel):
    """Standard output from any engine run."""

    engine_name: str
    success: bool
    output_files: list[str] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)
    metadata: dict[str, Any] = Field(default_factory=dict)


class BaseEngine(ABC):
    """Abstract base class for all simulation engines.

    Every engine must declare:
    - name: unique identifier
    - version: semver version string
    - layer: which layer this engine belongs to
    - requires: list of engine names that must run before this one
    - input_files: paths relative to layer input dir that this engine reads
      (required: missing file fails validation)
    - optional_input_files: like input_files but absence is valid (the engine
      falls back to defaults, e.g. geography.yaml absent = random continents)
    - output_files: paths relative to layer derived dir that this engine writes

    Engines must be deterministic: given the same inputs and seed, they must
    produce identical outputs.
    """

    name: str = "base"
    layer: Layer = Layer.PHYSICS  # Which layer this engine belongs to
    requires: list[str] = []
    input_files: list[str] = []
    optional_input_files: list[str] = []
    output_files: list[str] = []
    progress_steps: tuple[str, ...] = ()
    # Registry parameter ids whose values affect this engine's output.  Kept in
    # sync with parameter_registry.json by tests/test_parameter_registry.py.
    consumed_parameters: frozenset[str] = frozenset()

    def __init__(
        self,
        world_dir: Path,
        seed: int,
        *,
        resolver: LayerResolver | None = None,
        layer_input_dirs: dict[str, Path] | None = None,
        layer_derived_dirs: dict[str, Path] | None = None,
        layer_output_dir: Path | None = None,
        maps_output_dir: Path | None = None,
    ) -> None:
        """Initialize engine with layer-aware paths.

        Args:
            world_dir: Path to the root world directory.
            seed: RNG seed for reproducibility.
            resolver: Branch chain for per-file lookup, independent of the output location.
            layer_input_dirs: Map of layer name -> effective input path (resolved).
            layer_derived_dirs: Map of layer name -> derived path (from prior engines).
            layer_output_dir: Path to write derived output for this engine's layer.
            maps_output_dir: Path to write spatial map data (maps/{planet_id}/).
        """
        self.world_dir = world_dir
        self.seed = seed
        self.rng = create_rng(seed)
        self.on_step: Callable[[EngineStep], None] | None = None

        self.maps_output_dir = maps_output_dir or (world_dir / "maps")
        self.resolver = resolver or LayerResolver.for_maps(world_dir, self.maps_output_dir)
        if resolver is not None and layer_input_dirs is None and layer_derived_dirs is None:
            layer_input_dirs, layer_derived_dirs = resolver.engine_directories()
        # Layer-aware paths
        self.layer_input_dirs = layer_input_dirs or {}
        self.layer_derived_dirs = layer_derived_dirs or {}
        self.layer_output_dir = layer_output_dir or (
            world_dir / "layers" / self.layer.value / "derived"
        )

    def report_step(
        self,
        name: str,
        completed: int | None = None,
        total: int | None = None,
        *,
        pass_number: int | None = None,
        plan: tuple[str, ...] | None = None,
    ) -> None:
        if self.on_step is not None:
            self.on_step(EngineStep(name, completed, total, pass_number, plan))

    def find_input(self, relative_path: str) -> Path | None:
        """Find an input file by searching layer input and derived directories.

        Searches from this engine's layer upwards through the layer chain.
        For each layer, checks derived (computed outputs) first, then input.

        Args:
            relative_path: Path relative to a layer directory.

        Returns:
            Resolved Path if found, None otherwise.
        """
        from dreamulator.models.layers import LAYER_ORDER

        # Build search order: this engine's layer first, then reverse layer order
        search_layers = []
        if self.layer.value in self.layer_input_dirs or self.layer.value in self.layer_derived_dirs:
            search_layers.append(self.layer.value)
        for layer in reversed(LAYER_ORDER):
            if layer.value != self.layer.value:
                search_layers.append(layer.value)

        for layer_name in search_layers:
            # Check derived (computed) outputs first — except this engine's own
            # outputs in its own layer: a same-named output file (the astronomy
            # sky_background.yaml) would shadow the authored input on every
            # rebuild after the first, freezing the derived copy in place.
            if layer_name in self.layer_derived_dirs and not (
                layer_name == self.layer.value and relative_path in self.output_files
            ):
                path = self.layer_derived_dirs[layer_name] / relative_path
                if path.exists():
                    return path
            # The directory hint may be a caller-supplied staging area. A miss
            # must still check intermediate ancestors before the root world.
            directory = self.layer_input_dirs.get(layer_name)
            if directory is not None and (path := directory / relative_path).is_file():
                return path
            inherited = self.resolver.find_input_file(layer_name, relative_path)
            if inherited is not None:
                return inherited

        return None

    def validate_inputs(self) -> list[str]:
        """Check that required input files exist.

        Returns:
            List of error messages. Empty list means all inputs are present.
        """
        errors: list[str] = []
        for f in self.input_files:
            if self.find_input(f) is None:
                errors.append(f"Missing input file: {f}")
        return errors

    def output_path(self, relative_path: str) -> Path:
        """Get the output path for a file in this engine's layer.

        Args:
            relative_path: Path relative to the layer derived directory.

        Returns:
            Full path where the output should be written.
        """
        return self.layer_output_dir / relative_path

    def output_paths(self) -> list[Path]:
        """Resolved paths of every file this engine writes.

        Used by the pipeline's dirty check (mtime comparison). The default
        implementation lists the declared ``output_files`` under the layer
        derived directory; engines whose outputs span multiple directories
        (e.g. ``maps/``) override this to return the actual files.
        """
        return [self.output_path(f) for f in self.output_files]

    @abstractmethod
    def run(
        self, parameters: dict[str, object] | None = None, *, force: bool = False
    ) -> EngineResult:
        """Execute the computation.

        Must be a pure function of inputs + seed — no side effects beyond
        writing declared output_files.

        Args:
            parameters: Optional engine-specific parameters.
            force: If True, skip all internal caching and recompute.

        Returns:
            EngineResult describing what happened.
        """
        ...
