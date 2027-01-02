"""History keeps inherited inputs and generated results independent of current branches."""

from __future__ import annotations

import hashlib
import json
from typing import TYPE_CHECKING

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from dreamulator.api_routes import worlds
from dreamulator.branch_history import BranchHistory, HistoryAction
from dreamulator.branch_manager import BranchManager
from dreamulator.build_jobs import local_compute_slot
from dreamulator.world_manager import WorldManager
from dreamulator.world_snapshot import export_snapshot, restore_snapshot

if TYPE_CHECKING:
    from pathlib import Path


@pytest.fixture
def world(tmp_path: Path) -> Path:
    root = WorldManager(tmp_path).create_world("sample", template="minimal", seed=42)
    manager = BranchManager(root)
    manager.create_branch("other", "climate")
    parent = manager.create_branch("islands", "geological")
    manager.create_branch("cold", "climate", parent="islands")
    (parent / "layers/geological/derived/coast.json").write_bytes(b"old")
    (root / "documents").mkdir(exist_ok=True)
    (root / "documents/city.md").write_bytes(b"notes")
    return root


def pin(world: Path, branch: str | None) -> BranchHistory:
    history = BranchHistory(world)
    history.apply(HistoryAction(revision=history.revision, action="pin", branch=branch))
    return BranchHistory(world)


def test_shared_files_and_portable_history(world: Path, tmp_path: Path) -> None:
    first = pin(world, "cold")
    key = next(iter(first.records))
    with pytest.raises(ValueError, match="unchanged"):
        pin(world, "cold")
    current = pin(world, "islands")
    item = next(i for i in current.report()["items"] if i["id"] == key)
    assert item["chain"] == ["islands", "cold"]
    assert len(item["shared_with"]) == 1
    assert 0 < item["exclusive"] < item["bytes"]
    (world / "documents/city.md").write_bytes(b"changed")
    (world / "branches/islands/layers/geological/derived/coast.json").write_bytes(b"new")
    BranchManager(world).delete_branch("cold")
    backup = tmp_path / "save.tar.gz"
    export_snapshot(world, backup)
    imported = restore_snapshot(backup, tmp_path / "recovery")
    restored = BranchHistory(imported)
    restored.apply(
        HistoryAction(
            action="restore", checkpoint=key, revision=restored.revision, target="recovered"
        )
    )
    copy = imported.parent / "recovered"
    assert (copy / "documents/city.md").read_bytes() == b"notes"
    assert (copy / "branches/islands/layers/geological/derived/coast.json").read_bytes() == b"old"
    assert BranchManager(copy).get_branch("cold").parent == "islands"
    assert not (copy / "branches/other").exists()
    assert not (copy / "branch-history").exists()
    assert WorldManager(copy.parent).load_world("recovered").metadata.name == "recovered"
    with pytest.raises(FileExistsError):
        restored.apply(
            HistoryAction(
                action="restore", checkpoint=key, revision=restored.revision, target="recovered"
            )
        )
    before = restored.report()["stored"]
    restored.apply(HistoryAction(action="remove", checkpoint=key, revision=restored.revision))
    remaining = BranchHistory(imported)
    assert before - remaining.report()["stored"] == item["exclusive"]
    remaining.apply(
        HistoryAction(
            action="restore",
            checkpoint=item["shared_with"][0],
            revision=remaining.revision,
            target="second",
        )
    )
    assert (copy.parent / "second/documents/city.md").read_bytes() == b"notes"


def test_damaged_history_never_publishes_or_collects_referenced_data(world: Path) -> None:
    history = pin(world, None)
    key = next(iter(history.records))
    blob = history.records[key].files["documents/city.md"][0]
    (history.root / f"{blob}.blob").write_bytes(b"error")
    with pytest.raises(ValueError, match="history_invalid"):
        history.apply(
            HistoryAction(action="restore", revision=history.revision, checkpoint=key, target="bad")
        )
    assert not (world.parent / "bad").exists()
    (history.root / f"{key}.json").write_bytes(b"{}")
    with pytest.raises(ValueError, match="history_invalid"):
        BranchHistory(world)


def test_invalid_manifest_path_and_orphan_recovery(world: Path) -> None:
    history = pin(world, "cold")
    unused = history.root / (hashlib.sha256(b"orphan").hexdigest() + ".blob")
    unused.write_bytes(b"orphan")
    current = BranchHistory(world)
    assert current.report()["unused"] == 6
    current.apply(HistoryAction(action="reclaim", revision=current.revision))
    assert not unused.exists()
    assert BranchHistory(world).revision == history.revision
    record = next(iter(history.records.values())).model_dump(mode="json")
    record["files"]["../outside.md"] = record["files"]["documents/city.md"]
    payload = json.dumps(record).encode()
    (history.root / (hashlib.sha256(payload).hexdigest() + ".json")).write_bytes(payload)
    with pytest.raises(ValueError, match="history_invalid"):
        BranchHistory(world)


def test_endpoint_conflicts_and_delete_protection(
    world: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    manager = WorldManager(world.parent)
    monkeypatch.setattr(worlds, "_manager", manager)
    app = FastAPI()
    app.include_router(worlds.router)
    client = TestClient(app)
    base = "/api/worlds/sample"
    url = base + "/branch-history"
    request = {"action": "pin", "revision": client.get(url).json()["revision"], "branch": "cold"}
    with local_compute_slot:
        assert client.post(url, json=request).status_code == 409
    assert client.post(url, json={**request, "branch": ".."}).status_code == 422
    result = client.post(url, json=request)
    assert result.status_code == 200
    assert client.post(url, json=request).json()["detail"] == "stale"
    assert client.delete(base).json()["detail"] == "history_present"
    with pytest.raises(ValueError, match="cold"):
        BranchManager(world).delete_branch("islands")
    with pytest.raises(ValueError, match="cold"):
        BranchManager(world).promote_branch("islands")
    assert client.delete(base + "/branches/cold").status_code == 204
    data = result.json()
    assert (
        client.post(
            url,
            json={
                "action": "remove",
                "checkpoint": data["items"][0]["id"],
                "revision": data["revision"],
            },
        ).json()["stored"]
        == 0
    )
    assert (world / "documents/city.md").read_bytes() == b"notes"


def test_browser_history_restores_native_results_and_identity(world: Path) -> None:
    history = BranchHistory(world, blob_sizes={})
    history.root.mkdir()
    files = {
        "world.yaml": (world / "world.yaml").read_bytes(),
        "branches/islands/branch.yaml": (world / "branches/islands/branch.yaml").read_bytes(),
        "build/build_profile.json": b'{"world":"sample"}',
        "branches/islands/build_profile.json": b'{"world":"sample","branch":null}',
        "maps/earth/map.yaml": b"creation input",
        "build/maps/earth/map.yaml": b"built",
        "build/layers/astronomy/derived/system_catalog.yaml": b"catalog",
        "branches/islands/layers/geological/derived/coast.json": b"island",
    }
    index = {name: (hashlib.sha256(data).hexdigest(), len(data)) for name, data in files.items()}
    history.apply_browser(
        HistoryAction(revision=history.revision, action="pin", branch="islands"), index
    )
    virtual = BranchHistory(world, blob_sizes=history.sizes)
    key = next(iter(virtual.records))
    with pytest.raises(ValueError, match="unchanged"):
        virtual.apply_browser(
            HistoryAction(revision=virtual.revision, action="pin", branch="islands"), index
        )
    for name, data in files.items():
        (history.root / (index[name][0] + ".blob")).write_bytes(data)
    native = BranchHistory(world)
    assert native.revision == virtual.revision
    native.apply(
        HistoryAction(revision=native.revision, action="restore", checkpoint=key, target="copy")
    )
    dest = world.parent / "copy"
    assert (dest / "maps/earth/map.yaml").read_bytes() == b"built"
    assert (dest / "layers/astronomy/derived/system_catalog.yaml").read_bytes() == b"catalog"
    assert (
        dest / "branches/islands/layers/geological/derived/coast.json"
    ).read_bytes() == b"island"
    assert (
        json.loads((dest / "branches/islands/build_profile.json").read_bytes())["branch"]
        == "islands"
    )
    for scope in [dest, dest / "branches/islands"]:
        assert json.loads((scope / "build_profile.json").read_bytes())["world"] == "copy"
