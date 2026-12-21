import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Link, MemoryRouter, Route, Routes } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import type { Run } from "@/components/sync/api";
import { ConnectionDetail } from "./ConnectionDetail";

afterEach(() => vi.unstubAllGlobals());

const timestamp = "2026-12-19T10:00:00.123456Z";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const fixtureRun = (n: number, connectionId = "c1"): Run => ({
  id: id(n), connection_id: connectionId, dataset: `sample-${n}`, kind: "incremental", trigger: "schedule",
  status: n % 2 ? "failed" : "succeeded", stage: "published", attempt: 1, max_attempts: 5,
  window_start: timestamp, window_end: timestamp, connector_version: "synthetic-1.0", error_code: null,
  records_accepted: n, records_rejected: 0, records_stale: 0, replay_of: null, next_attempt_at: null,
  created_at: timestamp, started_at: timestamp, finished_at: timestamp,
});
const fixtureRuns = (count: number, connectionId = "c1") =>
  Array.from({ length: count }, (_, n) => fixtureRun(n + 1, connectionId));
const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function setup(initial: Run[]) {
  const state = {
    rows: initial,
    requests: [] as URL[],
    failOlder: false,
    failRefresh: false,
    waitForOlder: undefined as Promise<void> | undefined,
  };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    const connectionMatch = url.pathname.match(/^\/sync\/connections\/(c[12])\/health$/);
    if (connectionMatch) {
      return response({ connection: {
        id: connectionMatch[1], provider: "synthetic", account_ref: "sample", display_name: `Sample ${connectionMatch[1]}`,
        state: "disconnected", state_reason: null, file_only: true, datasets: 0, stale_datasets: 0,
        failed_runs_awaiting_action: 0, last_publish_at: null,
      }, datasets: [], checked_at: timestamp });
    }
    const detail = url.pathname.match(/^\/connections\/(c[12])$/);
    if (detail) return response({ id: detail[1], state: "disconnected", file_only: true, schedules: [] });
    if (url.pathname !== "/sync/runs") return response({ detail: "Unexpected fixture request" }, 400);
    state.requests.push(url);
    if (url.searchParams.has("before_id")) {
      await state.waitForOlder;
      if (state.failOlder) return response({ detail: "History temporarily unavailable" }, 429);
    } else if (state.failRefresh) return response({ detail: "Refresh temporarily unavailable" }, 429);
    const rows = state.rows.filter((r) => r.connection_id === url.searchParams.get("connection_id")
      && (!url.searchParams.has("status") || r.status === url.searchParams.get("status")));
    const lastIndex = url.searchParams.has("before_id") ? rows.findIndex((r) =>
      r.id === url.searchParams.get("before_id") && r.created_at === url.searchParams.get("before")) : -1;
    return response(rows.slice(lastIndex + 1, lastIndex + 1 + Number(url.searchParams.get("limit"))));
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/connections/c1"]}>
        <Link to="/connections/c2">Switch sample connection</Link>
        <Routes><Route path="/connections/:connectionId" element={<ConnectionDetail />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { state, client, ...view };
}
const runsArea = () => within(screen.getByRole("region", { name: "Runs" }));
const visibleDatasets = () => runsArea().getAllByRole("row").slice(1).map((row) =>
  row.querySelector('[data-label="Dataset"]')?.textContent);

it("loads more than 50 same-timestamp runs once each and preserves microseconds in the cursor", async () => {
  const { state } = setup(fixtureRuns(55));
  fireEvent.click(await screen.findByRole("button", { name: "Load older runs" }));
  expect(await screen.findByText("55 runs loaded · No older runs.")).toBeInTheDocument();
  expect(visibleDatasets()).toEqual(Array.from({ length: 55 }, (_, n) => `sample-${n + 1}`));
  expect(state.requests).toHaveLength(2);
  expect(state.requests[1].searchParams.get("before")).toBe(timestamp);
  expect(state.requests[1].searchParams.get("before_id")).toBe(id(50));
  expect(screen.queryByRole("button", { name: "Load older runs" })).not.toBeInTheDocument();
});

it("checks a full final page for exhaustion without dropping the loaded rows", async () => {
  setup(fixtureRuns(50));
  fireEvent.click(await screen.findByRole("button", { name: "Load older runs" }));
  expect(await screen.findByText("50 runs loaded · No older runs.")).toBeInTheDocument();
  expect(visibleDatasets()).toHaveLength(50);
});

it("keeps loaded rows after an older-page failure and retries the same cursor", async () => {
  const { state } = setup(fixtureRuns(55));
  state.failOlder = true;
  fireEvent.click(await screen.findByRole("button", { name: "Load older runs" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("History temporarily unavailable");
  expect(visibleDatasets()).toHaveLength(50);
  state.failOlder = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry older runs" }));
  expect(await screen.findByText("55 runs loaded · No older runs.")).toBeInTheDocument();
  expect(state.requests[2].search).toBe(state.requests[1].search);
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("does not issue duplicate older requests while a page is pending", async () => {
  const { state } = setup(fixtureRuns(55));
  let finish!: () => void;
  state.waitForOlder = new Promise<void>((resolve) => { finish = resolve; });
  const load = await screen.findByRole("button", { name: "Load older runs" });
  fireEvent.click(load);
  fireEvent.click(load);
  expect(await screen.findByRole("button", { name: "Loading older runs…" })).toBeDisabled();
  await waitFor(() => expect(state.requests).toHaveLength(2));
  await act(async () => finish());
  expect(await screen.findByText("55 runs loaded · No older runs.")).toBeInTheDocument();
  expect(state.requests).toHaveLength(2);
});

it("starts from the newest page for a new status or connection instead of reusing an older cursor", async () => {
  const { state } = setup([...fixtureRuns(110), ...fixtureRuns(2, "c2")]);
  fireEvent.click(await screen.findByRole("button", { name: "Load older runs" }));
  await screen.findByText("100 runs loaded");
  fireEvent.change(screen.getByLabelText("Status"), { target: { value: "failed" } });
  await screen.findByText("50 runs loaded");
  const filterRequest = state.requests.at(-1)!;
  expect(filterRequest.searchParams.get("status")).toBe("failed");
  expect(filterRequest.searchParams.has("before_id")).toBe(false);
  expect(visibleDatasets()).toEqual(Array.from({ length: 50 }, (_, n) => `sample-${2 * n + 1}`));
  fireEvent.click(screen.getByRole("button", { name: "Load older runs" }));
  await screen.findByText("55 runs loaded · No older runs.");
  expect(state.requests.at(-1)!.searchParams.get("status")).toBe("failed");
  expect(state.requests.at(-1)!.searchParams.get("before_id")).toBe(id(99));
  fireEvent.click(screen.getByRole("link", { name: "Switch sample connection" }));
  await screen.findByText("1 run loaded · No older runs.");
  expect(state.requests.at(-1)!.searchParams.get("connection_id")).toBe("c2");
  expect(state.requests.at(-1)!.searchParams.has("before_id")).toBe(false);
  expect(visibleDatasets()).toEqual(["sample-1"]);
});

it("rebuilds loaded page boundaries on invalidation when a new run arrives", async () => {
  const { state, client } = setup(fixtureRuns(105));
  fireEvent.click(await screen.findByRole("button", { name: "Load older runs" }));
  await screen.findByText("100 runs loaded");
  const newest = { ...fixtureRun(999), created_at: "2026-12-19T10:01:00.654321Z" };
  state.rows.unshift(newest);
  await act(async () => { await client.invalidateQueries({ queryKey: ["sync"] }); });
  await waitFor(() => expect(visibleDatasets()[0]).toBe("sample-999"));
  expect(state.requests[2].searchParams.has("before_id")).toBe(false);
  expect(state.requests[3].searchParams.get("before_id")).toBe(id(49));
  expect(visibleDatasets()).toEqual(["sample-999", ...Array.from({ length: 99 }, (_, n) => `sample-${n + 1}`)]);
  fireEvent.click(screen.getByRole("button", { name: "Load older runs" }));
  await screen.findByText("106 runs loaded · No older runs.");
  expect(visibleDatasets()).toEqual(["sample-999", ...Array.from({ length: 105 }, (_, n) => `sample-${n + 1}`)]);
});

it("retains loaded history and offers a refresh retry after a background refresh fails", async () => {
  const { state, client } = setup(fixtureRuns(55));
  fireEvent.click(await screen.findByRole("button", { name: "Load older runs" }));
  await screen.findByText("55 runs loaded · No older runs.");
  state.failRefresh = true;
  await act(async () => { await client.invalidateQueries({ queryKey: ["sync", "runs"] }); });
  expect(await screen.findByRole("alert")).toHaveTextContent("Refresh temporarily unavailable");
  expect(visibleDatasets()).toHaveLength(55);
  state.failRefresh = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry loading runs" }));
  await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  expect(visibleDatasets()).toHaveLength(55);
});
