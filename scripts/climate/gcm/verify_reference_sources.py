"""Verify that a local ExoPlaSim checkout matches the installed PlaSim source inputs."""

import argparse
import hashlib
import json
import subprocess
from base64 import urlsafe_b64encode
from importlib.metadata import Distribution, PackageNotFoundError, distribution
from pathlib import Path, PurePosixPath

SOURCE_ROOT = "exoplasim/plasim/src/"
REQUIRED_INPUTS = ("plasim.f90", "make_plasim")


def verify_source_files(installed: Distribution, checkout: Path) -> dict[str, str]:
    verified = {}
    for entry in sorted(installed.files or []):
        name = entry.as_posix()
        if not name.startswith(SOURCE_ROOT) or (
            "__pycache__" in entry.parts and entry.suffix == ".pyc"
        ):
            continue
        if entry.hash is None or entry.hash.mode != "sha256":
            raise ValueError(f"No SHA-256 in the installed package RECORD for {name}")
        installed_path = installed.locate_file(entry)
        if not isinstance(installed_path, Path):
            raise ValueError("Install the ExoPlaSim package into a local Python environment")
        source = installed_path.read_bytes()
        digest = hashlib.sha256(source)
        encoded = urlsafe_b64encode(digest.digest()).decode("ascii").rstrip("=")
        if encoded != entry.hash.value:
            raise ValueError(f"Installed source does not match the package RECORD: {name}")
        if source != (checkout / PurePosixPath(name)).read_bytes():
            raise ValueError(f"Checkout differs from the installed source: {name}")
        verified[name] = digest.hexdigest()
    for required in REQUIRED_INPUTS:
        if SOURCE_ROOT + required not in verified:
            raise ValueError(f"Missing source input in the installed package RECORD: {required}")
    return verified


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("checkout", type=Path)
    parser.add_argument("--version", default="3.4.2", help="Expected installed ExoPlaSim version")
    args = parser.parse_args()
    try:
        installed = distribution("exoplasim")
        if installed.version != args.version:
            raise ValueError(f"Expected ExoPlaSim {args.version}, found {installed.version}")
        root = subprocess.check_output(
            ["git", "rev-parse", "--show-toplevel"], cwd=args.checkout, text=True
        ).strip()
        if Path(root).resolve() != args.checkout.resolve():
            raise ValueError("Pass the root of the ExoPlaSim checkout")
        status = subprocess.check_output(
            ["git", "status", "--porcelain"], cwd=args.checkout, text=True
        )
        if status:
            raise ValueError("The ExoPlaSim checkout must be clean")
        commit = subprocess.check_output(
            ["git", "rev-parse", "--verify", "HEAD"], cwd=args.checkout, text=True
        ).strip()
        files = verify_source_files(installed, args.checkout)
    except (OSError, ValueError, PackageNotFoundError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"{error}\n")
    report = {"exoplasim": installed.version, "checkoutCommit": commit, "files": files}
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
