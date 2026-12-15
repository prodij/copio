"""One synthetic sync through every real piece: a schedule row, the scheduler tick, the dispatcher, a
Procrastinate worker, and the runner the worker loads by default (`build_executor`, built from the
environment), on Postgres and moto S3. Then an operator replay, for the audit trail."""

import base64
import json
import os
import subprocess
import uuid
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import boto3
import pytest
from moto import mock_aws
from sqlalchemy import Engine, text

from jobs.sync.contract import RunStatus
from jobs.sync.credentials import LocalKeyWrapper, Secret, Vault
from jobs.sync.dispatcher import Dispatcher
from jobs.sync.engine import ProcrastinateEngine
from jobs.sync.ledger import PgLedger
from jobs.sync.runner import build_executor, register_provider, unregister_provider
from jobs.sync.scheduler import Scheduler
from jobs.sync.testing import SyntheticFeed, SyntheticWorld

BUCKET = "e2e-raw"
TOKEN = "tok-e2e"  # noqa: S105 - synthetic, not a secret
PROVIDER = "synthetic-feed"


@pytest.fixture
def db(clean_tables: Engine) -> Iterator[Engine]:
    yield clean_tables
    with clean_tables.begin() as conn:
        conn.execute(text("truncate procrastinate_jobs, procrastinate_events, procrastinate_periodic_defers,"
                          " procrastinate_workers cascade"))


@pytest.fixture
def s3() -> Iterator[object]:
    with mock_aws():
        client = boto3.client("s3", region_name="us-east-1")
        client.create_bucket(Bucket=BUCKET)
        yield client


def test_a_scheduled_sync_end_to_end(db: Engine, pg_url: str, two_workspaces: tuple[str, str], s3: object,
                                     monkeypatch: pytest.MonkeyPatch) -> None:
    kek = os.urandom(32)
    for name, value in {"DATABASE_URL": pg_url, "RAW_BUCKET": BUCKET, "AWS_DEFAULT_REGION": "us-east-1",
                        "CONNECTOR_LOCAL_KEK": base64.b64encode(kek).decode()}.items():
        monkeypatch.setenv(name, value)
    for name in ("S3_ENDPOINT_URL", "APP_ENV", "CONNECTOR_KMS_KEY_ID", "SYNC_PROVIDERS"):
        monkeypatch.delenv(name, raising=False)

    # A connected synthetic account with an encrypted credential and an hourly schedule.
    workspace_id = uuid.UUID(two_workspaces[0])
    connection_id = uuid.uuid4()
    with db.begin() as conn:
        conn.execute(text(
            "insert into connections (id, workspace_id, provider, account_ref, display_name)"
            " values (:id, :ws, :provider, 'acct-e2e', 'Synthetic e2e')"),
            {"id": connection_id, "ws": workspace_id, "provider": PROVIDER})
        vault = Vault(LocalKeyWrapper(kek))
        blob = vault.seal(connection_id, Secret(access_token=TOKEN, extra={}))
        conn.execute(text("insert into credentials (connection_id, ciphertext, key_id) values (:id, :b, :k)"),
                     {"id": connection_id, "b": blob, "k": vault.key_id})
        conn.execute(text("insert into sync_schedules (connection_id, dataset, kind, cron)"
                          " values (:id, 'events', 'incremental', '0 * * * *')"), {"id": connection_id})

    world = SyntheticWorld()
    world.grant(connection_id, TOKEN)
    feed = SyntheticFeed(world)
    register_provider(PROVIDER, lambda spec: feed)
    try:
        # Scheduler → outbox row.
        tick = Scheduler(db, connector_version=lambda provider: feed.version).tick(datetime.now(UTC))
        [run_id] = tick.created

        # Dispatcher → Procrastinate job carrying the run id only.
        engine = ProcrastinateEngine(pg_url, executor=build_executor(), db=db)
        assert Dispatcher(engine).drain() == 1
        with db.connect() as conn:
            [args] = conn.execute(text("select args from procrastinate_jobs")).scalars().all()
        assert args == {"run_id": str(run_id)}

        # Worker → runner → ledger.
        engine.run_worker(queues=["sync", "backfill"], until_idle=True)

        ledger = PgLedger(db)
        run = ledger.get_run(run_id)
        assert run is not None and run.status is RunStatus.SUCCEEDED
        assert feed.call_count == 1
        with db.connect() as conn:
            records = conn.execute(text(
                "select record_key, workspace_id, run_id from synced_records where connection_id = :c"),
                {"c": connection_id}).all()
            stream = conn.execute(text(
                "select covered_from, covered_to, last_publish_run_id from sync_streams"
                " where connection_id = :c and dataset = 'events'"), {"c": connection_id}).one()
            raw = conn.execute(text("select storage_key, processed_at from raw_objects where run_id = :r"),
                               {"r": run_id}).all()
        assert len(records) == 3 and {r.workspace_id for r in records} == {workspace_id}
        assert (stream.covered_from, stream.covered_to) == (run.spec.window.start, run.spec.window.end)
        assert stream.last_publish_run_id == run_id
        assert len(raw) == 1 and raw[0].processed_at is not None
        assert s3.get_object(Bucket=BUCKET, Key=raw[0].storage_key)["Body"].read()  # type: ignore[attr-defined]
        assert ledger.verify_run(run_id)["coverage_advanced"] is True

        # Operator replay → outbox → queue → runner, leaving a system audit event.
        replay_id = ledger.create_replay(run_id, feed.version, requested_by="user-1")
        assert Dispatcher(engine).drain() == 1
        engine.run_worker(queues=["sync", "backfill"], until_idle=True)
        replay = ledger.get_run(replay_id)
        assert replay is not None and replay.status is RunStatus.SUCCEEDED
        assert feed.call_count == 1  # replay never called the provider
        with db.connect() as conn:
            events = conn.execute(text(
                "select workspace_id, actor_type, action, target_id, detail from audit_events")).all()
        [event] = [e for e in events if e.action == "run.replay"]
        assert (event.workspace_id, event.actor_type, event.target_id) == (workspace_id, "system",
                                                                           str(replay_id))
        detail = event.detail if isinstance(event.detail, dict) else json.loads(event.detail)
        assert detail["replay_of"] == str(run_id) and detail["coverage_advanced"] is True
        assert TOKEN not in json.dumps([dict(e._mapping) for e in events], default=str)
    finally:
        unregister_provider(PROVIDER)


def test_an_uploaded_file_end_to_end(db: Engine, pg_url: str, two_workspaces: tuple[str, str], s3: object,
                                     monkeypatch: pytest.MonkeyPatch) -> None:
    """A file-only connection (no credential at all) on a stack with no connector key, like a fresh local
    one: an upload staged the way the backend's route does it, then the dispatcher, a worker, and the
    runner with providers loaded from SYNC_PROVIDERS."""
    import hashlib

    from jobs.sync.imports import PgImportStaging
    from jobs.sync.testing import csv_file

    for name, value in {"DATABASE_URL": pg_url, "RAW_BUCKET": BUCKET, "AWS_DEFAULT_REGION": "us-east-1",
                        "SYNC_PROVIDERS": "jobs.sync.testing.files:register"}.items():
        monkeypatch.setenv(name, value)
    for name in ("S3_ENDPOINT_URL", "APP_ENV", "CONNECTOR_KMS_KEY_ID", "CONNECTOR_LOCAL_KEK"):
        monkeypatch.delenv(name, raising=False)

    workspace_id = uuid.UUID(two_workspaces[0])
    connection_id, run_id = uuid.uuid4(), uuid.uuid4()
    body = csv_file([{"key": "ord-1", "version": "2026-11-01T10:00:00Z", "amount": "20.00"}])
    sha = hashlib.sha256(body).hexdigest()
    start, end = datetime(2026, 11, 1, tzinfo=UTC), datetime(2026, 11, 2, tzinfo=UTC)
    with db.begin() as conn:
        conn.execute(text(
            "insert into connections (id, workspace_id, provider, account_ref, display_name)"
            " values (:id, :ws, 'synthetic_file', 'seller-e2e', 'Reports by hand')"),
            {"id": connection_id, "ws": workspace_id})
        conn.execute(text(
            "insert into sync_runs (id, workspace_id, connection_id, dataset, kind, trigger, window_start,"
            " window_end, connector_version, dedupe_key, status)"
            " values (:id, :ws, :c, 'orders', 'import', 'manual', :s, :e, 'unknown', :k, 'queued')"),
            {"id": run_id, "ws": workspace_id, "c": connection_id, "s": start, "e": end,
             "k": f"{connection_id}:orders:import:{start.isoformat()}:{end.isoformat()}:{sha}"})
    PgImportStaging(db).stage(run_id, workspace_id, body, "csv", sha)

    try:
        engine = ProcrastinateEngine(pg_url, executor=build_executor(), db=db)
        assert Dispatcher(engine).drain() == 1
        engine.run_worker(queues=["sync", "backfill"], until_idle=True)

        run = PgLedger(db).get_run(run_id)
        assert run is not None and run.status is RunStatus.SUCCEEDED, run
        with db.connect() as conn:
            record = conn.execute(text("select data from synced_records where connection_id = :c"),
                                  {"c": connection_id}).one()
            stream = conn.execute(text("select covered_from, covered_to from sync_streams"
                                       " where connection_id = :c"), {"c": connection_id}).one()
            staged = conn.execute(text("select count(*) from import_files")).scalar_one()
            [raw] = conn.execute(text("select storage_key, sha256 from raw_objects where run_id = :r"),
                                 {"r": run_id}).all()
        assert record.data["amount"] == "20.00"
        assert (stream.covered_from, stream.covered_to) == (start, end)
        assert staged == 0
        assert raw.sha256 == sha
        assert s3.get_object(Bucket=BUCKET, Key=raw.storage_key)["Body"].read() == body  # type: ignore[attr-defined]
    finally:
        unregister_provider("synthetic_file")


# Exercise FastAPI in the backend's own environment; jobs intentionally has no FastAPI dependency.
# The pg_url fixture already prepares that environment to run migrations.
_API_REQUEST = """
import base64, json, os, sys
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from app.auth.deps import require_principal
from app.auth.principal import Principal
from app.db import get_session
from app.main import create_app
request = json.load(sys.stdin)
engine = create_engine(os.environ["DATABASE_URL"])
def sessions():
    with Session(engine) as session:
        yield session
app = create_app()
app.dependency_overrides[get_session] = sessions
app.dependency_overrides[require_principal] = lambda: Principal(
    "synthetic-owner", None, {request["workspace"]: "owner"})
with TestClient(app) as client:
    response = client.post(request["path"], params=request["params"],
        content=base64.b64decode(request["body"]),
        headers={"content-type": "application/octet-stream", "x-workspace-id": request["workspace"]})
    print(json.dumps({"status": response.status_code, "body": response.json()}))
engine.dispose()
"""


def _api_request(pg_url: str, workspace: str, path: str, body: bytes = b"", **params: str) -> dict[str, Any]:
    backend = Path(__file__).resolve().parents[3] / "backend"
    result = subprocess.run(  # noqa: S603 - fixed local test program; synthetic request on stdin
        [str(backend / ".venv" / "bin" / "python"), "-c", _API_REQUEST], cwd=backend,
        input=json.dumps({"workspace": workspace, "path": path, "params": params,
                          "body": base64.b64encode(body).decode()}),
        env={**os.environ, "DATABASE_URL": pg_url, "FRONTEND_URL": "http://app.test",
             "BILLING_MODE": "", "STRIPE_SECRET_KEY": ""},
        text=True, capture_output=True, check=False, timeout=30)
    assert result.returncode == 0, result.stderr
    return dict(json.loads(result.stdout))


def test_api_restart_recovers_the_staged_import_after_provider_registration(
        db: Engine, pg_url: str, two_workspaces: tuple[str, str], s3: object,
        monkeypatch: pytest.MonkeyPatch) -> None:
    from jobs.sync.testing import SyntheticFileImporter, csv_file

    for name, value in {"DATABASE_URL": pg_url, "RAW_BUCKET": BUCKET,
                        "AWS_DEFAULT_REGION": "us-east-1"}.items():
        monkeypatch.setenv(name, value)
    for name in ("S3_ENDPOINT_URL", "APP_ENV", "CONNECTOR_KMS_KEY_ID", "CONNECTOR_LOCAL_KEK", "SYNC_PROVIDERS"):
        monkeypatch.delenv(name, raising=False)
    workspace = two_workspaces[0]
    connection_id = uuid.uuid4()
    provider = "missing-file-provider"
    with db.begin() as conn:
        conn.execute(text("update workspaces set zitadel_org_id = cast(id as text)"))
        conn.execute(text(
            "insert into connections (id, workspace_id, provider, account_ref, display_name)"
            " values (:id, :ws, :provider, 'import-recovery', 'Synthetic recovery')"),
            {"id": connection_id, "ws": uuid.UUID(workspace), "provider": provider})
    path = f"/sync/connections/{connection_id}/datasets/orders/imports"
    body = csv_file([{"key": "ord-1", "version": "1", "amount": "20.00"}])
    days = {"start": "2026-11-01", "end": "2026-11-01"}
    uploaded = _api_request(pg_url, workspace, path, body, **days)
    assert uploaded["status"] == 202, uploaded
    run_id = uuid.UUID(uploaded["body"]["id"])
    engine = ProcrastinateEngine(pg_url, executor=build_executor(), db=db)
    dispatcher, ledger = Dispatcher(engine), PgLedger(db)
    assert dispatcher.drain() == 1
    engine.run_worker(queues=["sync"], until_idle=True)
    failed = ledger.get_run(run_id)
    assert failed is not None and failed.status is RunStatus.FAILED
    with db.connect() as conn:
        assert conn.execute(text("select error_code from sync_runs where id=:id"), {"id": run_id}).scalar_one() == "provider_unknown"
        assert conn.execute(text("select count(*) from import_files where run_id=:id"), {"id": run_id}).scalar_one() == 1
    assert not ledger.raw_objects(run_id)
    assert _api_request(pg_url, workspace, path, body, **days)["status"] == 409
    assert _api_request(pg_url, two_workspaces[1], f"/sync/runs/{run_id}/retry")["status"] == 404

    importer = SyntheticFileImporter()
    register_provider(provider, lambda _spec: importer)
    try:
        with db.begin() as conn:
            conn.execute(text("update connections set state='reconnect_needed' where id=:id"), {"id": connection_id})
        with ThreadPoolExecutor(max_workers=2) as pool:
            retries = [pool.submit(_api_request, pg_url, workspace, f"/sync/runs/{run_id}/retry")
                       for _ in range(2)]
            responses = [future.result() for future in retries]
        assert sorted(r["status"] for r in responses) == [202, 409], responses
        [restarted] = [r for r in responses if r["status"] == 202]
        assert restarted["body"]["id"] == str(run_id)
        assert _api_request(pg_url, workspace, f"/sync/runs/{run_id}/retry")["status"] == 409
        assert dispatcher.drain() == 1 and dispatcher.drain() == 0
        engine.run_worker(queues=["sync"], until_idle=True)
        completed = ledger.get_run(run_id)
        assert completed is not None and completed.status is RunStatus.SUCCEEDED
        assert importer.call_count == 1 and ledger.verify_run(run_id)["coverage_advanced"] is True
        [raw] = ledger.raw_objects(run_id)
        assert s3.get_object(Bucket=BUCKET, Key=raw.storage_key)["Body"].read() == body  # type: ignore[attr-defined]
        with db.connect() as conn:
            assert conn.execute(text("select count(*) from sync_runs")).scalar_one() == 1
            assert conn.execute(text("select count(*) from import_files")).scalar_one() == 0
            records = conn.execute(text("select record_key, workspace_id from synced_records")).all()
            assert [(r.record_key, r.workspace_id) for r in records] == [("ord-1", uuid.UUID(workspace))]
            assert conn.execute(text("select count(*) from audit_events where action='run.retry'")).scalar_one() == 1
    finally:
        unregister_provider(provider)
