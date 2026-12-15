"""Scenario 12: a report file uploaded instead of fetched (the concierge route).

Someone downloads a report from the provider's own site and uploads it. The import run stores the file
as its raw object first, then parses, publishes and completes the stated window, through the same
ledger as every other run. It never calls the provider and never needs a credential.

Must observe: the same file twice is one run; a corrected file wins by version; a crash after the raw
save recovers without storing the file twice; an unreadable file fails with a fixed code and no
coverage; replaying an import re-reads the stored file."""

import csv
import hashlib
import json

import pytest

from jobs.sync.contract import ConnectionState, RunStatus, Window
from jobs.sync.runner import Outcome, execute
from jobs.sync.testing import csv_file

from .harness import DAY, START, Harness, WorkerKilled

WINDOW = Window(START, START + DAY)
FILE = csv_file([{"key": "ord-1", "version": "2026-11-01T10:00:00Z", "amount": "20.00"},
                 {"key": "ord-2", "version": "2026-11-01T11:00:00Z", "amount": "12.50"}])


def _ok(h: Harness, run_id: object) -> None:
    assert h.run(run_id).status is RunStatus.SUCCEEDED, h.run_row(run_id).error_code  # type: ignore[arg-type]


def test_an_upload_publishes_and_completes_its_window(implementations: Harness) -> None:
    h = implementations
    h.world.revoke_all(h.a.connection_id)  # an import needs no credential
    run_id, created = h.upload(FILE, WINDOW)
    h.drain()

    _ok(h, run_id)
    assert created
    records = h.records()
    assert sorted(records) == ["ord-1", "ord-2"]
    assert records["ord-1"].data["amount"] == "20.00"
    assert h.coverage() == (WINDOW.start, WINDOW.end)
    assert h.provider_calls == 0
    raws = h.ledger.raw_objects(run_id)
    assert [r.sha256 for r in raws] == [hashlib.sha256(FILE).hexdigest()]
    assert h.raw_store.get(raws[0].storage_key) == FILE  # raw first: the exact bytes are kept
    assert h.imports.get(run_id) is None  # the staged copy is gone
    events = [e for e in h.audit.events if e.action == "run.imported"]
    assert len(events) == 1 and events[0].detail["accepted"] == 2


def test_the_same_file_twice_is_one_run(implementations: Harness) -> None:
    h = implementations
    first, _ = h.upload(FILE, WINDOW)
    h.drain()
    again, created = h.upload(FILE, WINDOW)
    h.drain()
    assert again == first and not created
    assert len(h.ledger.raw_objects(first)) == 1


def test_a_corrected_file_is_a_new_run_and_newer_versions_win(implementations: Harness) -> None:
    h = implementations
    first, _ = h.upload(FILE, WINDOW)
    h.drain()
    fixed = csv_file([{"key": "ord-1", "version": "2026-11-01T12:00:00Z", "amount": "18.00"},
                      {"key": "ord-2", "version": "2026-11-01T09:00:00Z", "amount": "99.99"}])
    second, created = h.upload(fixed, WINDOW)
    h.drain()

    _ok(h, second)
    assert created and second != first
    records = h.records()
    assert records["ord-1"].data["amount"] == "18.00"  # newer version replaced it
    assert records["ord-2"].data["amount"] == "12.50"  # older version lost


def test_a_crash_after_the_raw_save_recovers_without_storing_twice(implementations: Harness) -> None:
    h = implementations
    run_id, _ = h.upload(FILE, WINDOW)
    h.kill.arm("save_raw")
    with pytest.raises(WorkerKilled):
        h.drain()
    assert h.coverage() == (None, None)

    h.recover_stalled()
    h.drain()

    _ok(h, run_id)
    assert len(h.ledger.raw_objects(run_id)) == 1
    assert len(h.records()) == 2
    assert h.imports.get(run_id) is None


def test_a_crash_before_the_raw_save_keeps_the_staged_file(implementations: Harness) -> None:
    h = implementations
    run_id, _ = h.upload(FILE, WINDOW)
    h.kill.arm("claim")
    with pytest.raises(WorkerKilled):
        h.drain()
    assert h.imports.get(run_id) is not None

    h.recover_stalled()
    h.drain()
    _ok(h, run_id)


@pytest.mark.parametrize("body", [
    b"not,a,report\n1,2,3\n",
    b"key,version,deleted,amount\n,2026-11-01,,1\n",
    b"\xff\xfe binary",
    pytest.param(b"key,version,deleted,amount\na,2026-11-01,," + b"x" * (csv.field_size_limit() + 1),
                 id="oversized-field"),
    pytest.param(b"key,version,deleted,amount\na,2026-11-01,\n", id="missing-data-cell"),
    pytest.param(b"key,version,deleted,amount\na,2026-11-01\n", id="missing-required-cell"),
    pytest.param(b"key,version,deleted,amount\na,2026-11-01,,1,extra\n", id="extra-cell"),
    pytest.param(b'key,version,deleted,amount\na,2026-11-01,,"42\n', id="unterminated-quote"),
    pytest.param(b"key,version,deleted,key\na,2026-11-01,,b\n", id="duplicate-required-header"),
    pytest.param(b"key,version,deleted,amount,amount\na,2026-11-01,,1,2\n", id="duplicate-data-header"),
])
def test_an_unreadable_file_fails_with_a_fixed_code(implementations: Harness, body: bytes) -> None:
    h = implementations
    run_id, _ = h.upload(body, WINDOW)
    h.drain()

    assert h.run(run_id).status is RunStatus.FAILED
    row = h.run_row(run_id)
    assert row.error_code == "file_unreadable"
    assert "report" not in (row.error_detail or "") and "2026-11-01" not in (row.error_detail or "")
    assert h.coverage() == (None, None)
    assert h.records() == {}
    [raw] = h.ledger.raw_objects(run_id)
    assert not raw.processed and h.raw_store.get(raw.storage_key) == body
    assert h.imports.get(run_id) is None  # kept in RawStore, so a fixed connector can replay it
    assert h.run(run_id).attempt == 1 and h.files.call_count == 1
    # A late queue delivery must not claim or parse this permanently bad file a second time.
    h.clock.advance(120)
    assert execute(run_id, h.deps()) is Outcome.NOOP
    assert h.run(run_id).attempt == 1 and h.files.call_count == 1


def test_quoted_multiline_and_empty_cells_remain_valid(implementations: Harness) -> None:
    h = implementations
    body = (b'\xef\xbb\xbfkey,version,deleted,amount\r\n'
            b'live,2026-11-01,false,"a, ""quoted"" value\r\nsecond line"\r\n'
            b'gone,2026-11-01,true,\r\n')
    run_id, _ = h.upload(body, WINDOW)
    h.drain()
    _ok(h, run_id)
    records = h.records()
    assert records["live"].data["amount"] == 'a, "quoted" value\r\nsecond line'
    assert records["gone"].data["amount"] == "" and records["gone"].deleted


def test_an_import_extends_coverage_next_to_fetched_windows(implementations: Harness) -> None:
    h = implementations
    fetched = h.submit(h.spec(window=Window(START, START + DAY)))
    h.drain()
    _ok(h, fetched)
    run_id, _ = h.upload(FILE, Window(START + DAY, START + 2 * DAY))
    h.drain()
    _ok(h, run_id)
    assert h.coverage() == (START, START + 2 * DAY)


def test_replaying_an_import_rereads_the_stored_file(implementations: Harness) -> None:
    h = implementations
    run_id, _ = h.upload(FILE, WINDOW)
    h.drain()
    reads = h.files.call_count

    replay = h.ledger.create_replay(run_id, h.files.version)
    # In production the connection's connector serves both runs; the harness picks by run kind.
    execute(replay, h.deps(providers=lambda _spec: h.files))

    _ok(h, replay)
    assert h.files.call_count == reads + 1
    assert h.provider_calls == 0
    assert h.coverage() == (WINDOW.start, WINDOW.end)


def test_nothing_from_the_file_reaches_the_audit_log(implementations: Harness) -> None:
    h = implementations
    h.upload(FILE, WINDOW)
    h.drain()
    logged = json.dumps([e.detail for e in h.audit.events])
    assert "ord-1" not in logged and "20.00" not in logged


@pytest.mark.parametrize("kind", ["import", "replay"])
@pytest.mark.parametrize("state", [ConnectionState.PAUSED, ConnectionState.RECONNECT_NEEDED,
                                   ConnectionState.DISCONNECTED])
def test_local_files_need_no_live_connection(
        implementations: Harness, kind: str, state: ConnectionState) -> None:
    h = implementations
    run_id, _ = h.upload(FILE, WINDOW)
    if kind == "replay":
        h.drain()
        run_id = h.ledger.create_replay(run_id, h.files.version)
    reads, coverage = h.files.call_count, h.coverage()
    h.connections.set(h.a.connection_id, state)
    outcome = execute(run_id, h.deps(providers=lambda _spec: h.files))
    if state is ConnectionState.DISCONNECTED:
        assert outcome is Outcome.FAILED
        assert h.run_row(run_id).error_code == "connection_unavailable"
        assert h.files.call_count == reads and h.coverage() == coverage
    else:
        assert outcome is Outcome.SUCCEEDED
        assert h.files.call_count == reads + 1 and len(h.records()) == 2
    assert h.provider_calls == 0
