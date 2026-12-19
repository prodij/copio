# Run-history pagination verification

The connection screen now loads older runs beyond its first 50 rows. The API keeps its array response and existing timestamp-only `before` behavior. New callers pass `before` and `before_id` from the last row together, preserving the timestamp string's precision.

```mermaid
sequenceDiagram
  participant UI as Connection run history
  participant API as GET /sync/runs
  participant DB as Workspace-scoped Postgres
  UI->>API: connection + filters + limit=50
  API->>DB: created_at DESC, id ASC
  DB-->>UI: First 50 rows
  UI->>API: Same filters + last created_at + last id
  API->>DB: Earlier timestamp OR same timestamp and greater id
  DB-->>UI: Next rows, including equal-timestamp remainder
  Note over UI: Keep loaded rows on failure; offer retry
```

## Regression and compatibility

- The old source returned `50 / 1 / 0` for a 57-row fixture that should return `50 / 7 / 0`. Seven of ten new backend cases failed before the fix; all pass after it.
- Tests retain all connection/dataset/status/kind/trigger filters and workspace boundaries, including a populated peer workspace and a foreign ordering cursor. A cursor grants no access to its source row.
- Tests cover microsecond timestamps, equivalent UTC offsets, a deleted boundary row, invalid/incomplete cursor pairs and limit bounds.
- `before_id` requires a timezone-aware `before`; legacy timestamp-only calls keep their strict-before behavior.
- The UI preserves the timestamp string, scopes caches by connection and filters, disables paging during a fetch, retains rows after errors, and rebuilds cursors during sequential refresh.

## Local checks

- Generated backend: **366 passed**. Targeted run-route suite: **38 passed**. Ruff and mypy passed.
- Generated frontend: **93 passed**, including seven new pagination cases; lint, typecheck and production build passed. The existing Vite bundle-size warning remains.
- Generated OpenAPI/TypeScript consistency check passed.
- Template suite: **164 passed, 10 slow tests deselected**, in 147.22 seconds. Exact-head CI is recorded separately in the PR checks.
- Independent local source review found no blockers. It is separate from runtime verification.

## Browser proof

Chromium exercised the actual generated Vite frontend and FastAPI routes backed by a dedicated, disposable PostgreSQL 15 database. Authentication was a local synthetic dependency override; this did not test Zitadel or any provider. The fixture contained 105 runs at the identical microsecond timestamp, with 52 failed rows, plus a separate populated peer workspace.

| Check | Result |
|---|---|
| All history | 50 + 50 + 5; all 105 displayed once in order |
| Failed filter | 50 + 2; all 52 matches displayed in order |
| Injected older-page HTTP 429 | Prior 50 rows remained visible; manual retry succeeded |
| Keyboard | Enter activated the focused older-runs control |
| 390px control | 44px height |
| Page overflow | None at 320, 390, 640 and 1440px |
| Console | Expected injected 429 only; no other errors or warnings |

The first browser script used an unsuitable exact text-label locator for the native Status select. It was corrected to the observed accessible combobox; the complete accepted run was repeated. Screenshots of the phone control and desktop rows were visually inspected.

## Limits

This is a live paginated list, not a frozen export snapshot. Concurrent changes appear on refresh. Exact multiples of 50 require one final empty request to establish exhaustion. Revisiting a cached filter may restore its prior pages. Polling cost grows with the number of pages the user explicitly loads. Full authentication/billing-stack e2e, real provider acceptance, deployment, actual usage and commercial validation are not established by this proof.
