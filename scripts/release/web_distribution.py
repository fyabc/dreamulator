"""Build the exact application source archive and offline browser credits (stdlib only)."""

from __future__ import annotations

import hashlib
import json
import re
import subprocess
import sys
from io import BytesIO
from pathlib import Path, PurePosixPath
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[2]
MANIFEST = "SOURCE-MANIFEST.json"
# Explicit public roots. Never recurse through the workspace or user data.
ROOTS = {
    ".github",
    "benchmarks",
    "data",
    "docs",
    "frontend",
    "packages",
    "schemas",
    "scripts",
    "src",
    "tests",
    ".gitattributes",
    ".gitignore",
    "README.md",
    "README.zh-CN.md",
    "LICENSE",
    "CHANGELOG.md",
    "BUILDING.md",
    "pyproject.toml",
    "uv.lock",
    "uv.toml",
}


def public_path(name: str) -> bool:
    path = PurePosixPath(name)
    if not path.parts or path.parts[0] not in ROOTS or path.as_posix() != name or "\0" in name:
        return False
    if (
        "\\" in name
        or ":" in name
        or set(path.parts) & {"..", ".git", "node_modules", ".venv", "private", "__pycache__"}
    ):
        return False
    if any(part.startswith(".env") for part in path.parts):
        return name in {"frontend/.env.static", "frontend/.env.static-local"}
    return not name.startswith(
        (
            "data/worlds/",
            "frontend/public/data/",
            "frontend/public/playground-runtime/",
            "frontend/dist",
        )
    )


def source_archive(root: Path) -> bytes:
    """Use the actual build inputs, not HEAD. Rebuilds outside Git reuse the file list."""
    if (root / ".git").exists():
        raw = subprocess.check_output(["git", "ls-files", "--cached", "-z"], cwd=root)
        names = set(raw.decode().split("\0")) - {""}
        # Never silently distribute an incomplete archive, or add unreviewed files.
        extra = subprocess.check_output(
            [
                "git",
                "ls-files",
                "--others",
                "--exclude-standard",
                "-z",
                "--",
                "src",
                "frontend",
                "scripts",
                "packages",
                "data/templates",
            ],
            cwd=root,
        )
        untracked = [p for p in extra.decode().split("\0") if public_path(p)]
        if untracked:
            raise ValueError(f"Review untracked build inputs before packaging: {untracked[:4]}")
    elif not (root / MANIFEST).is_file():
        raise ValueError("Build from a Git checkout or the source ZIP linked on the license page.")
    else:
        names = set(json.loads((root / MANIFEST).read_text(encoding="utf-8"))["files"])
    files = sorted(name for name in names if public_path(name))
    required = {
        "LICENSE",
        "BUILDING.md",
        "frontend/package-lock.json",
        "uv.lock",
        "scripts/release/web_distribution.py",
    }
    if missing := required.difference(files):
        raise ValueError(f"Missing source inputs: {sorted(missing)}")

    out = BytesIO()
    with ZipFile(out, "w") as archive:
        for name in files:
            path = root / name
            if path.is_symlink() or not path.resolve().is_relative_to(root.resolve()):
                raise ValueError(f"Unsafe source path: {name}")
            info = ZipInfo("dreamulator/" + name)
            info.external_attr = (0o100755 if path.suffix == ".sh" else 0o100644) << 16
            archive.writestr(info, path.read_bytes(), compress_type=ZIP_DEFLATED)
        archive.writestr(
            ZipInfo("dreamulator/" + MANIFEST),
            json.dumps({"files": files}, ensure_ascii=False, indent=2) + "\n",
            compress_type=ZIP_DEFLATED,
        )
    return out.getvalue()


def read(path: Path) -> str:
    return path.read_text(encoding="utf-8-sig").strip()


# npm tarballs without standalone permission texts. Changes of version need review.
SUPPLEMENTS = {
    ("@react-three/fiber", "8.18.0"): ("fiber-MIT",),
    ("bitmap-sdf", "1.0.4"): ("bitmap-sdf-MIT",),
    ("remark-math", "6.0.0"): ("remark-math-MIT",),
    ("rehype-katex", "7.0.1"): ("remark-math-MIT",),
    ("onnxruntime-web", "1.31.1"): ("onnxruntime-MIT", "onnxruntime-third-party"),
    ("katex", "0.16.47"): ("katex-fonts",),
}


def node_credits(frontend: Path, packages: list[str]) -> list[str]:
    lock = json.loads(read(frontend / "package-lock.json"))["packages"]
    result = []
    for key in sorted(set(packages) | {"node_modules/cesium"}):
        folder = frontend / key
        if not key.startswith("node_modules/") or key not in lock:
            raise ValueError(f"Unregistered package: {key}")
        meta = json.loads(read(folder / "package.json"))
        name, version = meta["name"], meta["version"]
        if version != lock[key]["version"]:
            raise ValueError(f"Installed {name} differs from the lockfile")
        files = [
            read(f)
            for f in sorted(folder.iterdir())
            if f.is_file() and re.match(r"^(license|licence|notice|copying)([._-]|$)", f.name, re.I)
        ]
        if (
            any(package == name for package, _ in SUPPLEMENTS)
            and (name, version) not in SUPPLEMENTS
        ):
            raise ValueError(f"Review license supplement for {name} {version}")
        for item in SUPPLEMENTS.get((name, version), ()):
            files.append(read(frontend / "notices" / (item + ".txt")))
        if name == "mersenne-twister" and version == "1.1.0":
            text = read(folder / "src/mersenne-twister.js")
            header = text.split("*/", 2)
            if len(header) != 3 or "Redistribution and use" not in header[1]:
                raise ValueError("Missing MT19937 redistribution terms")
            files.append("*/".join(header[:2]) + "*/")
        if not files or not all(files):
            raise ValueError(f"No permission text for {name} {version}")
        result.append(
            f"{name} {version}\nhttps://www.npmjs.com/package/{name}/v/{version}\n\n"
            + "\n\n".join(files)
        )
    return result


def runtime_credits(runtime: Path, frontend: Path) -> list[str]:
    version = runtime.name.removeprefix("v")
    lock = json.loads(read(runtime / "pyodide-lock.json"))
    python = lock["info"]["python"]
    if (version, python) != ("314.0.7", "3.14.2"):
        raise ValueError("Review Pyodide and CPython source links and notices for the new runtime")
    sections = [
        f"""Pyodide {version} and CPython {python}
Dreamulator redistributes the Pyodide runtime without local patches.
Source code (including CPython build patches) and build instructions:
https://github.com/pyodide/pyodide/tree/{version}
https://github.com/python/cpython/tree/v{python}
https://github.com/pyodide/pyodide-recipes/tree/314-20260911/packages
Release files: https://github.com/pyodide/pyodide/releases/tag/{version}
Wheel versions and digests are listed below. The original binary wheels include
the package authors' license files and are available under playground-runtime/v{version}/.
"""
    ]
    sections.extend(
        read(frontend / "notices" / f"{key}.txt")
        for key in ("pyodide-MPL", "stackframe", "cpython")
    )
    entries = {item["file_name"]: item for item in lock["packages"].values()}
    wheels = sorted(runtime.glob("*.whl"))
    if not wheels:
        raise ValueError("No wheels found in the browser runtime")
    for wheel in wheels:
        digest = hashlib.sha256(wheel.read_bytes()).hexdigest()
        if wheel.name == "opensimplex-0.4.5.1-py3-none-any.whl":
            name, ver = "opensimplex", "0.4.5.1"
            if digest not in read(frontend.parent / "uv.lock"):
                raise ValueError("Unrecognized opensimplex wheel")
        else:
            entry = entries[wheel.name]
            name, ver = entry["name"], entry["version"]
            if digest != entry["sha256"]:
                raise ValueError(f"Unexpected wheel contents for {name}")
        with ZipFile(wheel) as z:
            texts = [
                f"{f}\n{z.read(f).decode('utf-8-sig')}"
                for f in sorted(z.namelist())
                if not f.endswith("/") and re.search(r"license|licence|copying|notice", f, re.I)
            ]
        if not texts:
            raise ValueError(f"Missing license for {name}")
        sections.append(
            f"{wheel.name}\nSHA-256 {digest}\nhttps://pypi.org/project/{name}/{ver}/\n\n"
            + "\n\n".join(texts)
        )
    return sections


def web_notices(root: Path, packages: list[str], runtime: Path) -> str:
    frontend = root / "frontend"
    if "node_modules/react" not in packages:
        raise ValueError("Incomplete web bundle inventory")
    assets = sorted((frontend / "src/assets").rglob("LICENSE*.txt"))
    sections = [read(frontend / "notices/ORIGINS.txt")]
    sections.extend(node_credits(frontend, packages))
    sections.extend(runtime_credits(runtime, frontend))
    sections.extend(
        f"{p.relative_to(frontend).as_posix()}\n\n{read(p)}"
        for p in [*assets, frontend / "public/carto/OFL.txt"]
    )
    return ("\n\n" + "=" * 72 + "\n\n").join(sections) + "\n"


if __name__ == "__main__":
    if sys.argv[1] == "source":
        sys.stdout.buffer.write(source_archive(ROOT))
    elif sys.argv[1] == "notices":
        inputs = json.loads(sys.stdin.buffer.read())
        notices = web_notices(ROOT, inputs["packages"], Path(inputs["runtime"]))
        sys.stdout.buffer.write(notices.encode("utf-8-sig"))
