"""Report-file import: the concierge route for sellers without API access.

Someone downloads a report from the provider's own site and uploads it here. The route stages the bytes
(`import_files`) and writes an `import` run to the outbox, with an audit event, in one transaction. The
jobs runner stores the file as the run's raw object, parses it with the connection's connector, publishes
and completes the stated window, exactly like a fetched run.

The body is the file itself (`application/octet-stream`), so nothing needs a multipart parser. The
filename is never sent, stored or logged: a run knows the file only by its sha256, size and extension.

Spec: docs/superpowers/specs/2026-11-29-report-file-import-design.md (in the template repo).
"""
import hashlib
import os
import uuid
from datetime import UTC, date, datetime, time, timedelta
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Request, status
from sqlalchemy import select

from app.connectors.models import ImportFile, SyncRun
from app.connectors.runs_routes import (
    UNKNOWN_VERSION,
    Actor,
    Current,
    Db,
    RunOut,
    _audit,
    _insert,
    _lock_connection,
    _out,
)

router = APIRouter(prefix="/sync", tags=["sync"])

DEFAULT_MAX_BYTES = 20 * 1024 * 1024
MAX_WINDOW_DAYS = 366
Ext = Literal["csv", "tsv", "txt", "json"]
DATASET = Annotated[str, Path(pattern=r"^[a-z0-9_]{1,64}$")]


def import_max_bytes() -> int:
    """IMPORT_MAX_BYTES, or 20 MB. Larger files would need uploads straight to object storage."""
    raw = os.environ.get("IMPORT_MAX_BYTES", "").strip()
    return int(raw) if raw.isdigit() and int(raw) > 0 else DEFAULT_MAX_BYTES


MaxBytes = Annotated[int, Depends(import_max_bytes)]


async def _read_capped(request: Request, limit: int) -> bytes:
    declared = request.headers.get("content-length")
    if declared is not None and declared.isdigit() and int(declared) > limit:
        raise HTTPException(status.HTTP_413_CONTENT_TOO_LARGE, f"The file is larger than {limit} bytes")
    chunks: list[bytes] = []
    size = 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > limit:
            raise HTTPException(status.HTTP_413_CONTENT_TOO_LARGE, f"The file is larger than {limit} bytes")
        chunks.append(chunk)
    return b"".join(chunks)


@router.post("/connections/{connection_id}/datasets/{dataset}/imports", status_code=202, response_model=RunOut,
             openapi_extra={"requestBody": {"required": True, "content": {
                 "application/octet-stream": {"schema": {"type": "string", "format": "binary"}}}}})
async def import_file(
    connection_id: uuid.UUID, dataset: DATASET, request: Request, current: Current, session: Db, actor: Actor,
    max_bytes: MaxBytes,
    start: Annotated[date, Query(description="First day the report covers (UTC)")],
    end: Annotated[date, Query(description="Last day the report covers (UTC), inclusive")],
    ext: Annotated[Ext, Query(description="The file's type")] = "csv",
) -> RunOut:
    """Queue an import of one report file covering [start, end] (whole UTC days). The same file for the
    same days is the same run (409); a corrected file is a new run, and newer record versions win."""
    if end == date.max:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "The last day must be before 9999-12-31")
    if end < start:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "The end date is before the start date")
    if (end - start).days >= MAX_WINDOW_DAYS:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT,
                            f"One file can cover at most {MAX_WINDOW_DAYS} days")
    body = await _read_capped(request, max_bytes)
    if not body:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "The file is empty")
    conn = _lock_connection(session, current, connection_id)
    if conn.state == "disconnected":
        raise HTTPException(status.HTTP_409_CONFLICT, "Cannot import: the connection is disconnected")
    window_start = datetime.combine(start, time.min, UTC)
    window_end = datetime.combine(end + timedelta(days=1), time.min, UTC)  # half-open, like every window
    sha = hashlib.sha256(body).hexdigest()
    previous = session.scalar(select(SyncRun.connector_version).where(
        SyncRun.connection_id == conn.id, SyncRun.dataset == dataset)
        .order_by(SyncRun.created_at.desc()).limit(1))
    run = SyncRun(
        workspace_id=current.workspace.id, connection_id=conn.id, dataset=dataset, kind="import",
        trigger="manual", window_start=window_start, window_end=window_end,
        connector_version=previous or UNKNOWN_VERSION,
        # The same format as RunSpec.dedupe_key with content_ref set (jobs/jobs/sync/contract.py).
        dedupe_key=f"{conn.id}:{dataset}:import:{window_start.isoformat()}:{window_end.isoformat()}:{sha}",
        status="queued", requested_by=actor.user_id, enqueued_at=None,
    )
    _insert(session, run, "A run already exists for this file and date range. Check Runs for its status.")
    session.add(ImportFile(run_id=run.id, workspace_id=current.workspace.id, sha256=sha, size=len(body),
                           ext=ext, body=body))
    _audit(session, current, actor, "run.import", run, sha256=sha, size=str(len(body)), ext=ext,
           window_start=window_start.isoformat(), window_end=window_end.isoformat())
    session.commit()
    return _out(run)
