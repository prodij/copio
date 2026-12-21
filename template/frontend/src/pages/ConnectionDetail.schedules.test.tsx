import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Link, MemoryRouter, Route, Routes } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import type { components } from "@/api/schema";
import type { DatasetHealth } from "@/components/sync/api";
import { ConnectionDetail } from "./ConnectionDetail";

type Connection = components["schemas"]["ConnectionOut"];
type Schedule = components["schemas"]["ScheduleOut"];
const clients: QueryClient[] = [];
afterEach(() => {
  clients.splice(0).forEach((client) => client.clear());
  vi.unstubAllGlobals();
});

const stamp = "2026-12-21T18:30:00Z";
const schedule = (dataset: string, overrides: Partial<Schedule> = {}): Schedule => ({
  dataset, kind: "incremental", cron: "30 13 * * *", timezone: "America/New_York", jitter_s: 0,
  overlap: "skip", catchup_window_s: 3600, lookback_s: 3600, paused: false, next_due_at: stamp,
  ...overrides,
});
const connection = (id: string): Connection => ({
  id, provider: "synthetic", account_ref: "sample", display_name: `Sample ${id}`, state: "healthy",
  state_reason: null, file_only: false, scopes: [], created_at: stamp, updated_at: stamp,
  has_credential: false, credential_expires_at: null, schedules: [schedule(`${id}-orders`)],
});
const dataset = (name: string): DatasetHealth => ({
  dataset: name, freshness: "never_synced", freshness_target_s: null, lag_s: null, covered_from: null,
  covered_to: null, last_publish_at: null, last_publish_run_id: null, last_attempt_at: null,
  last_attempt: null, active_run_id: null, missing_periods: [], replay_backlog: 0, lease_expired: false,
  schedule_paused: null,
});
const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function setup(configure?: (state: ReturnType<typeof fixture>) => void) {
  const state = fixture();
  configure?.(state);
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    state.requests.push(request);
    const healthId = url.pathname.match(/^\/sync\/connections\/(c[12])\/health$/)?.[1];
    if (healthId) {
      const c = state.connections[healthId];
      return response({ connection: {
        id: c.id, provider: c.provider, account_ref: c.account_ref, display_name: c.display_name,
        state: state.healthState ?? c.state, state_reason: null, file_only: c.file_only,
        datasets: state.datasets[healthId].length, stale_datasets: 0, failed_runs_awaiting_action: 0,
        last_publish_at: null,
      }, datasets: state.datasets[healthId].map((name) => ({ ...dataset(name),
        schedule_paused: state.pausedHealth.includes(name) ? true : null })), checked_at: stamp });
    }
    const detailId = url.pathname.match(/^\/connections\/(c[12])$/)?.[1];
    if (detailId) {
      if (state.hold[detailId]) {
        await Promise.race([
          state.hold[detailId],
          new Promise<never>((_, reject) => {
            const abort = () => reject(new DOMException("Aborted", "AbortError"));
            if (request.signal.aborted) abort();
            else request.signal.addEventListener("abort", abort, { once: true });
          }),
        ]);
      }
      if (state.failure) return response({ detail: "Schedule service temporarily unavailable" }, 429);
      return response(state.connections[detailId]);
    }
    if (url.pathname === "/sync/runs") return response([]);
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
function fixture() {
  return {
    connections: { c1: connection("c1"), c2: connection("c2") } as Record<string, Connection>,
    datasets: { c1: ["c1-orders"], c2: ["c2-orders"] } as Record<string, string[]>,
    requests: [] as Request[], hold: {} as Record<string, Promise<void> | undefined>,
    failure: false, healthState: undefined as string | undefined, pausedHealth: [] as string[],
  };
}
const area = () => within(screen.getByRole("region", { name: "Schedules" }));
async function rowFor(name: string) {
  await screen.findByRole("region", { name: "Schedules" });
  return (await area().findByText(name, { exact: true })).closest("tr")!;
}
const detailRequests = (state: ReturnType<typeof fixture>, id = "c1") =>
  state.requests.filter((request) => new URL(request.url).pathname === `/connections/${id}`);

it("shows exact cron and schedule-zone dates including daylight saving, using GET only", async () => {
  const { state } = setup((s) => {
    s.connections.c1.schedules = [schedule("winter"), schedule("summer", {
      cron: "5,35 8-18 * * 1-5", next_due_at: "2026-07-01T18:30:00Z",
    }), schedule("before-fall-back", { next_due_at: "2026-11-01T05:30:00Z" }),
      schedule("after-fall-back", { next_due_at: "2026-11-01T06:30:00Z" })];
  });
  const winter = await rowFor("winter");
  expect(winter).toHaveTextContent("30 13 * * *");
  expect(winter).toHaveTextContent("America/New_York");
  expect(winter).toHaveTextContent(/13:30|1:30\s*PM/i);
  expect(winter.querySelector("time")).toHaveAttribute("datetime", stamp);
  expect(winter.querySelector("time")).toHaveTextContent(/GMT-0?5/);
  const summer = await rowFor("summer");
  expect(summer).toHaveTextContent("5,35 8-18 * * 1-5");
  expect(summer).toHaveTextContent(/14:30|2:30\s*PM/i);
  expect(summer.querySelector("time")).toHaveAttribute("datetime", "2026-07-01T18:30:00Z");
  expect(summer.querySelector("time")).toHaveTextContent(/GMT-0?4/);
  const before = (await rowFor("before-fall-back")).querySelector("time");
  const after = (await rowFor("after-fall-back")).querySelector("time");
  expect(before).toHaveTextContent(/1:30\s*AM|01:30/);
  expect(after).toHaveTextContent(/1:30\s*AM|01:30/);
  expect(before).toHaveTextContent(/GMT-0?4/);
  expect(after).toHaveTextContent(/GMT-0?5/);
  expect(detailRequests(state)).toHaveLength(1);
  expect(state.requests.every((request) => request.method === "GET")).toBe(true);
});

it("distinguishes paused, unavailable next due and health-only unscheduled datasets", async () => {
  setup((s) => {
    s.connections.c1.schedules = [schedule("paused", { paused: true }), schedule("unknown", { next_due_at: null })];
    s.datasets.c1 = ["paused", "unknown", "manual"];
  });
  const paused = await rowFor("paused");
  expect(paused).toHaveTextContent("Schedule paused");
  expect(paused.querySelector("time")).not.toBeInTheDocument();
  expect(await rowFor("unknown")).toHaveTextContent("Next due unavailable");
  expect(await rowFor("manual")).toHaveTextContent("No schedule configured");
});

it.each(["paused", "reconnect_needed", "disconnected", "error"])("never promises a next run for a %s connection", async (state) => {
  setup((s) => { s.connections.c1.state = state; });
  const row = await rowFor("c1-orders");
  expect(area().getByText(`Automatic sync is unavailable while the connection is ${state.replaceAll("_", " ")}.`)).toBeInTheDocument();
  expect(row).toHaveTextContent("Connection unavailable");
  expect(row.querySelector("time")).not.toBeInTheDocument();
});

it("keeps a newly blocked health state conservative when cached connection detail still says healthy", async () => {
  const { state, client } = setup();
  expect((await rowFor("c1-orders")).querySelector("time")).toBeInTheDocument();
  state.healthState = "paused";
  await act(async () => { await client.invalidateQueries({ queryKey: ["sync", "connections", "c1", "health"] }); });
  await waitFor(() => expect(area().getByText(/Automatic sync is unavailable while the connection is paused/)).toBeInTheDocument());
  expect((await rowFor("c1-orders")).querySelector("time")).not.toBeInTheDocument();
});

it("does not show an active due time when health knows the dataset is paused", async () => {
  setup((s) => { s.pausedHealth = ["c1-orders"]; });
  const row = await rowFor("c1-orders");
  expect(row).toHaveTextContent("Schedule paused");
  expect(row.querySelector("time")).not.toBeInTheDocument();
});

it("explains file-only imports even when stale schedule data exists", async () => {
  setup((s) => { s.connections.c1.file_only = true; s.connections.c1.state = "disconnected"; });
  await screen.findByRole("region", { name: "Schedules" });
  expect(await area().findByText("From files. Data updates through manual file imports; no automatic sync schedule.")).toBeInTheDocument();
  expect(area().queryByText("Cron:", { exact: false })).not.toBeInTheDocument();
  expect(area().queryByText("Next due")).not.toBeInTheDocument();
});

it.each(["paused", "reconnect_needed"])("keeps manual imports available for a %s file-only connection", async (state) => {
  setup((s) => { s.connections.c1.file_only = true; s.connections.c1.state = state; });
  await screen.findByRole("region", { name: "Schedules" });
  expect(await area().findByText("From files. Data updates through manual file imports; no automatic sync schedule.")).toBeInTheDocument();
  expect(area().queryByText(/File imports are unavailable/)).not.toBeInTheDocument();
});

it("shows an explicit empty schedule state", async () => {
  setup((s) => { s.connections.c1.schedules = []; s.datasets.c1 = []; });
  await screen.findByRole("region", { name: "Schedules" });
  expect(await area().findByText("No schedules configured.")).toBeInTheDocument();
});

it("keeps health and runs readable while schedules load or fail, then retries only the schedule read", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const { state } = setup((s) => { s.hold.c1 = held; s.failure = true; });
  await screen.findByRole("region", { name: "Schedules" });
  expect(area().getByText("Loading schedules…")).toBeInTheDocument();
  expect(screen.getByRole("region", { name: "Datasets" })).toHaveTextContent("c1-orders");
  await screen.findByText("No runs match.");
  await act(async () => release());
  expect(await area().findByText("Couldn't load schedules.")).toBeInTheDocument();
  expect(screen.getByRole("region", { name: "Runs" })).toHaveTextContent("No runs match.");
  const otherReads = state.requests.filter((r) => !detailRequests(state).includes(r)).length;
  state.failure = false;
  fireEvent.click(area().getByRole("button", { name: "Retry loading schedules" }));
  expect(await rowFor("c1-orders")).toHaveTextContent("America/New_York");
  expect(detailRequests(state)).toHaveLength(2);
  expect(state.requests.filter((r) => !detailRequests(state).includes(r))).toHaveLength(otherReads);
  expect(state.requests.every((r) => r.method === "GET")).toBe(true);
});

it("labels cached schedules after a refresh error and updates them on retry", async () => {
  const { state, client } = setup();
  await rowFor("c1-orders");
  state.failure = true;
  await act(async () => { await client.invalidateQueries({ queryKey: ["sync", "connections", "c1", "detail"] }); });
  expect(await area().findByText("Couldn't refresh schedules. Showing the last loaded schedules.")).toBeInTheDocument();
  expect(await rowFor("c1-orders")).toHaveTextContent("30 13 * * *");
  state.failure = false;
  state.connections.c1.schedules = [schedule("c1-orders", { cron: "*/15 * * * *", paused: true })];
  fireEvent.click(area().getByRole("button", { name: "Retry loading schedules" }));
  await waitFor(() => expect(area().queryByText(/Couldn't refresh schedules/)).not.toBeInTheDocument());
  expect(await rowFor("c1-orders")).toHaveTextContent("*/15 * * * *");
  expect(await rowFor("c1-orders")).toHaveTextContent("Schedule paused");
});

it("does not display another connection's cached schedules while its new read is pending", async () => {
  const { state } = setup();
  await rowFor("c1-orders");
  let release!: () => void;
  state.hold.c2 = new Promise<void>((resolve) => { release = resolve; });
  fireEvent.click(screen.getByRole("link", { name: "Switch sample connection" }));
  await screen.findByRole("heading", { name: "Sample c2" });
  expect(area().getByText("Loading schedules…")).toBeInTheDocument();
  expect(area().queryByText("c1-orders")).not.toBeInTheDocument();
  await act(async () => release());
  expect(await rowFor("c2-orders")).toHaveTextContent("America/New_York");
  expect(detailRequests(state, "c2")).toHaveLength(1);
});

it("aborts an unfinished schedule read when leaving the connection", async () => {
  const { state } = setup((s) => { s.hold.c1 = new Promise<void>(() => undefined); });
  await screen.findByRole("region", { name: "Schedules" });
  await waitFor(() => expect(detailRequests(state)).toHaveLength(1));
  const pending = detailRequests(state)[0];
  expect(pending.signal.aborted).toBe(false);
  fireEvent.click(screen.getByRole("link", { name: "Switch sample connection" }));
  await rowFor("c2-orders");
  expect(pending.signal.aborted).toBe(true);
  expect(area().queryByText("c1-orders")).not.toBeInTheDocument();
});

it("keeps malformed dates and timezones from crashing the connection screen", async () => {
  setup((s) => {
    s.connections.c1.schedules = [schedule("bad-date", { next_due_at: "not-a-date" }),
      schedule("bad-zone", { timezone: "Example/Unavailable" })];
  });
  expect(await rowFor("bad-date")).toHaveTextContent("Next due unavailable");
  expect(await rowFor("bad-zone")).toHaveTextContent("Example/Unavailable");
  expect((await rowFor("bad-zone")).querySelector("time")).not.toBeInTheDocument();
  expect(screen.getByRole("region", { name: "Runs" })).toBeInTheDocument();
});
