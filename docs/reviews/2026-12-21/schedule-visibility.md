# Read-only schedule visibility

The connection screen now shows each dataset's configured cadence, exact cron expression, timezone and next due time. Health-only datasets are explicitly unscheduled. File-only connections explain manual imports. A paused schedule or unavailable connection never presents an active due time.

The section reads the existing typed connection endpoint independently of health and run history. A failed schedule read does not hide those sections. Cached data is labeled after a refresh failure, and retry only repeats the read.

```mermaid
flowchart LR
  C[Connection screen] --> H[Existing health read]
  C --> D[Existing connection detail read]
  C --> R[Existing run history]
  H --> U[Dataset names and conservative availability]
  D --> U
  U --> S[Read-only schedule rows]
  S --> T[Next due in schedule timezone and UTC offset]
  E[Detail read fails] --> K[Keep health and history usable]
  E --> L[Label cached schedules and offer retry]
```

## Behavior

- Uses the existing connection-ID cache scope, 30-second polling and sync invalidation. The request carries an abort signal; previous-connection data is not a placeholder.
- Retains exact cron text. Only a small set of unambiguous forms gets a human cadence description; advanced expressions remain custom cron schedules.
- Displays the supplied due instant in its configured timezone, with UTC offset to distinguish repeated daylight-saving hours. Missing or invalid dates/zones show unavailable. This does not calculate the scheduler's next execution.
- Either health or detail can block automatic scheduling, and either can mark a dataset paused. Independent polls can briefly retain the conservative state until both refresh.
- File imports are labeled unavailable only for disconnected connections, matching the import API. Paused connections may still import files.

## Verification

- **164 template tests passed**, 10 slow tests deselected, 180.12 seconds.
- **118 generated frontend tests passed**, 20 files, 4.18 seconds; lint, types, build and generated-contract consistency passed.
- **17 new page regressions failed on the base UI** and passed after implementation. The 58 combined connection-page tests passed. Existing mocks/selectors were scoped for the extra read and loading status.
- Independent local source review identified the initial overly broad file-import warning; it was corrected. Final source review found no blockers.
- The existing Vite bundle-size warning remains. Backend/schema code is unchanged; the backend suite was not rerun locally for this frontend slice. Exact-head CI is recorded in the PR checks.

Chromium used the actual generated Vite frontend and FastAPI routes, disposable PostgreSQL 15 and a synthetic principal/sign-in stub. The fixture included healthy schedules, a paused schedule, unavailable next due, an unscheduled dataset, paused/disconnected/file-only/empty connections and a populated peer workspace.

| Actual product check | Result |
|---|---|
| One supplied instant in two schedule zones | Buenos Aires 14:30 GMT-3; Los Angeles 09:30 GMT-8 |
| Initial schedule HTTP 429 | Health and all five run rows remained readable; keyboard retry recovered |
| Polling refresh HTTP 429 | All five cached schedule rows remained with a stale-data message; retry recovered |
| Phone retry target | 44px at 390px |
| Connection navigation | Paused, disconnected, file-only and empty states were distinct; no prior-connection schedule rows or due times leaked |
| Widths | No page or schedule-table overflow at 320, 390, 639, 640, 768, 1024 or 1440px |
| API methods | GET only during the new schedule workflow |
| Console | Two deliberately injected 429 errors only; zero other errors or warnings |

Long dataset/timezone names were visually checked at 390px and 640px. An initial harness locator expected a dataset-only cell, while the cell also contains schedule kind; the locator was corrected. The complete accepted proof was repeated in a fresh browser against the final fixture using supported schedule kinds.

## Limits

These are synthetic engineering checks. No actual provider, live scheduler execution, real authentication/billing-stack acceptance, customer usage, willingness to pay or measured delivery cost is established. No schedule-editing form, new scheduler, backend API or deployment is included. Full auth/billing e2e was not run locally.
