import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Link, MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DatasetHealth, Run } from "@/components/sync/api";
import { ConnectionDetail } from "./ConnectionDetail";

const previousScroll = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
beforeEach(() => Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: vi.fn() }));
afterEach(() => {
  vi.unstubAllGlobals();
  if (previousScroll) Object.defineProperty(Element.prototype, "scrollIntoView", previousScroll);
  else Reflect.deleteProperty(Element.prototype, "scrollIntoView");
});

const timestamp = "2026-12-20T10:00:00.123456Z";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const fixtureRun = (n: number, dataset = "orders", connectionId = "c1"): Run => ({
  id: id(n), connection_id: connectionId, dataset, kind: "incremental", trigger: "schedule",
  status: n % 2 ? "failed" : "succeeded", stage: "published", attempt: 1, max_attempts: 5,
  window_start: timestamp, window_end: timestamp, connector_version: "synthetic-1.0", error_code: null,
  records_accepted: n, records_rejected: 0, records_stale: 0, replay_of: null, next_attempt_at: null,
  created_at: timestamp, started_at: timestamp, finished_at: timestamp,
});
const fixtureDataset = (dataset: string): DatasetHealth => ({
  dataset, freshness: "stale", freshness_target_s: 3600, lag_s: 7200, covered_from: timestamp,
  covered_to: timestamp, last_publish_at: timestamp, last_publish_run_id: null, last_attempt_at: null,
  last_attempt: null, active_run_id: null, missing_periods: [], replay_backlog: 0, lease_expired: false,
  schedule_paused: false,
});
const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function setup(connectionState = "disconnected", fileOnly = true) {
  const state = {
    rows: [
      ...Array.from({ length: 110 }, (_, n) => fixtureRun(n + 1)),
      ...Array.from({ length: 6 }, (_, n) => fixtureRun(n + 201, "returns")),
      fixtureRun(301, "orders", "c2"), fixtureRun(303, "returns", "c2"),
    ],
    requests: [] as URL[],
    methods: [] as string[],
    datasets: ["orders", "returns"],
    failOlder: false,
  };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    state.methods.push(request.method);
    const match = url.pathname.match(/^\/sync\/connections\/(c[12])\/health$/);
    if (match) return response({ connection: {
      id: match[1], provider: "synthetic", account_ref: "sample", display_name: `Sample ${match[1]}`,
      state: connectionState, state_reason: null, file_only: fileOnly, datasets: state.datasets.length,
      stale_datasets: state.datasets.length, failed_runs_awaiting_action: 0, last_publish_at: timestamp,
    }, datasets: state.datasets.map(fixtureDataset), checked_at: timestamp });
    const detail = url.pathname.match(/^\/connections\/(c[12])$/);
    if (detail) return response({ id: detail[1], state: connectionState, file_only: fileOnly, schedules: [] });
    if (url.pathname !== "/sync/runs") return response({ detail: "Unexpected synthetic route" }, 400);
    state.requests.push(url);
    if (state.failOlder && url.searchParams.has("before_id")) return response({ detail: "History temporarily unavailable" }, 429);
    const before = url.searchParams.get("before");
    const beforeId = url.searchParams.get("before_id");
    const rows = state.rows.filter((r) => r.connection_id === url.searchParams.get("connection_id")
      && (!url.searchParams.has("dataset") || r.dataset === url.searchParams.get("dataset"))
      && (!url.searchParams.has("status") || r.status === url.searchParams.get("status"))
      && (!before || r.created_at < before || (r.created_at === before && beforeId !== null && r.id > beforeId)))
      .sort((a, b) => b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id));
    return response(rows.slice(0, Number(url.searchParams.get("limit"))));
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
const queryValues = (url: URL) => {
  const values: Record<string, string> = {};
  url.searchParams.forEach((value, key) => { values[key] = value; });
  return values;
};
const runsArea = () => within(screen.getByRole("region", { name: "Runs" }));
const datasetSelect = () => runsArea().getByRole("combobox", { name: "Dataset" });
const visibleRecords = () => runsArea().getAllByRole("row").slice(1).map((row) =>
  row.querySelector('[data-label="Records"]')?.textContent);
const selectDataset = (value: string) => fireEvent.change(datasetSelect(), { target: { value } });
const selectFailed = () => fireEvent.change(runsArea().getByRole("combobox", { name: "Status" }), { target: { value: "failed" } });

it.each([
  ["healthy", false], ["healthy", true], ["disconnected", true],
])("opens a dataset's history from health for a %s connection, file-only=%s", async (connectionState, fileOnly) => {
  const { state } = setup(connectionState, fileOnly);
  fireEvent.click(await screen.findByRole("button", { name: "View runs for returns" }));
  expect(datasetSelect()).toHaveValue("returns");
  expect(screen.getByRole("heading", { name: "Runs" })).toHaveFocus();
  expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
  expect(state.methods.every((method) => method === "GET")).toBe(true);
  await screen.findByText("6 runs loaded · No older runs.");
  expect(visibleRecords()).toEqual(["201", "202", "203", "204", "205", "206"]);
  expect(state.requests.at(-1)!.searchParams.get("dataset")).toBe("returns");
  expect(state.requests.at(-1)!.searchParams.has("before_id")).toBe(false);
});

it("combines View runs with the existing status and keeps both filters through older-page retry", async () => {
  const { state } = setup();
  await screen.findByText("50 runs loaded");
  selectFailed();
  await waitFor(() => expect(state.requests.at(-1)!.searchParams.get("status")).toBe("failed"));
  fireEvent.click(screen.getByRole("button", { name: "View runs for orders" }));
  await waitFor(() => expect(state.requests.at(-1)!.searchParams.get("dataset")).toBe("orders"));
  await screen.findByText("50 runs loaded");
  state.failOlder = true;
  fireEvent.click(screen.getByRole("button", { name: "Load older runs" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("History temporarily unavailable");
  expect(visibleRecords()).toEqual(Array.from({ length: 50 }, (_, n) => String(2 * n + 1)));
  const failedRequest = state.requests.at(-1)!;
  expect(queryValues(failedRequest)).toMatchObject({
    connection_id: "c1", dataset: "orders", status: "failed", before: timestamp, before_id: id(99),
  });
  state.failOlder = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry older runs" }));
  await screen.findByText("55 runs loaded · No older runs.");
  expect(state.requests.at(-1)!.search).toBe(failedRequest.search);
  expect(visibleRecords()).toEqual(Array.from({ length: 55 }, (_, n) => String(2 * n + 1)));
});

it("starts a new dataset at the head after paging and clears back to all datasets", async () => {
  const { state } = setup();
  fireEvent.click(await screen.findByRole("button", { name: "Load older runs" }));
  await screen.findByText("100 runs loaded");
  selectDataset("returns");
  await screen.findByText("6 runs loaded · No older runs.");
  expect(state.requests.at(-1)!.searchParams.has("before_id")).toBe(false);
  expect(state.requests.at(-1)!.searchParams.get("dataset")).toBe("returns");
  selectDataset("");
  await screen.findByText("100 runs loaded");
  expect(datasetSelect()).toHaveValue("");
  expect((within(datasetSelect()).getByRole("option", { name: "All datasets" }) as HTMLOptionElement).selected).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Load older runs" }));
  await screen.findByText("116 runs loaded · No older runs.");
  expect(state.requests.at(-1)!.searchParams.has("dataset")).toBe(false);
  expect(visibleRecords()).toEqual([
    ...Array.from({ length: 110 }, (_, n) => String(n + 1)), "201", "202", "203", "204", "205", "206",
  ]);
});

it("clears the dataset before requesting another connection even when that dataset exists there", async () => {
  const { state } = setup();
  await screen.findByText("50 runs loaded");
  selectFailed();
  selectDataset("orders");
  await waitFor(() => expect(state.requests.at(-1)!.searchParams.get("dataset")).toBe("orders"));
  fireEvent.click(await screen.findByRole("button", { name: "Load older runs" }));
  await screen.findByText("55 runs loaded · No older runs.");
  fireEvent.click(screen.getByRole("link", { name: "Switch sample connection" }));
  await screen.findByText("2 runs loaded · No older runs.");
  expect(datasetSelect()).toHaveValue("");
  expect(runsArea().getByRole("combobox", { name: "Status" })).toHaveValue("failed");
  expect(visibleRecords()).toEqual(["301", "303"]);
  const connectionRequests = state.requests.filter((r) => r.searchParams.get("connection_id") === "c2");
  expect(connectionRequests.length).toBeGreaterThan(0);
  for (const request of connectionRequests) {
    expect(request.searchParams.has("dataset")).toBe(false);
    expect(request.searchParams.has("before_id")).toBe(false);
    expect(request.searchParams.get("status")).toBe("failed");
  }
});

it("rebuilds both filtered pages after a new matching run arrives", async () => {
  const { state, client } = setup();
  await screen.findByText("50 runs loaded");
  selectFailed();
  selectDataset("orders");
  await waitFor(() => expect(state.requests.at(-1)!.searchParams.get("dataset")).toBe("orders"));
  fireEvent.click(await screen.findByRole("button", { name: "Load older runs" }));
  await screen.findByText("55 runs loaded · No older runs.");
  state.rows.push({ ...fixtureRun(999), created_at: "2026-12-20T10:01:00.654321Z" });
  const beforeRefresh = state.requests.length;
  await act(async () => { await client.invalidateQueries({ queryKey: ["sync", "runs"] }); });
  await screen.findByText("56 runs loaded · No older runs.");
  const refreshed = state.requests.slice(beforeRefresh);
  expect(refreshed).toHaveLength(2);
  expect(refreshed[0].searchParams.has("before_id")).toBe(false);
  expect(refreshed[1].searchParams.get("before_id")).toBe(id(97));
  for (const request of refreshed) expect(queryValues(request)).toMatchObject({ dataset: "orders", status: "failed" });
  expect(visibleRecords()).toEqual(["999", ...Array.from({ length: 55 }, (_, n) => String(2 * n + 1))]);
});

it("keeps the current dataset visible if health inventory changes while its history is selected", async () => {
  const { state, client } = setup();
  fireEvent.click(await screen.findByRole("button", { name: "View runs for orders" }));
  await screen.findByText("50 runs loaded");
  state.datasets = ["returns"];
  await act(async () => { await client.invalidateQueries({ queryKey: ["sync", "connections"] }); });
  await waitFor(() => expect(screen.queryByRole("button", { name: "View runs for orders" })).not.toBeInTheDocument());
  expect(datasetSelect()).toHaveValue("orders");
  expect((within(datasetSelect()).getByRole("option", { name: "orders" }) as HTMLOptionElement).selected).toBe(true);
  expect(state.requests.at(-1)!.searchParams.get("dataset")).toBe("orders");
});
