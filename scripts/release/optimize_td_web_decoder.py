"""Prepare a 90 m browser bundle with elementwise residual additions in its decoder."""

from __future__ import annotations

import argparse
import hashlib
import json
import shutil
from collections import Counter
from pathlib import Path
from tempfile import TemporaryDirectory

import onnx
from onnx import NodeProto, helper, numpy_helper


def _digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _integer_attribute(node: NodeProto, name: str, default: int) -> int:
    return next((attribute.i for attribute in node.attribute if attribute.name == name), default)


def _axis_zero(node: NodeProto | None) -> bool:
    if node is None or node.domain or node.op_type != "Constant":
        return False
    return any(
        attribute.name == "value" and numpy_helper.to_array(attribute.t).tolist() == [0]
        for attribute in node.attribute
        if attribute.type == onnx.AttributeProto.TENSOR
    )


def replace_stack_sums(model: onnx.ModelProto) -> int:
    """Replace sum(stack([left, right], dim=0), dim=0) with left + right."""
    graph = model.graph
    producers = {output: node for node in graph.node for output in node.output}
    consumers = Counter(value for node in graph.node for value in node.input)
    consumers.update(value.name for value in graph.output)
    replacements = 0
    for node in graph.node:
        if (
            node.domain
            or node.op_type != "ReduceSum"
            or len(node.input) != 2
            or _integer_attribute(node, "keepdims", 1) != 0
            or not _axis_zero(producers.get(node.input[1]))
        ):
            continue
        stack = producers.get(node.input[0])
        if (
            stack is None
            or stack.domain
            or stack.op_type != "Concat"
            or len(stack.input) != 2
            or _integer_attribute(stack, "axis", -1) != 0
            or consumers[node.input[0]] != 1
        ):
            continue
        branches = []
        for value in stack.input:
            expand = producers.get(value)
            if (
                expand is not None
                and not expand.domain
                and expand.op_type == "Unsqueeze"
                and len(expand.input) == 2
                and _axis_zero(producers.get(expand.input[1]))
                and consumers[value] == 1
            ):
                branches.append(expand.input[0])
        if len(branches) == 2:
            # Concat of the expanded inputs already requires identical shapes.
            name = node.name.replace("ReduceSum", "AddResidual")
            node.CopyFrom(helper.make_node("Add", branches, node.output, name=name))
            replacements += 1

    if replacements:
        used = {value.name for value in graph.output}
        live = []
        for node in reversed(graph.node):
            if used.intersection(node.output):
                live.append(node)
                used.update(node.input)
        del graph.node[:]
        graph.node.extend(reversed(live))
    return replacements


def optimize_bundle(source: Path, output: Path) -> tuple[int, str]:
    manifest = json.loads((source / "manifest.json").read_text(encoding="utf-8"))
    if manifest["version"] != 1 or manifest["nativeResolution"] != 90:
        raise ValueError("Expected a version 1 Terrain Diffusion 90 m browser bundle")
    if output.exists():
        raise FileExistsError(output)
    for stage in ("coarse", "base", "decoder"):
        path = source / f"{stage}.onnx"
        asset = manifest["models"][stage]
        if path.stat().st_size != asset["bytes"] or _digest(path) != asset["sha256"]:
            raise ValueError(f"{stage} does not match the source manifest")
    model = onnx.load(source / "decoder.onnx")
    replacements = replace_stack_sums(model)
    if not replacements:
        raise ValueError("No decoder stack sums matched")
    onnx.checker.check_model(model, full_check=True)
    with TemporaryDirectory(dir=output.parent) as staging:
        bundle = Path(staging) / "bundle"
        bundle.mkdir()
        for stage in ("coarse", "base"):
            shutil.copyfile(source / f"{stage}.onnx", bundle / f"{stage}.onnx")
        decoder = bundle / "decoder.onnx"
        onnx.save(model, decoder)
        manifest["models"]["decoder"] = {
            "sha256": _digest(decoder),
            "bytes": decoder.stat().st_size,
        }
        manifest_path = bundle / "manifest.json"
        manifest_path.write_text(
            json.dumps(manifest, indent=2) + "\n", encoding="utf-8", newline="\n"
        )
        digest = _digest(manifest_path)
        bundle.rename(output)
    return replacements, digest


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="Existing 90 m browser bundle")
    parser.add_argument("output", type=Path, help="New bundle directory under exports/")
    args = parser.parse_args()
    replacements, digest = optimize_bundle(args.source, args.output)
    print(f"Replaced {replacements} decoder stack sums. Model manifest SHA-256 {digest}")


if __name__ == "__main__":
    main()
