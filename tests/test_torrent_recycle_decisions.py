from pathlib import Path

import pytest

from tankarr.database import Database
from tankarr.torrents import TorrentManager
from tests.test_torrents import (
    FakeMetadata,
    FakeProwlarr,
    FakeQBitTorrent,
    FakeService,
    SuccessfulImporter,
    release,
    seed,
)


def context(tmp_path):
    database = Database(tmp_path / "db.sqlite3")
    database.initialize()
    seed(database)
    job = database.create_torrent_download("kamui", release())
    content = tmp_path / "download"
    content.mkdir()
    (content / "v1.cbz").write_bytes(b"retained bytes")
    qbit = FakeQBitTorrent(content)
    manager = TorrentManager(
        database,
        FakeService(tmp_path),
        SuccessfulImporter(),
        FakeMetadata(),
        FakeProwlarr(),
        qbit,
    )
    return database, manager, qbit, job, content


@pytest.mark.asyncio
async def test_client_failure_preserves_payload_and_next_poll_retries(
    tmp_path, monkeypatch
):
    database, manager, qbit, job, content = context(tmp_path)
    original = qbit.delete_torrent

    async def unavailable(*args, **kwargs):
        raise OSError("client temporarily unavailable")

    monkeypatch.setattr(qbit, "delete_torrent", unavailable)
    failed = await manager._refuse_import(job, content, "No useful books")
    assert failed["qbit_state"] == "recycle_pending"
    assert (content / "v1.cbz").read_bytes() == b"retained bytes"
    monkeypatch.setattr(qbit, "delete_torrent", original)
    await manager.poll_once()
    completed = database.get_torrent_download(job["id"])
    assert completed["qbit_state"] == "removed"
    retired = Path(completed["language_evidence"]["retired_payload"])
    assert (retired / "v1.cbz").read_bytes() == b"retained bytes"
    assert not content.exists()
    assert qbit.deleted == [(job["info_hash"], False)]


@pytest.mark.asyncio
async def test_shared_payload_is_neither_detached_nor_moved(tmp_path, monkeypatch):
    database, manager, qbit, job, content = context(tmp_path)
    second = database.create_torrent_download(
        "kamui", {**release(info_hash="a" * 40), "id": "another-pack"}
    )
    database.update_torrent_download(second["id"], content_path=content / "v1.cbz")
    # UI pagination can omit the older sharing job; safety checks use the ledger.
    monkeypatch.setattr(database, "list_torrent_downloads", lambda **kwargs: [])
    failed = await manager._refuse_import(job, content, "No useful books")
    assert failed["qbit_state"] == "recycle_pending"
    assert content.exists() and not qbit.deleted


@pytest.mark.asyncio
async def test_successful_partial_pack_persists_import_and_skip_decisions(tmp_path):
    database, manager, qbit, job, content = context(tmp_path)

    class PartialImporter:
        async def import_torrent_download(self, job, content, **options):
            assert options["automatic_decision"] and options["skip_unnumbered"]
            assert not options["confirm_language"]
            return {
                "books": 1,
                "paths": ["library/v12.cbz"],
                "already_owned": 14,
                "already_owned_paths": ["v01.cbz"],
                "skipped_paths": ["extras.cbz"],
                "skip_decisions": [{"path": "extras.cbz", "reason": "unnumbered"}],
                "language_evidence": {"verdict": "confirmed"},
            }

    manager.importer = PartialImporter()
    result = await manager._import(job, {}, confirm_language=False)
    # Some selected files did not land: partial, not failed — the row stays
    # actionable and the payload is retained for a later force import.
    assert result["status"] == "partial"
    assert result["message"] == "Imported 1 of 16 books"
    assert result["imported_paths"] == ["library/v12.cbz"]
    assert result["language_evidence"]["import_decisions"] == {
        "imported_paths": ["library/v12.cbz"],
        "already_owned_paths": ["v01.cbz"],
        "skipped": [{"path": "extras.cbz", "reason": "unnumbered"}],
    }
    assert content.exists() and not qbit.deleted


@pytest.mark.asyncio
async def test_new_attempt_of_same_job_recycles_its_own_payload(tmp_path):
    database, manager, qbit, job, content = context(tmp_path)
    first = await manager._refuse_import(job, content, "First refusal")
    first_path = Path(first["language_evidence"]["retired_payload"])
    database.retry_torrent_download(job["id"])
    content.mkdir()
    (content / "v1.cbz").write_bytes(b"second attempt")
    next_job = database.get_torrent_download(job["id"])
    second = await manager._refuse_import(next_job, content, "Second refusal")
    second_path = Path(second["language_evidence"]["retired_payload"])
    assert first_path != second_path
    assert (first_path / "v1.cbz").read_bytes() == b"retained bytes"
    assert (second_path / "v1.cbz").read_bytes() == b"second attempt"
    assert second["qbit_state"] == "removed" and not content.exists()


@pytest.mark.asyncio
async def test_misconfigured_download_root_cannot_retire_library(tmp_path):
    database, manager, qbit, job, content = context(tmp_path)
    manager.settings.library_dir = content
    failed = await manager._refuse_import(job, content, "No useful books")
    assert failed["qbit_state"] == "recycle_pending"
    assert (content / "v1.cbz").read_bytes() == b"retained bytes"
    assert not qbit.deleted


REFUSAL_MESSAGE = (
    "Import refused: the pages or release language conflict with the series language."
)


@pytest.mark.asyncio
async def test_seed_action_keeps_refused_torrent_in_client_and_payload_in_place(
    tmp_path,
):
    # R8: under "seed" a refusal must not hit-and-run — the client entry stays
    # and the payload is retained in the download dir for the operator.
    database, manager, qbit, job, content = context(tmp_path)
    manager.service.settings.torrent_completed_action = "seed"
    failed = await manager._refuse_import(job, content, REFUSAL_MESSAGE)
    assert failed["status"] == "failed"
    assert failed["qbit_state"] == "review_required"
    assert qbit.deleted == []
    assert (content / "v1.cbz").read_bytes() == b"retained bytes"
    stored = database.get_torrent_download(job["id"])
    assert stored["status"] == "failed"
    assert stored["qbit_state"] == "review_required"
    assert REFUSAL_MESSAGE in stored["message"]


@pytest.mark.asyncio
async def test_remove_after_import_action_removes_torrent_and_recycles_payload(
    tmp_path, caplog
):
    # R8: under "remove_after_import" the refusal path keeps today's behavior —
    # detach from the client without deleting files, move the payload to the
    # service recycle bin, and say so in the job message.
    import logging

    database, manager, qbit, job, content = context(tmp_path)
    manager.service.settings.torrent_completed_action = "remove_after_import"
    with caplog.at_level(logging.DEBUG):
        failed = await manager._refuse_import(job, content, REFUSAL_MESSAGE)
    assert failed["status"] == "failed"
    assert failed["qbit_state"] == "removed"
    assert qbit.deleted == [(job["info_hash"], False)]
    retired = Path(failed["language_evidence"]["retired_payload"])
    assert (retired / "v1.cbz").read_bytes() == b"retained bytes"
    assert not content.exists()
    assert "recycle bin" in failed["message"]
    # The successful retirement is a debug line naming the job and the bin
    # entry; the refusal itself stays a warning.
    debug_text = "\n".join(
        record.getMessage()
        for record in caplog.records
        if record.levelno == logging.DEBUG
    )
    assert "Retired refused payload of job" in debug_text


@pytest.mark.asyncio
async def test_remove_when_seeded_recycles_payload_only_after_seeding_finishes(
    tmp_path,
):
    # R8: under "remove_when_seeded" the refused torrent keeps seeding; only
    # when qBittorrent pauses it at the seeding limits is the client entry
    # removed and the payload moved to the recycle bin.
    database, manager, qbit, job, content = context(tmp_path)
    manager.service.settings.torrent_completed_action = "remove_when_seeded"
    failed = await manager._refuse_import(job, content, REFUSAL_MESSAGE)
    assert failed["status"] == "failed"
    assert qbit.deleted == []
    assert (content / "v1.cbz").read_bytes() == b"retained bytes"
    # The torrent reached its ratio/time limit and qBittorrent paused it.
    qbit.current = {
        "hash": job["info_hash"],
        "category": "tankarr",
        "state": "stoppedUP",
        "progress": 1,
    }
    await manager._finish_seeded()
    finished = database.get_torrent_download(job["id"])
    assert any(info_hash == job["info_hash"] for info_hash, _ in qbit.deleted)
    assert finished["qbit_state"] == "removed"
    retired = Path(finished["language_evidence"]["retired_payload"])
    assert (retired / "v1.cbz").read_bytes() == b"retained bytes"
    assert not (content / "v1.cbz").exists()
    assert "recycle bin" in finished["message"]
