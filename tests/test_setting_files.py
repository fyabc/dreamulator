from pathlib import Path

import pytest

from dreamulator.setting_files import MAX_NOTE_BYTES, NoteConflictError, read_notes, save_note

NAME = "note-00000000-0000-0000-0000-000000000001.md"
KEY = f"layers/civilization/input/{NAME}"


def test_revision_and_restoring_trash(tmp_path: Path) -> None:
    raw = "港口\r\n"
    trash = f"design-notes/trash/civilization/{NAME}"
    save_note(tmp_path, KEY, raw, None)
    assert read_notes(tmp_path) == {KEY: raw}
    (tmp_path / KEY).write_bytes(b"other")
    with pytest.raises(NoteConflictError):
        save_note(tmp_path, KEY, "mine", (KEY, raw))
    with pytest.raises(NoteConflictError):
        save_note(tmp_path, trash, raw, None)
    save_note(tmp_path, trash, "other", (KEY, "other"))
    assert read_notes(tmp_path) == {trash: "other"}
    save_note(tmp_path, KEY, "other", (trash, "other"))
    assert read_notes(tmp_path) == {KEY: "other"}


@pytest.mark.parametrize(
    "key", [f"../{KEY}", "world.yaml", "design-notes/../existing.md", f"maps/{NAME}"]
)
def test_limit_managed_paths(tmp_path: Path, key: str) -> None:
    with pytest.raises(ValueError):
        save_note(tmp_path, key, "note", None)
    assert not list(tmp_path.iterdir())


def test_size_limit_is_in_bytes(tmp_path: Path) -> None:
    with pytest.raises(ValueError):
        save_note(tmp_path, KEY, "字" * (MAX_NOTE_BYTES // 3 + 1), None)
    assert not list(tmp_path.iterdir())


def test_same_named_overviews_and_visibility(tmp_path: Path) -> None:
    from dreamulator.setting_files import is_personal

    original = "---\ntitle: 总览\ntype: overview\n---\n{{ star }}"
    paths = [f"layers/{subject}/input/_overview.md" for subject in ("astronomy", "ecology")]
    for key in paths:
        save_note(tmp_path, key, original, None)
        assert not is_personal(tmp_path / key)
    assert len(read_notes(tmp_path)) == 2
    trash = "documents/trash/ecology/_overview.md"
    save_note(tmp_path, trash, original, (paths[1], original))
    assert read_notes(tmp_path) == {paths[0]: original, trash: original}
    key = "layers/civilization/input/延林城志.md"
    save_note(tmp_path, key, "---\nvisibility: private\n---\n{{ raw }}", None)
    assert is_personal(tmp_path / key)


@pytest.mark.parametrize(
    "status", ["accepted", "certified-current", "current", "superseded by 0007", "deprecated"]
)
def test_decisions_cannot_be_rewritten_or_moved(tmp_path: Path, status: str) -> None:
    from dreamulator.setting_files import ProtectedDecisionError

    path = "design-notes/0001-first.md"
    raw = f"\ufeff---\r\ntype: design-note\r\nstatus: {status} # review\r\n---\r\nfirst"
    save_note(tmp_path, path, raw, None)
    for target in (path, "documents/0001-first.md", "documents/trash/design-notes/0001-first.md"):
        with pytest.raises(ProtectedDecisionError):
            save_note(tmp_path, target, "changed", (path, raw))
    assert read_notes(tmp_path) == {path: raw}


def test_draft_decision_can_be_edited(tmp_path: Path) -> None:
    key = "design-notes/draft.md"
    raw = "---\ntype: design-note\nstatus: proposed\n---\n"
    save_note(tmp_path, key, raw, None)
    save_note(tmp_path, key, raw + "new", (key, raw))
    assert read_notes(tmp_path) == {key: raw + "new"}
