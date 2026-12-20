# Dataset health to run history

Dataset health now provides a read-only **View runs** action. It selects that dataset, preserves the status filter, and moves focus and scroll to the Runs heading. The history section also has a dataset selector with **All datasets**. Both filters remain attached to paging, retry and refresh through the existing API and query keys; no backend or schema change is required.

```mermaid
flowchart LR
  H[Dataset health row] -->|View runs| F[Dataset + existing status]
  S[History selectors] --> F
  F --> Q[Existing scoped run query]
  Q --> P[Stable older-page cursor]
  P --> R[Filtered run history]
  E[Older-page error] --> K[Keep rows and retry same filters]
  C[Change connection] --> D[Clear dataset before new query]
```

## Behavior and tests

- View runs works for normal, file-only and disconnected connections; it does not submit a mutation.
- Selecting or clearing a dataset preserves status. A new connection clears dataset selection before issuing its history request, including when both connections have a dataset with the same name.
- A selected dataset remains visible in the selector if a later health refresh removes it from the health inventory.
- The existing timestamp/ID pagination contract is unchanged. Filter combinations have separate caches; revisiting one may restore previously loaded pages.
- Eight new tests failed on the base UI and passed after implementation. They cover navigation/focus, combined filtering and older-page retry, clearing and changing dataset, connection transitions, refreshed boundaries and changing health inventory.

## Verification

- Template: **164 passed, 10 slow tests deselected**, 146.73 seconds.
- Generated frontend: **101 passed**; lint, typecheck and build passed. The existing Vite bundle-size warning remains.
- Generated contract consistency passed; backend/API schemas are unchanged.
- Independent local source review found no blockers. Exact-head CI is recorded separately in the PR checks.

Chromium exercised the actual generated Vite frontend, FastAPI routes and a disposable PostgreSQL 15 database. Authentication was a synthetic local principal plus browser sign-in stub. Two datasets had interleaved IDs and equal microsecond timestamps: 110 order runs and 60 return runs, plus a second disconnected file connection and a populated peer workspace.

| Browser case | Result |
|---|---|
| Order history | First 100 displayed in two pages without return rows |
| Failed orders | All 55 matching rows, with paging |
| Injected older-page HTTP 429 | Prior rows retained; retry preserved dataset/status/cursor |
| Failed returns via View runs | 30 matches; failed status preserved |
| Clear dataset while failed | All 85 failed rows from both datasets |
| Return history with all statuses | All 60 rows across two pages |
| Disconnected file connection | Started unfiltered with two rows; View runs returned the selected one |
| Keyboard navigation | Enter selected the dataset; focus moved to Runs at 16px from viewport top |
| Widths | No page overflow at 320, 390, 639, 640, 768 or 1440px |
| Phone controls | Both selectors and both View runs buttons were 44px tall below 640px |
| Console | Expected injected 429 only; zero other errors/warnings |

Phone and 640px screenshots were visually inspected with a 64-character dataset name. The first browser harness failed while collecting a response body after all UI assertions; it was changed to record response metadata, then the complete proof was repeated in a fresh browser session. The accepted results are from that repeated run.

## Limits

Dataset options use the existing health inventory, which is not an exhaustive catalog of every historical dataset. Filter selection is local UI state, not a bookmarkable URL. This is a live paginated list; refresh may change results, and polling cost grows with loaded pages. No real provider, full authentication/billing-stack e2e, deployment, customer usage or commercial validation is established by this synthetic proof.
