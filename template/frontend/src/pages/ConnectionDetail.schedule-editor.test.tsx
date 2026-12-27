import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Link, MemoryRouter, Route, Routes } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import type { components } from "@/api/schema";
import type { DatasetHealth } from "@/components/sync/api";
import { ConnectionDetail } from "./ConnectionDetail";

type Connection = components["schemas"]["ConnectionOut"];
type Schedule = components["schemas"]["ScheduleOut"];
type ScheduleInput = components["schemas"]["ScheduleIn"];
const clients: QueryClient[] = [];
afterEach(() => {
  clients.splice(0).forEach((client) => client.clear());
  vi.unstubAllGlobals();
});
const stamp = "2026-12-27T18:00:00Z";
const schedule = (): Schedule => ({
  dataset: "orders", kind: "incremental", cron: "30 13 * * *", timezone: "America/New_York",
  jitter_s: 15, overlap: "skip", catchup_window_s: 3600, lookback_s: 300,
  paused: false, next_due_at: stamp,
});
const connection = (id: string): Connection => ({
  id, provider: "synthetic", account_ref: `sample-${id}`, display_name: `Sample ${id}`, state: "healthy",
  state_reason: null, file_only: false, scopes: [], created_at: stamp, updated_at: stamp,
  has_credential: false, credential_expires_at: null, schedules: [schedule()],
});
const healthDataset = (name: string): DatasetHealth => ({
  dataset: name, freshness: "never_synced", freshness_target_s: null, lag_s: null,
  covered_from: null, covered_to: null, last_publish_at: null, last_publish_run_id: null,
  last_attempt_at: null, last_attempt: null, active_run_id: null, missing_periods: [],
  replay_backlog: 0, lease_expired: false, schedule_paused: null,
});
const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
function fixture() {
  return {
    connections: { c1: connection("c1"), c2: connection("c2") } as Record<string, Connection>,
    requests: [] as Request[], writes: [] as { path: string; body: ScheduleInput }[],
    detailFailure: undefined as number | "network" | undefined,
    putFailure: undefined as number | "network" | undefined,
    holdDetail: undefined as Promise<void> | undefined,
    commitBeforeFailure: false, healthFailure: false,
  };
}
function setup(configure?: (state: ReturnType<typeof fixture>) => void) {
  const state = fixture();
  configure?.(state);
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const path = new URL(request.url).pathname;
    state.requests.push(request);
    const healthId = path.match(/^\/sync\/connections\/(c[12])\/health$/)?.[1];
    if (healthId) {
      if (state.healthFailure) return response({ detail: "Health read unavailable" }, 429);
      const c = state.connections[healthId];
      return response({ connection: {
        id: c.id, provider: c.provider, account_ref: c.account_ref, display_name: c.display_name,
        state: c.state, state_reason: null, file_only: c.file_only, datasets: 1,
        stale_datasets: 0, failed_runs_awaiting_action: 0, last_publish_at: null,
      }, datasets: [healthDataset("orders")], checked_at: stamp });
    }
    const detailId = path.match(/^\/connections\/(c[12])$/)?.[1];
    if (detailId) {
      // Deliberately ignore cancellation here: the save path must also check its signal after GET.
      if (state.holdDetail && detailId === "c1") await state.holdDetail;
      if (state.detailFailure === "network") throw new TypeError("Synthetic read failure");
      if (state.detailFailure) return response({ detail: "Schedule read unavailable" }, state.detailFailure);
      return response(state.connections[detailId]);
    }
    const target = path.match(/^\/connections\/(c[12])\/schedules\/([^/]+)$/);
    if (target && request.method === "PUT") {
      const body = await request.json() as ScheduleInput;
      state.writes.push({ path, body });
      const c = state.connections[target[1]];
      const apply = () => {
        c.schedules = c.schedules.map((s) => s.dataset === target[2]
          ? { ...s, ...body, next_due_at: null } : s);
      };
      if (state.putFailure === "network") {
        if (state.commitBeforeFailure) apply();
        throw new TypeError("Synthetic write failure");
      }
      if (state.putFailure === 422) return response({ detail: [{ loc: ["body", "cron"], msg: "Invalid cron schedule" }] }, 422);
      if (state.putFailure) return response({ detail: "Only the workspace owner can change connections" }, state.putFailure);
      apply();
      return response(c);
    }
    if (path === "/sync/runs") return response([]);
    return response({ detail: "Unexpected fixture request" }, 400);
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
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
const area = () => within(screen.getByRole("region", { name: "Schedules" }));
const cron = () => area().getByRole("textbox", { name: "Cron" });
const timezone = () => area().getByRole("textbox", { name: "Timezone" });
const reads = (state: ReturnType<typeof fixture>) => state.requests.filter((r) =>
  r.method === "GET" && new URL(r.url).pathname === "/connections/c1");
async function edit() {
  fireEvent.click(await screen.findByRole("button", { name: /Edit schedule.*orders/i }));
  await area().findByRole("textbox", { name: "Cron" });
}
function draft() {
  fireEvent.change(cron(), { target: { value: "*/20 * * * *" } });
  fireEvent.change(timezone(), { target: { value: "Asia/Kathmandu" } });
}
function save() { fireEvent.click(area().getByRole("button", { name: "Save schedule" })); }
function expectDraft() {
  expect(cron()).toHaveValue("*/20 * * * *");
  expect(timezone()).toHaveValue("Asia/Kathmandu");
}
async function expectError() {
  await waitFor(() => expect(area().getAllByRole("alert").length).toBeGreaterThan(0));
  expectDraft();
  expect(screen.getByRole("region", { name: "Runs" })).toBeInTheDocument();
  expect(area().getByText("30 13 * * *", { exact: true })).toBeInTheDocument();
}

it("reloads before saving, preserves current non-edited settings and updates the displayed schedule", async () => {
  const { state } = setup();
  await edit();
  expect(cron()).toHaveFocus();
  draft();
  // Another operator changes these settings while this editor is open. Preserve the new values.
  Object.assign(state.connections.c1.schedules[0], {
    kind: "report", jitter_s: 321, overlap: "queue_one", catchup_window_s: 12345,
    lookback_s: 456, paused: true,
  });
  const before = reads(state).length;
  save();
  await waitFor(() => expect(state.writes).toHaveLength(1));
  expect(reads(state).length).toBeGreaterThan(before);
  expect(state.writes[0]).toEqual({ path: "/connections/c1/schedules/orders", body: {
    cron: "*/20 * * * *", timezone: "Asia/Kathmandu", kind: "report", jitter_s: 321,
    overlap: "queue_one", catchup_window_s: 12345, lookback_s: 456, paused: true,
  } });
  const requestIndex = state.requests.findIndex((r) => r.method === "PUT");
  expect(new URL(state.requests[requestIndex - 1].url).pathname).toBe("/connections/c1");
  await waitFor(() => expect(area().queryByRole("textbox", { name: "Cron" })).not.toBeInTheDocument());
  expect(area().getByText("*/20 * * * *", { exact: true })).toBeInTheDocument();
  expect(area().getByText("Asia/Kathmandu", { exact: true })).toBeInTheDocument();
  expect(area().getByText("Schedule paused")).toBeInTheDocument();
});

it.each([422, 403, "network"] as const)("retains input and readable data after a %s save failure, retrying only on explicit save", async (failure) => {
  const { state } = setup();
  await edit(); draft(); state.putFailure = failure; save();
  await expectError();
  expect(state.writes).toHaveLength(1);
  expect(state.connections.c1.schedules[0].cron).toBe("30 13 * * *");
  state.putFailure = undefined;
  save();
  await waitFor(() => expect(state.writes).toHaveLength(2));
  await waitFor(() => expect(area().queryByRole("textbox", { name: "Cron" })).not.toBeInTheDocument());
});

it("recovers a committed save with a lost response without silently writing it again", async () => {
  const { state } = setup();
  await edit(); draft();
  state.putFailure = "network";
  state.commitBeforeFailure = true;
  save();
  await area().findByText(/Couldn't confirm the save/);
  expectDraft();
  await waitFor(() => expect(area().getByText("*/20 * * * *", { exact: true })).toBeInTheDocument());
  expect(state.writes).toHaveLength(1);
  state.putFailure = undefined;
  save();
  await area().findByText(/changed while you were editing/);
  expectDraft();
  expect(state.writes).toHaveLength(1);
  fireEvent.click(area().getByRole("button", { name: "Cancel" }));
  await edit();
  expectDraft(); // Reopened values are the ones that actually committed.
  expect(state.writes).toHaveLength(1);
});

it("preserves the editor and cached schedule when a health refresh fails", async () => {
  const { state, client } = setup();
  await edit(); draft();
  state.healthFailure = true;
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["sync", "connections", "c1", "health"], exact: true });
  });
  expectDraft();
  expect(area().getByText("30 13 * * *", { exact: true })).toBeInTheDocument();
  expect(screen.getByRole("region", { name: "Datasets" })).toHaveTextContent("orders");
  expect(state.writes).toHaveLength(0);
});

it("keeps draft values when the polling query refreshes schedule data", async () => {
  const { state, client } = setup();
  await edit(); draft();
  state.connections.c1.schedules[0].next_due_at = "2026-12-28T18:00:00Z";
  await act(async () => { await client.invalidateQueries({ queryKey: ["sync", "connections", "c1", "detail"] }); });
  expectDraft();
  expect(state.writes).toHaveLength(0);
});

it.each([429, "network"] as const)("does not write when the fresh configuration read fails with %s", async (failure) => {
  const { state } = setup();
  await edit(); draft(); state.detailFailure = failure; save();
  await expectError();
  expect(state.writes).toHaveLength(0);
});

it.each(["cron", "timezone"] as const)("refuses a stale %s edit while preserving its draft", async (field) => {
  const { state } = setup();
  await edit(); draft();
  state.connections.c1.schedules[0][field] = field === "cron" ? "0 7 * * *" : "Europe/Berlin";
  save();
  await waitFor(() => expect(area().getAllByRole("alert").length).toBeGreaterThan(0));
  expectDraft();
  expect(state.writes).toHaveLength(0);
  // The conflict recovery message must work immediately, without waiting for the polling interval.
  fireEvent.click(area().getByRole("button", { name: "Cancel" }));
  await edit();
  expect(cron()).toHaveValue(state.connections.c1.schedules[0].cron);
  expect(timezone()).toHaveValue(state.connections.c1.schedules[0].timezone);
  expect(state.writes).toHaveLength(0);
});

it.each(["cancel", "navigate", "unmount"] as const)("does not write after %s during a held preflight read, even if fetch ignores abort", async (leave) => {
  const { state, unmount } = setup();
  await edit(); draft();
  let release!: () => void;
  state.holdDetail = new Promise<void>((resolve) => { release = resolve; });
  const before = reads(state).length;
  save();
  await waitFor(() => expect(reads(state).length).toBeGreaterThan(before));
  const pending = reads(state).at(-1)!;
  if (leave === "cancel") fireEvent.click(area().getByRole("button", { name: "Cancel" }));
  else if (leave === "navigate") {
    fireEvent.click(screen.getByRole("link", { name: "Switch sample connection" }));
    await screen.findByRole("heading", { name: "Sample c2" });
  } else unmount();
  await waitFor(() => expect(pending.signal.aborted).toBe(true));
  await act(async () => release());
  expect(state.writes).toHaveLength(0);
  if (leave === "navigate") {
    await edit();
    expect(cron()).toHaveValue("30 13 * * *");
    expect(timezone()).toHaveValue("America/New_York");
  }
});

it.each(["file-only", "disconnected", "unscheduled"] as const)("offers no schedule editor for %s data", async (mode) => {
  setup((state) => {
    if (mode === "file-only") state.connections.c1.file_only = true;
    else if (mode === "disconnected") state.connections.c1.state = "disconnected";
    else state.connections.c1.schedules = [];
  });
  await screen.findByRole("region", { name: "Schedules" });
  await waitFor(() => expect(area().queryByText("Loading schedules…")).not.toBeInTheDocument());
  expect(area().queryByRole("button", { name: /Edit schedule/i })).not.toBeInTheDocument();
  expect(screen.getByRole("region", { name: "Datasets" })).toBeInTheDocument();
});

it("edits a paused schedule without resuming it", async () => {
  const { state } = setup((s) => { s.connections.c1.schedules[0].paused = true; });
  await edit(); draft(); save();
  await waitFor(() => expect(state.writes).toHaveLength(1));
  expect(state.writes[0].body.paused).toBe(true);
});

it.each(["missing", "disconnected", "file-only"] as const)("does not recreate or update a target that becomes %s before save", async (mode) => {
  const { state } = setup();
  await edit(); draft();
  if (mode === "missing") state.connections.c1.schedules = [];
  else if (mode === "disconnected") state.connections.c1.state = "disconnected";
  else state.connections.c1.file_only = true;
  save();
  await waitFor(() => expect(area().getAllByRole("alert").length).toBeGreaterThan(0));
  expectDraft();
  expect(state.writes).toHaveLength(0);
});
