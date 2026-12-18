# Connection screens: mobile validation

Date: 2026-12-18. Base: `aba4245`. Synthetic engineering evidence only.

PR #15 was already merged as `2441ddf`. This follow-up fixes long identifiers that still escaped the stacked layout, improves phone touch targets, and keeps an open confirmation disabled when its operation becomes unavailable.

## Reproduced problems

- At a 390px viewport, an unbroken connection name/account reference made the Connections table scroll to 780px inside its 342px container.
- On the detail screen, the page expanded to 850px; dataset/run tables scrolled to 419px and 584px.
- A long dataset in the Needs attention summary expanded the page to 398px.
- Two rerender tests failed on the old ConfirmAction: changing disabled or pending after opening the confirmation did not disable Confirm.

Inputs were invented: an 80-character connection name, 120-character account reference, 56-character dataset identifier and a synthetic error code. No merchant data, provider credential or real account was used.

## Result

Connections and the detail screen passed page-width and table-width checks at 320, 390, 639, 640, 768, 1024 and 1440px. Detail checks included a failed run, a waiting run, a successful run, expanded run details and an open Retry confirmation.

| Viewport | Page scroll width | Connection/dataset/run container width | Layout |
| --- | --- | --- | --- |
| 320 | 320 | 272 | Cards |
| 390 | 390 | 342 | Cards |
| 639 | 639 | 591 | Cards |
| 640 | 640 | 592 | Tables |
| 768 | 768 | 720 | Tables |
| 1024 | 1024 | 720 | Tables |
| 1440 | 1440 | 720 | Tables |

Each table's scroll width equals its container width. Seventeen detail-screen buttons, inputs and selects were checked: at phone widths they remain horizontally in view and measure at least 44px high. Compact 24px desktop actions remain. Long text wraps; table headings remain intact. Screenshots at 390px and 1440px were visually inspected. Tab from Confirm reaches Cancel; Enter cancels the confirmation and restores Retry. The final application session had no console errors or warnings.

The generated product's actual Vite entry point, routes and components were exercised in Chromium. Playwright intercepted only the local API prefix and the authentication module with synthetic fixtures. This proves browser layout and the tested interaction, not real authentication, backend execution, provider behavior or deployment. An initial overly broad test route intercepted a source-module URL; that fixture error was corrected before measurements.

## Automated checks and review

- Generated frontend: 86 tests passed, including both new confirmation regressions.
- Frontend lint, TypeScript and production build passed. Vite still reports its existing greater-than-500kB bundle warning; this change does not address bundle splitting.
- Required template suite: 164 passed, 10 slow tests deselected in 189.44 seconds on the final local gate (initial check: 197.95 seconds). Exact remote CI is recorded on the pull request.
- Independent source review found the health-summary case above; it was reproduced and fixed. No remaining blocking source finding.
- Only frontend code, the regression test and this sanitized note are included. No deployment or live account changes.

## Next usable increment

Run history currently retrieves only 50 runs. Before exposing older runs, add a stable cursor using timestamp plus run ID: the existing timestamp-only `before` predicate can skip entries sharing a timestamp at a page boundary. Verify equal timestamps, filters and workspace isolation, then add an older-runs control that works on phones.
