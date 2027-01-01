"""Run the eightfold parent-conditioned model in the external TD environment."""

from __future__ import annotations

import gc
import hashlib
import json
import sys
from importlib import import_module
from pathlib import Path
from typing import Any

import numpy as np

WEIGHTS = Path(__file__).with_name("parent_flow_v1.npz")
FLOW_HASH = "a52f79ad6c2b7729f9613b15302c0ae5556596abd56444a585c448f551121506"
ENCODER_REVISION = "fb55182d7b468c35e54079b78b7f165c610a1a77"
ENCODER_HASH = "bd3d81e93fc514deb0ab8494f2212d956f42bca1e76eb547da93bd66e539ff8a"
DECODER_HASH = "b6c7fa99f836ad75c514236c9529e18a68ea207ed59dd39fd1341fc9a8a03bcc"
STEPS = 16
PAD = 512
FACTOR = 8


def verify(path: Path, expected: str) -> None:
    with path.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
            raise ValueError(f"Unexpected parent model weights: {path.name}")


def snapshot(model: str, revision: str, components: tuple[str, ...]) -> Path:
    download = import_module("huggingface_hub").hf_hub_download
    root = Path(download(model, "config.json", revision=revision)).parent
    for component in components:
        if component:
            download(model, component + "config.json", revision=revision)
        download(model, component + "diffusion_pytorch_model.safetensors", revision=revision)
    return root


class ParentFlow:
    def __init__(self, recipe: dict[str, Any]) -> None:
        verify(WEIGHTS, FLOW_HASH)
        torch = import_module("torch")
        self.torch = torch
        self.device = "cuda" if torch.cuda.is_available() else "cpu"
        self.pipeline = import_module("terrain_diffusion.inference.world_pipeline")
        self.seed = recipe["seed"]
        encoder = snapshot("xandergos/terrain-diffusion-autoencoder", ENCODER_REVISION, ("",))
        verify(encoder / "diffusion_pytorch_model.safetensors", ENCODER_HASH)
        autoencoder = import_module("terrain_diffusion.models.edm_autoencoder").EDMAutoencoder
        self.encoder = (
            autoencoder.from_pretrained(str(encoder), local_files_only=True).to(self.device).eval()
        )
        root = snapshot(
            recipe["model"],
            recipe["model_revision"],
            ("decoder_model/",),
        )
        verify(root / "decoder_model/diffusion_pytorch_model.safetensors", DECODER_HASH)
        config = self.pipeline.WorldPipeline.load_config(str(root))
        config.update(
            seed=self.seed,
            torch_compile=False,
            dtype=None,
            caching_strategy="indirect",
            cache_limit=2 << 30,
        )
        self.world = self.pipeline.WorldPipeline(**config)
        self.world.decoder_model = self.pipeline.EDMUnet2D.from_pretrained(
            str(root), subfolder=self.world.DECODER_MODEL_FOLDER
        )
        self.world._apply_dtype_and_compile()
        self.world.to(self.device)
        if self.world.latent_compression != FACTOR:
            raise ValueError("Expected an eightfold TD decoder")
        layers = []
        channels = 11
        for _ in range(4):
            layers.extend([torch.nn.Conv2d(channels, 48, 3, padding=1), torch.nn.SiLU()])
            channels = 48
        self.flow = torch.nn.Sequential(*layers, torch.nn.Conv2d(channels, 4, 3, padding=1))
        with np.load(WEIGHTS, allow_pickle=False) as data:
            params = {name: torch.from_numpy(data[name]) for name in data}
        self.inputs = params.pop("inputs").to(self.device)
        self.outputs = params.pop("outputs").to(self.device)
        self.flow.load_state_dict(params)
        self.flow.to(self.device).eval()

    def encode(self, source: np.ndarray) -> Any:
        torch = self.torch
        padded = np.pad(source, PAD, mode="edge")
        size = len(padded) // FACTOR
        encoded = np.sign(padded) * np.sqrt(abs(padded))
        residual, low = import_module("terrain_diffusion.data.laplacian_encoder").laplacian_encode(
            encoded, size, sigma=5
        )
        residual /= self.world.kwargs["residual_std"]
        window = self.pipeline.linear_weight_window(64, "cpu", torch.float32).numpy()
        means = np.zeros((4, size, size), np.float32)
        weights = np.zeros((size, size), np.float32)
        for top in range(0, size - 63, 32):
            for left in range(0, size - 63, 32):
                patch = residual[
                    top * FACTOR : top * FACTOR + 512, left * FACTOR : left * FACTOR + 512
                ]
                inputs = torch.from_numpy(patch)[None, None].to(self.device)
                mean, logvar = self.encoder.preencode(inputs)
                latent = self.encoder.postencode(mean, logvar, use_mode=True)[0].cpu().numpy()
                means[:, top : top + 64, left : left + 64] += latent * window
                weights[top : top + 64, left : left + 64] += window
        if not (weights > 0).all():
            raise ValueError("Incomplete parent encoder context")
        field = np.concatenate([means / weights, ((low + 31.4) / 38.6)[None]])
        return torch.from_numpy(field)[None].to(self.device)

    def generate(self, field: Any, offset: tuple[int, int]) -> np.ndarray:
        torch = self.torch
        vertical, horizontal = torch.gradient(field[:, 4:5], dim=(-2, -1))
        condition = torch.cat((field[:, :4], vertical, horizontal), dim=1) / self.inputs
        noise = self.pipeline.gaussian_noise_patch(
            self.seed, *offset, *field.shape[-2:], channels=4, tile_h=64, tile_w=64
        )
        state = torch.from_numpy(noise)[None].to(self.device)

        def velocity(values: Any, time: float) -> Any:
            clock = time * torch.ones_like(values[:, :1])
            return self.flow(torch.cat((condition, values, clock), dim=1))

        for index in range(STEPS):
            midpoint = state + velocity(state, index / STEPS) / (2 * STEPS)
            state = state + velocity(midpoint, (index + 0.5) / STEPS) / STEPS
        field[:, :4] += state * self.outputs
        return np.asarray(field[0].cpu().numpy())

    def predict(self, source: np.ndarray, top: int, left: int) -> np.ndarray:
        if (
            source.shape != (len(source), len(source))
            or source.dtype != np.float32
            or not np.isfinite(source).all()
        ):
            raise ValueError("Invalid parent chart")
        offset = (top - PAD) // FACTOR, (left - PAD) // FACTOR
        latent = self.generate(self.encode(source), offset)
        infinite = import_module("infinite_tensor")

        def tile(context: tuple[int, int, int]) -> Any:
            _, row, col = context
            rows = np.clip(row * 32 + np.arange(32) - offset[0], 0, latent.shape[1] - 1)
            cols = np.clip(col * 32 + np.arange(32) - offset[1], 0, latent.shape[2] - 1)
            patch = np.concatenate(
                [latent[:, rows[:, None], cols], np.ones((1, 32, 32), np.float32)]
            )
            return self.torch.from_numpy(patch)

        def stage() -> Any:
            return infinite.InfiniteTensor(
                shape=(6, None, None),
                f=tile,
                tile_store=self.world.tile_store,
                tensor_id="conditioned",
                output_window=infinite.TensorWindow(size=(6, 32, 32), stride=(6, 32, 32)),
            )

        self.world._build_latent_stage = stage
        with self.world.bind(hdf5_file="TEMP"):
            result = self.world.get(
                top, left, top + len(source), left + len(source), with_climate=False
            )
            return np.asarray(result["elev"].cpu().numpy())


def run(folder: Path) -> None:
    request = json.loads((folder / "jobs.json").read_bytes())
    torch = import_module("torch")
    torch.set_num_threads(1)
    with torch.no_grad():
        model = ParentFlow(request["recipe"])
        for index, line in enumerate(sys.stdin):
            top, left = json.loads(line)
            source = np.load(folder / f"source-{index}.npy", allow_pickle=False)
            result = model.predict(source, top, left)
            if result.shape != source.shape or not np.isfinite(result).all():
                raise ValueError("Invalid parent-conditioned prediction")
            np.save(folder / f"result-{index}.npy", result)
            del result, source
            gc.collect()


if __name__ == "__main__":
    run(Path(sys.argv[1]))
