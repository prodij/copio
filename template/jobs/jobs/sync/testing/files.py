"""A synthetic report-file format, for the import path's tests and the local demo.

CSV with a header row: `key,version,deleted` and then any data columns. `deleted` is `true` or empty.
Every row becomes a Record; the data columns become its data. A file for a snapshot dataset is the
complete current set.
"""

from __future__ import annotations

import csv
import io

from jobs.sync.contract import Page, PermanentError, Record
from jobs.sync.testing.world import SNAPSHOT_DATASETS

REQUIRED = ("key", "version", "deleted")
MAX_ROWS = 200_000


class SyntheticFileImporter:
    name = "synthetic_file"

    def __init__(self, version: str = "synthetic_file@1") -> None:
        self.version = version
        self.call_count = 0

    def parse_file(self, dataset: str, raw: bytes, ext: str) -> Page:
        self.call_count += 1
        if ext not in ("csv", "txt"):
            raise PermanentError("unsupported file type")
        try:
            text = raw.decode("utf-8-sig")
        except UnicodeDecodeError as exc:
            raise PermanentError("not utf-8 text") from exc
        try:
            reader = csv.DictReader(io.StringIO(text), strict=True)
            header = tuple(reader.fieldnames or ())
            if header[:3] != REQUIRED or len(header) != len(set(header)):
                raise PermanentError("missing or duplicate columns")
            records: list[Record] = []
            for line, row in enumerate(reader, start=2):
                if line > MAX_ROWS + 1:
                    raise PermanentError("too many rows")
                # DictReader uses a None key for excess cells and None values for missing cells.
                # An explicit empty cell is valid; an absent cell is a malformed/truncated row.
                if None in row or any(value is None for value in row.values()):
                    raise PermanentError(f"row {line} has the wrong number of cells")
                key, version = (row.get("key") or "").strip(), (row.get("version") or "").strip()
                deleted = (row.get("deleted") or "").strip().lower()
                if not key or not version or deleted not in ("", "true", "false"):
                    raise PermanentError(f"row {line} is malformed")
                data = {k: v for k, v in row.items() if k not in REQUIRED}
                records.append(Record(key=key, version=version, data=data, deleted=deleted == "true"))
        except csv.Error as exc:
            # Bad quotes and fields over the CSV reader's size limit are input errors, not crashes.
            raise PermanentError("invalid CSV") from exc
        return Page(records=records, next_cursor=None, raw=raw, raw_ext=ext,
                    complete_snapshot=dataset in SNAPSHOT_DATASETS)


def csv_file(rows: list[dict[str, str]], columns: tuple[str, ...] = ("amount",)) -> bytes:
    """Build a synthetic file: rows of key, version, optional deleted, and the data columns."""
    out = io.StringIO()
    writer = csv.writer(out, lineterminator="\n")
    writer.writerow((*REQUIRED, *columns))
    for row in rows:
        writer.writerow((row["key"], row["version"], row.get("deleted", ""), *(row.get(c, "") for c in columns)))
    return out.getvalue().encode()


def register() -> None:
    """For a local stack only: SYNC_PROVIDERS=jobs.sync.testing.files:register makes file-only
    `synthetic_file` connections importable, so the upload screen can be tried end to end."""
    from jobs.sync.runner import register_provider

    importer = SyntheticFileImporter()
    register_provider(SyntheticFileImporter.name, lambda spec: importer)
