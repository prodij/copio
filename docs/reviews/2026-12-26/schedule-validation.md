# Validate schedules before saving

A five-field string could previously return HTTP 200 from the schedule API and then be skipped as invalid by the worker on every tick. Schedule saves now use the same locked croniter 6.2.4 parser as the worker, preserving five-field normalization and existing timezone validation. Invalid expressions return a redacted HTTP 422 before a schedule or audit event changes.

```mermaid
flowchart LR
    A[PUT dataset schedule] --> B[Five fields and normalized whitespace]
    B --> C[Worker parser: previous and next calendar slots]
    C -->|Invalid| D[422: no schedule or audit change]
    C -->|Valid| E[Existing owner and workspace checks]
    E --> F[Save schedule and audit atomically]
    F --> G[Unchanged worker computes zoned due time]
```

The two independent searches use a fixed UTC anchor (2000-01-01) and croniter's existing default 50-year search bound. Parsing alone is insufficient: February 30 parses but has no occurrence. Using a fixed anchor avoids making calendar validation depend on the request date or a daylight-saving transition. The worker still computes execution slots in the selected timezone. This is calendar validation, not a guarantee of every future timezone transition or run outcome. Backend and worker dependency locks must remain aligned on future upgrades.

## Verification

Base revision: `a06fa348d6603b69a06bb77b38dba77803bc7890`.

- New API regressions against unchanged base: **12 failed, 9 passed**, 24 deselected, in 1.62 seconds. These failures detect invalid inserts and an invalid edit overwriting a saved schedule. A subsequently added sparse-valid case passes in the final suite; it is not included in that baseline count.
- Required template suite: **164 passed**, 10 slow tests deselected, in 216.76 seconds.
- Final generated-product `make check`: **388 backend**, **344 worker**, **267 script**, **118 frontend**, and **145 hook** tests passed. Ruff, mypy, frontend lint/typecheck/build and generated-contract checks passed. The existing Vite bundle warning remains.
- The new API coverage includes 22 cases; the worker contract corpus has 11 cases. Rejected edits preserve all saved settings, the existing due time and audit history. Valid cases retain whitespace normalization, named fields, lists/ranges/steps, last-day/nth-weekday forms, timezone selection, and the worker's supported day/weekday behavior.
- Independent local source review found no blockers. Production changes are limited to validation plus the parser dependency; the worker, permissions, API schema and database schema are unchanged.

The actual generated FastAPI application ran on loopback against disposable PostgreSQL 15 with real migrations and a synthetic principal. Real HTTP requests fed the existing scheduler implementation against that database:

| Observation | Base | Fixed |
| --- | --- | --- |
| Seven invalid expressions saved | All returned 200 | All returned 422; no input echoed |
| Worker treatment of those invalid schedules | Seven invalid-schedule skips | None persisted |
| Valid schedule corpus | One control processed | Seven saved and given next-due times |
| Invalid edit | Covered by failing API regression | Schedule and audit unchanged |
| Cross-workspace edit | Existing isolation retained | 404; peer schedule unchanged |

At the fixed synthetic tick (2026-12-26 12:00 UTC), the worker created two queued runs. Five other valid schedules were outside their catch-up windows and received future due times, with no invalid-schedule skips. The sparse `0 0 29 2 MON#5` case retained a next due of 2044-02-29; reducing the validation horizon to a few years would incorrectly reject it. The populated peer workspace's paused schedule remained unchanged.

This proof stops at scheduler-created queued runs; it does not exercise provider fetching or the queue dispatcher. Full authentication/billing E2E and a new browser layout check were not run for this backend-only change. Earlier browser and recovery evidence retains its separate revision and scope. No deployment, live account, private record or external AI transfer was involved.

## Reproduce the automated checks

Generate the product with Copier's `--trust` flag. Point only at a disposable Postgres database because the backend and worker fixtures recreate their test schemas:

```sh
uv run pytest -q
# In the generated product, with its dedicated disposable database:
TEST_DATABASE_URL=postgresql+psycopg://app:app@127.0.0.1:55446/app_test make check
```

Local synthetic HTTP proof result hashes:

- Base: `a644d186a401745ac6ced9b902ee19c480220b50c6ebfc137de116e38e09a20d`.
- Fixed: `c2aba24d93e0bf54092c497daeaee7d45973d8dd58439eca2acf7ff10f5a095e`.

The local API and disposable database were stopped and removed after verification. No customer-use or commercial-validation claim follows from these synthetic checks.
