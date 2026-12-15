"""Report-file import: the upload stages the file and writes one outbox run and one audit event, in one
transaction; a refused upload writes none of them. File-only connections take no credentials."""
import asyncio
import hashlib
import json
import uuid
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from typing import Any, cast

import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient
from sqlalchemy import delete, func, select, text
from sqlalchemy.orm import Session

from app.audit.models import AuditEvent
from app.config import Settings
from app.connectors import imports_routes
from app.connectors import vault as vault_module
from app.connectors.imports_routes import import_max_bytes
from app.connectors.models import Connection, Credential, ImportFile, SyncRun
from app.db import engine_for, get_session
from app.workspaces.models import Workspace
from tests.auth_helpers import AuthHeaders
from tests.test_connections import KEK, api, vault  # noqa: F401 - fixtures
from tests.test_health_routes import make_conn, make_raw, make_run

FILE = b"key,version,deleted,amount\nord-1,2026-11-01T10:00:00Z,,20.00\n"
DAYS = {"start": "2026-11-01", "end": "2026-11-02"}


def _upload(client: TestClient, headers: dict[str, str], conn: Connection | str, *, body: bytes = FILE,
            dataset: str = "orders", **params: str) -> Any:
    cid = conn if isinstance(conn, str) else conn.id
    return client.post(f"/sync/connections/{cid}/datasets/{dataset}/imports", content=body,
                       params=DAYS | params,
                       headers=headers | {"content-type": "application/octet-stream"})


def _count(db: Session, model: Any) -> int:
    return db.scalar(select(func.count()).select_from(model)) or 0


def _nothing_written(db: Session) -> None:
    assert _count(db, SyncRun) == 0 and _count(db, ImportFile) == 0
    assert db.scalars(select(AuditEvent).where(AuditEvent.action == "run.import")).all() == []


@pytest.mark.parametrize("database_zone", ["UTC", "America/Los_Angeles"])
def test_an_upload_stages_the_file_and_queues_an_import_run(
        client: TestClient, db_session: Session, owner_workspace: str, owner_headers: dict[str, str],
        database_zone: str) -> None:
    db_session.execute(text("SELECT set_config('TimeZone', :zone, true)"), {"zone": database_zone})
    conn = make_conn(db_session, owner_workspace)
    r = _upload(client, owner_headers, conn, filename="secret-report.csv")
    assert r.status_code == 202, r.text
    out = r.json()
    assert (out["kind"], out["trigger"], out["status"]) == ("import", "manual", "queued")
    assert out["window_start"] == "2026-11-01T00:00:00Z"
    assert out["window_end"] == "2026-11-03T00:00:00Z"  # the end day is included

    run = db_session.get(SyncRun, uuid.UUID(out["id"]))
    assert run is not None and run.enqueued_at is None
    staged = db_session.get(ImportFile, run.id)
    sha = hashlib.sha256(FILE).hexdigest()
    assert staged is not None and (staged.body, staged.sha256, staged.size, staged.ext) == (FILE, sha, len(FILE), "csv")
    assert run.dedupe_key.endswith(f":{sha}")

    [event] = db_session.scalars(select(AuditEvent).where(AuditEvent.action == "run.import")).all()
    assert event.target_id == str(run.id)
    assert event.detail["sha256"] == sha and event.detail["size"] == str(len(FILE))
    stored = json.dumps(event.detail) + r.text
    assert "secret-report" not in stored and "ord-1" not in stored


def test_the_same_file_for_the_same_days_is_refused(
        client: TestClient, db_session: Session, owner_workspace: str, owner_headers: dict[str, str]) -> None:
    conn = make_conn(db_session, owner_workspace)
    assert _upload(client, owner_headers, conn).status_code == 202
    again = _upload(client, owner_headers, conn)
    assert again.status_code == 409
    assert _count(db_session, SyncRun) == 1 and _count(db_session, ImportFile) == 1
    assert _upload(client, owner_headers, conn, body=FILE + b"ord-2,2026-11-01T11:00:00Z,,1\n").status_code == 202
    assert _upload(client, owner_headers, conn, start="2026-11-02").status_code == 202


def test_parallel_identical_uploads_stage_one_run_and_audit_event(
        client: TestClient, settings: Settings, auth: AuthHeaders, monkeypatch: pytest.MonkeyPatch) -> None:
    engine = engine_for(settings.database_url)
    org_id = f"report-concurrency-{uuid.uuid4()}"
    with Session(engine) as seed:
        ws = Workspace(name="Synthetic concurrent upload", owner_user_id="u-upload", zitadel_org_id=org_id,
                       status="ready")
        seed.add(ws)
        seed.flush()
        workspace_id, connection_id = ws.id, make_conn(seed, ws.id).id
        seed.commit()

    def request_session() -> Iterator[Session]:
        with Session(engine) as session:
            yield session

    # Synchronize after both bodies are read and immediately before the real DB lock/insert.
    # Two clients have their own app loops and their own DB sessions, unlike the normal fixture.
    rendezvous = Barrier(2)
    read_capped = imports_routes._read_capped

    async def read_together(request: Request, limit: int) -> bytes:
        data = await read_capped(request, limit)
        await asyncio.to_thread(rendezvous.wait, 10)
        return data

    app = cast(FastAPI, client.app)
    headers = auth("u-upload", {org_id: "owner"})
    def upload() -> Any:
        with TestClient(app) as request_client:
            return _upload(request_client, headers, str(connection_id))

    try:
        monkeypatch.setitem(app.dependency_overrides, get_session, request_session)
        monkeypatch.setattr(imports_routes, "_read_capped", read_together)
        with ThreadPoolExecutor(max_workers=2) as pool:
            uploads = [pool.submit(upload), pool.submit(upload)]
            accepted, duplicate = sorted((call.result(timeout=20) for call in uploads),
                                         key=lambda response: response.status_code)
        assert (accepted.status_code, duplicate.status_code) == (202, 409), (accepted.text, duplicate.text)
        assert duplicate.json()["detail"] == "A run already exists for this file and date range. Check Runs for its status."

        with Session(engine) as check:
            run = check.scalars(select(SyncRun).where(SyncRun.connection_id == connection_id)).one()
            staged = check.scalars(select(ImportFile).where(ImportFile.workspace_id == workspace_id)).one()
            event = check.scalars(select(AuditEvent).where(
                AuditEvent.workspace_id == workspace_id, AuditEvent.action == "run.import")).one()
            assert str(run.id) == accepted.json()["id"] == event.target_id
            assert run.status == "queued" and run.enqueued_at is None
            assert staged.run_id == run.id and staged.body == FILE
            assert staged.sha256 == event.detail["sha256"] == hashlib.sha256(FILE).hexdigest()
    finally:
        # The backend's metadata-only test schema has no migration-only audit trigger.
        with engine.begin() as cleanup:
            for model in (AuditEvent, ImportFile, SyncRun, Connection):
                cleanup.execute(delete(model).where(model.workspace_id == workspace_id))
            cleanup.execute(delete(Workspace).where(Workspace.id == workspace_id))


@pytest.mark.parametrize(("params", "body", "code"), [
    ({"start": "2026-11-03", "end": "2026-11-01"}, FILE, 422),  # end before start
    ({"start": "2025-01-01", "end": "2026-11-01"}, FILE, 422),  # longer than a year
    ({"ext": "exe"}, FILE, 422),
    ({"start": "9999-12-31", "end": "9999-12-31"}, FILE, 422),
    ({}, b"", 422),  # empty
    ({}, b"x" * 101, 413),  # over the cap (100 bytes in this test)
])
def test_refused_uploads_write_nothing(client: TestClient, db_session: Session, owner_workspace: str,
                                       owner_headers: dict[str, str], params: dict[str, str], body: bytes,
                                       code: int) -> None:
    client.app.dependency_overrides[import_max_bytes] = lambda: 100  # type: ignore[attr-defined]
    conn = make_conn(db_session, owner_workspace)
    r = _upload(client, owner_headers, conn, body=body, **params)
    assert r.status_code == code, r.text
    _nothing_written(db_session)


def test_a_disconnected_connection_refuses_uploads(
        client: TestClient, db_session: Session, owner_workspace: str, owner_headers: dict[str, str]) -> None:
    conn = make_conn(db_session, owner_workspace, state="disconnected")
    assert _upload(client, owner_headers, conn).status_code == 409
    _nothing_written(db_session)


def test_another_workspaces_connection_is_not_found(
        client: TestClient, db_session: Session, owner_headers: dict[str, str]) -> None:
    other = Workspace(name="Other", owner_user_id="u-other", zitadel_org_id="org-other", status="ready")
    db_session.add(other)
    db_session.flush()
    conn = make_conn(db_session, other.id)
    assert _upload(client, owner_headers, conn).status_code == 404
    assert _upload(client, owner_headers, str(uuid.uuid4())).status_code == 404
    _nothing_written(db_session)


def test_an_import_without_a_recoverable_source_cannot_be_retried(
        client: TestClient, db_session: Session, owner_workspace: str, owner_headers: dict[str, str]) -> None:
    conn = make_conn(db_session, owner_workspace)
    failed = make_run(db_session, conn, status="failed", kind="import", trigger="manual",
                      error_code="file_unreadable")
    r = client.post(f"/sync/runs/{failed.id}/retry", headers=owner_headers)
    assert r.status_code == 409 and "upload a corrected file" in r.json()["detail"]


# ---- file-only connections


def _file_only(api: TestClient, headers: dict[str, str]) -> dict[str, Any]:  # noqa: F811
    r = api.post("/connections", headers=headers, json={
        "provider": "synthetic_file", "account_ref": "seller-1", "display_name": "Reports by hand"})
    assert r.status_code == 201, r.text
    return dict(r.json())


def test_a_file_only_connection_needs_no_credentials(
        api: TestClient, db_session: Session, owner_headers: dict[str, str]) -> None:  # noqa: F811
    out = _file_only(api, owner_headers)
    assert out["file_only"] is True and out["has_credential"] is False and out["state"] == "healthy"
    assert db_session.get(Credential, uuid.UUID(out["id"])) is None
    r = _upload(api, owner_headers, out["id"])
    assert r.status_code == 202, r.text


def test_a_file_only_connection_refuses_credentials_schedules_and_refresh(
        api: TestClient, db_session: Session, owner_headers: dict[str, str]) -> None:  # noqa: F811
    r = api.post("/connections", headers=owner_headers, json={
        "provider": "synthetic_file", "account_ref": "seller-2", "display_name": "x",
        "credentials": {"access_token": "synthetic-token"}})
    assert r.status_code == 422
    r = api.post("/connections", headers=owner_headers, json={
        "provider": "synthetic", "account_ref": "acct-9", "display_name": "x"})
    assert r.status_code == 422 and "required" in r.text

    cid = _file_only(api, owner_headers)["id"]
    assert api.post(f"/connections/{cid}/reconnect", headers=owner_headers,
                    json={"credentials": {"access_token": "synthetic-token"}}).status_code == 409
    assert api.put(f"/connections/{cid}/schedules/orders", headers=owner_headers,
                   json={"cron": "0 * * * *"}).status_code == 409
    assert api.post(f"/sync/connections/{cid}/datasets/orders/refresh", headers=owner_headers).status_code == 409


def test_an_api_connection_reports_it_is_not_file_only(
        api: TestClient, owner_headers: dict[str, str]) -> None:  # noqa: F811
    r = api.post("/connections", headers=owner_headers, json={
        "provider": "synthetic", "account_ref": "acct-1", "display_name": "x",
        "credentials": {"access_token": "synthetic-token"}})
    assert r.status_code == 201 and r.json()["file_only"] is False


def test_a_file_only_connection_needs_no_vault(client: TestClient, owner_headers: dict[str, str],
                                               monkeypatch: pytest.MonkeyPatch) -> None:
    """A stack with no connector key can still take reports by hand; an API connection still gets the 503."""
    vault_module._cached_vault.cache_clear()
    monkeypatch.setenv("CONNECTOR_LOCAL_KEK", KEK)
    monkeypatch.setenv("APP_ENV", "production")  # a local key outside local: misconfigured
    monkeypatch.delenv("CONNECTOR_KMS_KEY_ID", raising=False)
    try:
        r = client.post("/connections", headers=owner_headers, json={
            "provider": "synthetic_file", "account_ref": "seller-3", "display_name": "x"})
        assert r.status_code == 201, r.text
        r = client.post("/connections", headers=owner_headers, json={
            "provider": "synthetic", "account_ref": "acct-3", "display_name": "x",
            "credentials": {"access_token": "synthetic-token"}})
        assert r.status_code == 503 and KEK not in r.text
    finally:
        vault_module._cached_vault.cache_clear()


@pytest.mark.parametrize("state", ["healthy", "paused", "reconnect_needed"])
def test_a_staged_import_restarts_the_same_run_once(
        client: TestClient, db_session: Session, owner_workspace: str,
        owner_headers: dict[str, str], state: str) -> None:
    conn = make_conn(db_session, owner_workspace, state=state)
    response = _upload(client, owner_headers, conn)
    assert response.status_code == 202
    run = db_session.get(SyncRun, uuid.UUID(response.json()["id"]))
    assert run is not None
    dedupe, created = run.dedupe_key, run.created_at
    run.status, run.stage, run.attempt = "failed", "fetching", 26
    run.error_code, run.error_detail = "provider_unknown", "connector missing"
    run.checkpoint = {"connector_version": "old", "failures": 5}
    run.enqueued_at = run.finished_at = run.started_at = run.created_at
    run.queue_job_id = 123
    db_session.flush()

    r = client.post(f"/sync/runs/{run.id}/retry", headers=owner_headers)
    assert r.status_code == 202, r.text
    assert r.json()["id"] == str(run.id)
    db_session.refresh(run)
    assert (run.status, run.stage, run.attempt) == ("queued", "pending", 0)
    assert run.checkpoint == {} and run.error_code is None and run.error_detail is None
    assert run.finished_at is None and run.started_at is None
    assert run.enqueued_at is None and run.queue_job_id is None
    assert (run.dedupe_key, run.created_at) == (dedupe, created)
    assert db_session.get(ImportFile, run.id).body == FILE
    assert client.post(f"/sync/runs/{run.id}/retry", headers=owner_headers).status_code == 409
    assert _upload(client, owner_headers, conn).status_code == 409
    assert _count(db_session, SyncRun) == 1
    [event] = db_session.scalars(select(AuditEvent).where(AuditEvent.action == "run.retry")).all()
    assert event.target_id == str(run.id) and event.detail["previous_attempt"] == "26"


@pytest.mark.parametrize("raw_saved", [False, True])
def test_an_import_restart_refuses_disconnection_or_saved_raw(
        client: TestClient, db_session: Session, owner_workspace: str,
        owner_headers: dict[str, str], raw_saved: bool) -> None:
    conn = make_conn(db_session, owner_workspace)
    response = _upload(client, owner_headers, conn)
    run = db_session.get(SyncRun, uuid.UUID(response.json()["id"]))
    assert run is not None
    run.status = "failed"
    if raw_saved:
        make_raw(db_session, run, 0)
    else:
        conn.state = "disconnected"
    db_session.flush()
    r = client.post(f"/sync/runs/{run.id}/retry", headers=owner_headers)
    assert r.status_code == 409
    if raw_saved:
        assert "replay" in r.json()["detail"].lower()
    db_session.refresh(run)
    assert run.status == "failed" and db_session.get(ImportFile, run.id).body == FILE
    assert db_session.scalars(select(AuditEvent).where(AuditEvent.action == "run.retry")).all() == []
