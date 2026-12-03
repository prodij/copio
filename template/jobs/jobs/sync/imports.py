"""Uploaded files waiting for their import run, in Postgres (`import_files`, migration 0005).

The backend stages a file in the same transaction as its `import` run. The runner reads it, stores it
in RawStore and records it with `save_raw`, then discards the row. Bytes never leave this table except
into RawStore; nothing here logs or returns them anywhere else.
"""

from __future__ import annotations

import uuid

from sqlalchemy import Engine, text

from jobs.sync.contract import StagedFile


class PgImportStaging:
    def __init__(self, engine: Engine) -> None:
        self.engine = engine

    def get(self, run_id: uuid.UUID) -> StagedFile | None:
        with self.engine.connect() as conn:
            row = conn.execute(text("select body, ext, sha256 from import_files where run_id = :id"),
                               {"id": run_id}).one_or_none()
        return None if row is None else StagedFile(bytes(row.body), str(row.ext), str(row.sha256))

    def discard(self, run_id: uuid.UUID) -> None:
        with self.engine.begin() as conn:
            conn.execute(text("delete from import_files where run_id = :id"), {"id": run_id})

    def stage(self, run_id: uuid.UUID, workspace_id: uuid.UUID, body: bytes, ext: str, sha256: str) -> None:
        """What the backend's upload route does (tests and local tools use this)."""
        with self.engine.begin() as conn:
            conn.execute(text(
                "insert into import_files (run_id, workspace_id, sha256, size, ext, body)"
                " values (:run, :ws, :sha, :size, :ext, :body)"),
                {"run": run_id, "ws": workspace_id, "sha": sha256, "size": len(body), "ext": ext,
                 "body": body})
