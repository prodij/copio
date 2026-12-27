# Existing schedule editor — December 27, 2026

Connection details now let an operator edit an existing dataset schedule's cron and timezone. Saving first reads the latest configuration, preserves its other settings, and uses the existing typed PUT route. This is frontend-only; no backend, schema, scheduler or permission change.

## Behavior

- Draft values survive polling, validation errors, permission denial and network failures. Cached health and run history stay readable after failed refreshes.
- Fresh kind, jitter, overlap, catch-up, lookback and paused values are preserved. A changed cron/timezone detected in the preflight read blocks the save and keeps the draft; cancelling/reopening immediately uses fresh values.
- Cancelling or navigating away during preflight prevents a write, including when a fetch implementation ignores abort. Each request/cache update is scoped to its captured connection and dataset.
- Once PUT starts, Cancel is disabled. A lost response may still have committed; the UI states that uncertainty, retains entries and refreshes cached data. Writes are never automatically retried.
- File-only and disconnected connections and datasets without an existing schedule have no editor. Paused schedules remain editable without unpausing them.
- Keyboard open/save/cancel restore useful focus. The editor stacks at phone widths.

```mermaid
sequenceDiagram
    participant Operator
    participant Form as Draft form
    participant API as Existing API
    Operator->>Form: Change cron / timezone
    Note over Form: Polls do not replace the draft
    Operator->>Form: Save
    Form->>API: Uncached GET current connection
    API-->>Form: Latest schedule and preserved settings
    alt Captured cron/timezone changed
        Form-->>Operator: Keep draft; show conflict; no PUT
    else Target available and draft baseline matches
        Form->>API: PUT complete settings with edited fields
        alt Confirmed success
            API-->>Form: Updated connection
            Form-->>Operator: Updated summary and focus
        else Validation, permission or uncertain response
            Form-->>Operator: Keep draft and readable summary
            Form->>API: Refresh reads after attempted write
        end
    end
```

The GET and PUT are separate requests. The API has no version/precondition check: another client can change settings after the fresh read and before PUT. This is **best-effort stale-edit detection, not atomic conflict protection**. A new server precondition is a follow-up, not a claim of this change.

## Verification

Base: `f478889300d75d0d9408f826ea8b47974c77446b`.

| Check | Result |
| --- | --- |
| New regression suite against base UI | 16 failed, 3 passed (19 original cases), 17.23s |
| Final targeted editor suite | 21 passed; two further cases added after baseline |
| Required template suite | 164 passed, 10 slow deselected, 197.18s |
| Generated backend | 388 passed, 16.62s |
| Generated worker | 344 passed, 33.27s |
| Generated scripts | 267 passed, 16.21s |
| Generated frontend | 139 passed across 21 files, 4.73s |
| Generated hooks | 145 passed, 3.92s |
| Static/build contracts | Ruff, mypy, ESLint, TypeScript, Vite build and generated contracts passed |

The pre-existing Vite bundle-over-500kB warning remains. Independent local source review found and resolved stale conflict reopen and draft loss on failed cached-health refresh; final review had no blockers. Test-only unsupported Testing Library options were corrected before final checks.

### Actual product entry point

The Copier-generated app ran through real loopback Vite, FastAPI and migrated disposable PostgreSQL 15. Browser sign-in and API principal were synthetic; only synthetic resources were used.

- Keyboard save persisted cron/timezone through actual PUT while preserving values another API client changed in the unedited fields.
- Invalid February 30 cron returned real HTTP 422, retained the draft, and left the stored schedule unchanged. A synthetic member received real HTTP 403 with retained draft and readable history.
- A PUT forwarded to the server committed with 200, then its response was deliberately dropped. The UI retained the draft, showed uncertainty, refreshed the committed value and sent no second PUT when the operator retried against the changed baseline.
- A separate client's cron edit was detected before PUT; cancel/reopen immediately showed the newer value.
- An actual 30-second detail poll retained entered values. An injected 429 on a real health-refresh request retained the draft, dataset summary and run-history region; read retry recovered.
- Holding the preflight GET while cancelling or navigating through Connections to a second connection produced no PUT. The second connection, with the same dataset name, opened its own values.
- No edit action appeared for file-only, disconnected or unscheduled targets. Editing the paused inventory schedule preserved its paused state.
- No page or schedule-table overflow at 320, 390, 639, 640, 768, 1024 or 1440px. Inputs and buttons measured 44px at 390px. Form screenshots were visually checked at phone and desktop sizes.
- Accepted runs had no page exceptions. Console failures corresponded to intentional 422/403/dropped-response/429 scenarios.

Two browser-harness mistakes were corrected: an unavailable `python` alias prevented the first member-role switch, and an initial health interception used the wrong URL. The synthetic schedule was reset before corrected runs; those failed harness attempts are not counted as product passes.

## Evidence limits

This verifies synthetic local UI/API behavior. It does not verify live provider execution, worker dispatch following these edits, all timezone transitions, production auth/billing, customer use, demand, cost or capacity. Full auth/billing E2E was not run locally. Prior recovery proofs keep their own revisions and fixture limits. No deployment or live account change was made.

## Source and accepted result hashes

- `template/frontend/src/components/sync/api.ts`: `225ba2a932f86be1c00e1e55f3e8117ae6cf8988b77bfdc1bb8d976aa4554800`
- `template/frontend/src/components/sync/ScheduleEditor.tsx`: `92ebcc3e46e97212790c05764571f93599285d63b11d97e8feb2f177b3d298e1`
- `template/frontend/src/components/sync/ConnectionSchedules.tsx`: `d77ce2b8c8f403d2f0ae52e2dbc0eb9ba027abcb3a3ff9d6fc5a80b0010b16b4`
- `template/frontend/src/pages/ConnectionDetail.tsx`: `90693c8d930351bf4b12c21c99253221eef376c3a3e578aba45333ed5158fbfd`
- `template/frontend/src/pages/ConnectionDetail.schedule-editor.test.tsx`: `8a23d9d1d23ce17ec9b2e6822696c292c5a743488c58a1751d2c74afee170848`

Local accepted result JSON hashes (synthetic browser artifacts retained outside Git):

- save: `a7f1b343713c4093d216ca7012367d65ab81fe78de0608ee1ca859233aab4988`
- permission: `b2c8d7eff958f2feb7735a1b48d13b45292ea93aeec2c9bf47367ff1b1840344`
- recovery: `dad6cf19355c2e7ccd3985b22123be0797aff9473f83ce5a3c96a15a75bcea01`
- navigation: `9280ba4fdcc58673e1d36a73f8e1db513798eb942189f4252a3239136ecce56b`
