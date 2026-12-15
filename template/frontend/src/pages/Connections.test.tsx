import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { mockFetch, renderWithQuery } from "@/test/utils";
import { Connections } from "./Connections";

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const quiet = {
  checked_at: "2026-11-25T12:00:00Z", recent_window_s: 86400, queued_runs: 0, outbox_pending: 0,
  oldest_queued_age_s: null, oldest_unpublished: null, oldest_unprocessed_raw_at: null, rate_limited_recent: 0,
  waiting_runs: 0, expired_leases: 0, reconnect_needed_connections: 0, auth_failures_recent: 0,
  failed_runs_awaiting_action: 0,
};

const conn = (over: object) => ({
  id: "c1", provider: "synthetic", account_ref: "acct-1", display_name: "Demo shop", state: "healthy",
  state_reason: null, file_only: false, datasets: 2, stale_datasets: 0, failed_runs_awaiting_action: 0,
  last_publish_at: new Date(Date.now() - 5 * 60_000).toISOString(), ...over,
});

it("lists connections with their state, stale datasets and what needs attention", async () => {
  mockFetch({
    "GET /sync/connections": { status: 200, body: [
      conn({}),
      conn({ id: "c2", display_name: "Revoked shop", state: "reconnect_needed", state_reason: "token revoked",
        stale_datasets: 1, failed_runs_awaiting_action: 2, last_publish_at: null }),
    ] },
    "GET /sync/health": { status: 200, body: { ...quiet, failed_runs_awaiting_action: 2, reconnect_needed_connections: 1 } },
  });
  renderWithQuery(<Connections />);

  const revoked = (await screen.findByRole("link", { name: "Revoked shop" })).closest("tr")!;
  expect(revoked).toHaveTextContent("Reconnect needed");
  expect(revoked).toHaveTextContent("token revoked");
  expect(revoked).toHaveTextContent("1 stale");
  expect(revoked).toHaveTextContent("2 datasets");
  expect(revoked).not.toHaveTextContent(", 1 stale");
  expect(revoked).toHaveTextContent("2 failed runs to look at");
  expect(revoked).toHaveTextContent("Never");
  expect(screen.getByRole("link", { name: "Demo shop" })).toHaveAttribute("href", "/connections/c1");

  const attention = await screen.findByRole("region", { name: "Needs attention" });
  expect(within(attention).getByText("2 failed runs need a retry or replay")).toBeInTheDocument();
  expect(within(attention).getByText("1 connection needs reconnecting")).toBeInTheDocument();
});

it("says so when nothing needs attention", async () => {
  mockFetch({
    "GET /sync/connections": { status: 200, body: [conn({})] },
    "GET /sync/health": { status: 200, body: quiet },
  });
  renderWithQuery(<Connections />);
  expect(await screen.findByText("Nothing right now.")).toBeInTheDocument();
});

it("has an empty state", async () => {
  mockFetch({
    "GET /sync/connections": { status: 200, body: [] },
    "GET /sync/health": { status: 200, body: quiet },
  });
  renderWithQuery(<Connections />);
  expect(await screen.findByText("No connections yet")).toBeInTheDocument();
  expect(screen.queryByRole("table")).not.toBeInTheDocument();
});

it("shows the API error", async () => {
  mockFetch({
    "GET /sync/connections": { status: 403, body: { detail: "No workspace for this user" } },
    "GET /sync/health": { status: 403, body: { detail: "No workspace for this user" } },
  });
  renderWithQuery(<Connections />);
  expect(await screen.findByRole("alert")).toHaveTextContent("No workspace for this user");
});


it("creates a synthetic file connection as a local owner and opens it", async () => {
  vi.stubEnv("VITE_ENABLE_SAMPLE_IMPORT", "true");
  const fetcher = mockFetch({
    "GET /sync/connections": { status: 200, body: [] },
    "GET /sync/health": { status: 200, body: quiet },
    "GET /me/workspace": { status: 200, body: { role: "owner" } },
    "POST /connections": { status: 201, body: { id: "sample-created" } },
  });
  renderWithQuery(<Routes>
    <Route path="/" element={<Connections />} />
    <Route path="/connections/sample-created" element={<p>Created connection details</p>} />
  </Routes>);
  fireEvent.click(await screen.findByRole("button", { name: "Add sample connection" }));
  fireEvent.change(screen.getByLabelText("Connection name"), { target: { value: " Test imports " } });
  fireEvent.click(screen.getByRole("button", { name: "Create sample connection" }));
  expect(await screen.findByText("Created connection details")).toBeInTheDocument();
  const posts = fetcher.mock.calls.map(([input]) => input as Request).filter((request) => request.method === "POST");
  expect(posts).toHaveLength(1);
  expect(await posts[0].clone().json()).toEqual({
    provider: "synthetic_file", display_name: "Test imports", account_ref: "sample-report",
  });
});

it.each([["false", "owner"], ["true", "member"]])("hides sample creation for %s and %s", async (flag, role) => {
  vi.stubEnv("VITE_ENABLE_SAMPLE_IMPORT", flag);
  const fetcher = mockFetch({
    "GET /sync/connections": { status: 200, body: [] },
    "GET /sync/health": { status: 200, body: quiet },
    "GET /me/workspace": { status: 200, body: { role } },
  });
  renderWithQuery(<Connections />);
  expect(await screen.findByText("No connections yet")).toBeInTheDocument();
  if (flag === "true") {
    await waitFor(() => expect(fetcher.mock.calls.some(([input]) => (input as Request).url.endsWith("/me/workspace"))).toBe(true));
  } else {
    expect(fetcher.mock.calls.some(([input]) => (input as Request).url.endsWith("/me/workspace"))).toBe(false);
  }
  expect(screen.queryByRole("button", { name: "Add sample connection" })).not.toBeInTheDocument();
});

it("gives a useful duplicate reference error without leaving the form", async () => {
  vi.stubEnv("VITE_ENABLE_SAMPLE_IMPORT", "true");
  mockFetch({
    "GET /sync/connections": { status: 200, body: [] },
    "GET /sync/health": { status: 200, body: quiet },
    "GET /me/workspace": { status: 200, body: { role: "owner" } },
    "POST /connections": { status: 409, body: { detail: "This account is already connected" } },
  });
  renderWithQuery(<Connections />);
  fireEvent.click(await screen.findByRole("button", { name: "Add sample connection" }));
  fireEvent.click(screen.getByRole("button", { name: "Create sample connection" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("choose a different reference");
  expect(screen.getByLabelText("Reference")).toHaveValue("sample-report");
});
