# Report-file import: design

Date: 2026-11-29. The concierge route from the connector build plan (Phase 4): a seller downloads a
report from the provider's own site and uploads it, and Copio imports it through the same run, publish
and coverage machinery the API connectors use. Synthetic files only in the template.

Builds on: `2026-11-25-connector-layer-design.md`.

## Flow

```
upload (backend)                                    runner (jobs)
  POST /connections/{id}/datasets/{ds}/imports        claim import run
    size cap, sha256                                    staged bytes ──► RawStore ──► save_raw
    import_files row (bytes)  ┐ one transaction         delete staged bytes
    sync_runs row kind=import │                         parse_file ──► publish (newer version wins)
    audit run.import          ┘                         complete(window) ──► coverage
```

## Decisions

1. **New run kind `import`.** The run never calls the provider. Its window is the date range the
   uploader states (the report's range). Trigger is `manual`.
2. **The backend never touches S3.** It stores the uploaded bytes in a staging table, `import_files`
   (bytea, one row per run). The runner moves them to `RawStore` and records them with `save_raw`
   (raw first, as for every other run), then deletes the staged bytes. A crash between the two is
   recovered on the next claim: if the raw object exists, the staging row is just deleted.
3. **Idempotent by content.** The dedupe key is `{connection}:{dataset}:import:{start}:{end}:{sha256}`.
   `RunSpec.content_ref` carries the hash, so the ledger and the route build the same key. Uploading
   the same file for the same days again is refused (409). A corrected file is different bytes, so it
   is a new run, and newer versions win as usual.
4. **Parsing is a separate, optional provider capability**, `FileImporter`:
   `parse_file(dataset, raw, ext) -> Page`. API responses and report files differ in shape, so
   `parse_page` is not reused. Replay of an import run re-parses with `parse_file`. A connector that
   doesn't implement it can't read uploads: the run fails with `provider_mismatch`.
5. **File-only connections.** A connection for a provider registered as file-only is created without
   credentials, so a seller with no API access can still import. The runner never asks for a
   credential on an import run. The template ships `synthetic_file`, a CSV format
   (`key,version,deleted,<data columns…>`) for tests and the demo. Neither side needs the connector
   vault for this: with no `CONNECTOR_LOCAL_KEK` (a fresh local stack) a file-only connection is still
   created, and the worker still runs import and replay runs. It refuses any other run before claiming
   it, naming the missing setting.
6. **Limits.** `IMPORT_MAX_BYTES` (default 20 MB); extensions `csv`, `tsv`, `txt`, `json`. The
   inclusive end day must be representable as the next UTC midnight (`9999-12-31` is refused).
   Synthetic CSV requires unique headers, exact row width and well-formed quoting. Missing cells
   differ from explicit empty cells; invalid quoting and the CSV reader's field-size limit become
   permanent `file_unreadable` failures. The existing 200,000-row cap remains.
   The filename is never stored or logged: only sha256, size and extension. Parse errors become a fixed
   code (`file_unreadable`) on the run, never file contents.
7. **Coverage.** An import completes its stated window like any other succeeded run, so it can fill a
   hole and join later windows (PR 14). `complete_snapshot` comes from the parser.
8. **Screens.** Connection detail gets "Import a report file": dataset, first and last day, file. The
   body is the file itself (`application/octet-stream`, dates and type in the query), so the backend
   needs no multipart parser. The new run shows in the runs table with kind `import`. File-only
   connections show "From files" instead of Refresh now; the API also refuses refresh, reconnect and
   schedules for them. Any workspace member may upload, like Refresh now.
9. **Retry and replay.** A failed import that still has staged bytes and no saved raw object can
   restart the same run with Retry after the problem is fixed. The connection, run and staged row are
   locked; workspace ownership, failed status and absence of raw are checked before the outbox reset.
   Content deduplication and the run ID stay unchanged. Retry clears the old checkpoint/errors and
   starts a fresh attempt budget; the audit event retains the previous attempt count and error code.
   A second click sees the queued run and is refused. Once raw is saved, use Replay after a connector
   fix or upload a corrected file; Retry cannot copy or discard authoritative raw data.
   Import and replay read local files/raw, so paused and reconnect-needed connections allow them
   (including Retry/Resume controls). Disconnected connections refuse all work. Online runs still
   wait while paused and fail while reconnect is needed.
10. **Local stack.** `docker-compose.yml` sets `SYNC_PROVIDERS=jobs.sync.testing.files:register`, so a
    `synthetic_file` connection imports end to end locally. The AWS compose file never loads it.

## Not in this change

- Real report formats (Amazon settlement, Shopify orders). They belong in the generated product with
  the NG pilot, after J picks the accounts.
- Uploads straight to S3 with presigned URLs. Worth it only if files outgrow the size cap.
- Retention of uploaded raw files beyond what `RawStore` already keeps.

## Tests

- Jobs: contract scenarios on memory and Postgres. Import publishes and completes; a duplicate upload
  is one run; a crash after the raw save and before publish recovers without a second raw object; an
  unreadable file fails with `file_unreadable` and no coverage; an import extends coverage next to
  fetched windows; replay of an
  import re-parses the stored file.
- Backend: upload route (size cap, extension, workspace scoping, audit row, no filename in the
  response or audit), file-only connection create without credentials.
- End to end: an upload staged as the route does it, through the dispatcher, a Procrastinate worker
  and the runner loaded from the environment, on Postgres and moto S3.
- Frontend: the import form sends the file as the body with its days and type, never its name, and
  checks dates and type first; file-only connections hide Refresh now; disconnected ones hide the form.


## Remaining resource limit

The synthetic format has no agreed column or total-cell budget yet. The upload byte cap and row cap
alone are not a bound on expanded records: a synthetic 1,059,800-byte file with 100 rows and 10,003
columns used 27,117,120 peak Python bytes in a local `tracemalloc` probe (2026-12-11). No large/OOM
probe was run. Define a column/cell budget for each real report adapter before accepting merchant
files; no merchant schema limit is inferred from this synthetic format.
