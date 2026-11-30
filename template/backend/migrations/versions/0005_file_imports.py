"""file imports: the `import` run kind and the staging table for uploaded files

An uploaded report file is staged here by the backend (which has no object storage access) in the same
transaction as its import run. The runner stores it as the run's raw object, then deletes the row.
Spec: docs/superpowers/specs/2026-11-29-report-file-import-design.md (in the template repo).
"""
import sqlalchemy as sa
from alembic import op

revision = "0005"
down_revision = "s2_procrastinate"

_KINDS_OLD = "kind in ('incremental','backfill','report','replay')"
_KINDS_NEW = "kind in ('incremental','backfill','report','replay','import')"


def upgrade() -> None:
    op.drop_constraint("ck_sync_runs_kind", "sync_runs", type_="check")
    op.create_check_constraint("ck_sync_runs_kind", "sync_runs", _KINDS_NEW)
    op.create_table(
        "import_files",
        sa.Column("run_id", sa.Uuid(), sa.ForeignKey("sync_runs.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("workspace_id", sa.Uuid(), sa.ForeignKey("workspaces.id"),
                  nullable=False),
        sa.Column("sha256", sa.String(64), nullable=False),
        sa.Column("size", sa.BigInteger(), nullable=False),
        sa.Column("ext", sa.String(8), nullable=False),
        sa.Column("body", sa.LargeBinary(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
    )
    op.create_index("ix_import_files_workspace", "import_files", ["workspace_id"])


def downgrade() -> None:
    op.drop_index("ix_import_files_workspace", table_name="import_files")
    op.drop_table("import_files")
    op.execute("delete from sync_runs where kind = 'import'")
    op.drop_constraint("ck_sync_runs_kind", "sync_runs", type_="check")
    op.create_check_constraint("ck_sync_runs_kind", "sync_runs", _KINDS_OLD)
