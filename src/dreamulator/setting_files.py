"""World Markdown originals. The editor changes files only within recognized input folders."""

from __future__ import annotations

import os
import re
from pathlib import Path
from tempfile import NamedTemporaryFile
from threading import RLock

import yaml

SUBJECTS = (
    "overview",
    "physics",
    "chemistry",
    "astronomy",
    "geological",
    "climate",
    "ecology",
    "civilization",
    "design-notes",
)
FOLDERS = (
    "documents",
    "design-notes/overview",
    "design-notes",
    *(f"layers/{layer}/input" for layer in SUBJECTS[1:-1]),
    *(f"documents/trash/{layer}" for layer in SUBJECTS),
    *(f"design-notes/trash/{layer}" for layer in SUBJECTS),
)
MAX_NOTE_BYTES = 1024**2
MAX_TOTAL = 16 * MAX_NOTE_BYTES
MAX_NOTES = 256
_MANAGED = re.compile(r"note-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.md")
_lock = RLock()


class NoteConflictError(Exception):
    """The caller no longer holds the current revision."""


def metadata(source: str) -> dict[str, object] | None:
    text = source.removeprefix("\ufeff")
    header = re.match(r"^---[ \t]*\r?\n(.*?)\r?\n---[ \t]*(?:\r?\n|$)", text, re.S)
    if not header:
        return {}
    try:
        fields = yaml.safe_load(header[1])
    except (yaml.YAMLError, RecursionError):
        return None
    return fields if isinstance(fields, dict) else None


class ProtectedDecisionError(Exception):
    """Final decisions may only be superseded through the decision workflow."""


def _protected_decision(path: str, source: str) -> bool:
    fields = metadata(source) or {}
    kind = str(fields.get("type", ""))
    return (
        path.startswith("design-notes/") or kind == "decision" or kind.startswith("design")
    ) and bool(
        re.match(
            r"^(?:certified-current|current|accepted|superseded|deprecated)\b",
            str(fields.get("status", "")).strip(),
            re.I,
        )
    )


def is_personal(path: Path, *, for_guard: bool = False) -> bool:
    """Original authored templates retain their policy. New notes default to private."""
    if path.suffix != ".md":
        return False
    if _MANAGED.fullmatch(path.name):
        return True
    fields = metadata(path.read_text(encoding="utf-8"))
    if fields is None:
        # Bad YAML must be reported by the decision checker and never published.
        return not for_guard
    return fields.get("visibility", "private" if "id" in fields else "public") != "public"


def note_key(path: str) -> str:
    folder, _, name = path.rpartition("/")
    if (
        folder not in FOLDERS
        or not name.endswith(".md")
        or name.startswith((".", " "))
        or name[:-3].endswith((" ", "."))
        or any(c in '<>:"/\\|?*' or not c.isprintable() for c in name)
        or len(name.encode("utf-8")) > 100
        or re.match(r"^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *\.", name, re.I)
        or ".bak" in Path(name).suffixes
    ):
        raise ValueError("Invalid document path")
    return name


def _identity(path: str, source: str) -> str:
    name = note_key(path)
    if _MANAGED.fullmatch(name):
        return "name:" + name
    uid = (metadata(source) or {}).get("id") if "id" in source else None
    if isinstance(uid, str) and re.fullmatch(r"[a-fA-F0-9-]{36}", uid):
        return "id:" + uid.lower()
    # Legacy names such as _overview.md are reused by several subjects.
    return "path:" + path.lower()


def _safe_path(root: Path, key: str) -> Path:
    current = root
    for part in ("", *key.split("/")):
        current = current / part
        if current.is_symlink() or current.is_junction():
            raise ValueError("Linked document paths are not supported")
    return current


def validate_notes(notes: dict[str, str]) -> None:
    ids: set[str] = set()
    paths: set[str] = set()
    size = 0
    for key, source in notes.items():
        name = _identity(key, source)
        length = len(source.encode("utf-8"))
        size += length
        if (
            name in ids
            or key.lower() in paths
            or "\0" in source
            or length > MAX_NOTE_BYTES
            or size > MAX_TOTAL
            or len(ids) >= MAX_NOTES
        ):
            raise ValueError("Invalid or oversized documents")
        ids.add(name)
        paths.add(key.lower())


def read_notes(root: Path) -> dict[str, str]:
    with _lock:
        notes: dict[str, str] = {}
        remaining = MAX_TOTAL
        for folder in FOLDERS:
            for path in sorted(_safe_path(root, folder).glob("*.md")):
                if path.name.startswith(".") or ".bak" in path.suffixes:
                    continue
                key = f"{folder}/{path.name}"
                note_key(key)
                file = _safe_path(root, key)
                if (
                    not file.is_file()
                    or len(notes) >= MAX_NOTES
                    or file.stat().st_size > min(remaining, MAX_NOTE_BYTES)
                ):
                    raise ValueError("Invalid or oversized document")
                data = file.read_bytes()
                remaining -= len(data)
                notes[key] = data.decode("utf-8")
        validate_notes(notes)
        return notes


def save_note(root: Path, path: str, source: str, previous: tuple[str, str] | None) -> None:
    """Compare raw bytes on disk, including line endings, before a same-volume replacement."""
    with _lock:
        name = note_key(path)
        notes = read_notes(root)
        old = None
        if previous:
            key, expected = previous
            if note_key(key) != name or notes.pop(key, None) != expected:
                raise NoteConflictError
            if _protected_decision(key, expected):
                raise ProtectedDecisionError
            old = _safe_path(root, key)
        identity = _identity(path, source)
        if any(
            key.lower() == path.lower() or _identity(key, raw) == identity
            for key, raw in notes.items()
        ):
            raise NoteConflictError
        validate_notes({**notes, path: source})
        target = _safe_path(root, path)
        target.parent.mkdir(parents=True, exist_ok=True)
        with NamedTemporaryFile(dir=target.parent, prefix=".writing-", delete=False) as temp:
            pending = Path(temp.name)
        try:
            pending.write_bytes(source.encode("utf-8"))
            if (
                previous
                and old
                and (not old.is_file() or old.read_bytes() != previous[1].encode("utf-8"))
            ):
                raise NoteConflictError
            if target == old:
                os.replace(pending, target)
            else:
                if target.exists():
                    raise NoteConflictError
                if old:
                    old.rename(target)
                    try:
                        os.replace(pending, target)
                    except OSError:
                        target.rename(old)
                        raise
                else:
                    pending.rename(target)
        finally:
            pending.unlink(missing_ok=True)
