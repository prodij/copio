import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { api } from "@/api/client";
import { ApiError, toApiError } from "@/api/errors";
import type { components } from "@/api/schema";

export type ConnectionSummary = components["schemas"]["ConnectionSummary"];
export type ConnectionSchedule = components["schemas"]["ScheduleOut"];
export type ScheduleInput = components["schemas"]["ScheduleIn"];
export type ConnectionHealth = components["schemas"]["ConnectionHealth"];
export type DatasetHealth = components["schemas"]["DatasetHealth"];
export type OperatorHealth = components["schemas"]["OperatorHealth"];
export type Run = components["schemas"]["RunOut"];
export type RunDetail = components["schemas"]["RunDetail"];

// Same as the one in src/api/queries.ts (not exported there).
async function unwrap<T>(p: Promise<{ data?: T; error?: unknown; response: Response }>): Promise<T> {
  let result;
  try {
    result = await p;
  } catch {
    throw new ApiError(0, "Network error");
  }
  const { data, error, response } = result;
  if (error !== undefined || data === undefined) throw toApiError(response, error ?? null);
  return data;
}

// A 4xx won't get better by asking again.
const retry = (failures: number, error: Error) => !((error as ApiError).status >= 400 && (error as ApiError).status < 500) && failures < 3;
// Sync state moves on its own; keep the screens roughly current without hammering the API.
const refetchInterval = 30_000;

export const syncKeys = { all: ["sync"] as const };

export const sampleWorkspaceQuery = queryOptions({
  queryKey: ["sync", "sample-workspace"],
  queryFn: () => unwrap(api.GET("/me/workspace")),
  retry: false,
});

export const createSampleConnection = (displayName: string, accountRef: string) =>
  unwrap(api.POST("/connections", {
    body: { provider: "synthetic_file", display_name: displayName, account_ref: accountRef },
  }));

export const connectionsQuery = queryOptions({
  queryKey: ["sync", "connections"],
  queryFn: () => unwrap(api.GET("/sync/connections")),
  retry,
  refetchInterval,
});

export const operatorHealthQuery = queryOptions({
  queryKey: ["sync", "health"],
  queryFn: () => unwrap(api.GET("/sync/health")),
  retry,
  refetchInterval,
});

export const connectionHealthQuery = (connectionId: string) =>
  queryOptions({
    queryKey: ["sync", "connections", connectionId, "health"],
    queryFn: () => unwrap(api.GET("/sync/connections/{connection_id}/health", { params: { path: { connection_id: connectionId } } })),
    retry,
    refetchInterval,
  });

export const connectionDetailQuery = (connectionId: string) =>
  queryOptions({
    queryKey: ["sync", "connections", connectionId, "detail"],
    queryFn: ({ signal }) => unwrap(api.GET("/connections/{connection_id}", {
      params: { path: { connection_id: connectionId } }, signal,
    })),
    retry,
    refetchInterval,
  });

// Each explicit edit reads the current settings; a cached response could reset settings the form
// does not expose. This read and the following PUT are not an atomic compare-and-set operation.
export const readScheduleConnection = (connectionId: string, signal: AbortSignal) =>
  unwrap(api.GET("/connections/{connection_id}", {
    params: { path: { connection_id: connectionId } }, signal, cache: "no-store",
  }));

export const saveSchedule = (connectionId: string, dataset: string, body: ScheduleInput, signal: AbortSignal) =>
  unwrap(api.PUT("/connections/{connection_id}/schedules/{dataset}", {
    params: { path: { connection_id: connectionId, dataset } }, body, signal,
  }));

export type RunFilters = { status?: string; dataset?: string };

const RUN_PAGE_SIZE = 50;
type RunCursor = { before: string; before_id: string };

export const runsQuery = (connectionId: string, filters: RunFilters) =>
  infiniteQueryOptions({
    queryKey: ["sync", "runs", "pages", connectionId, filters],
    initialPageParam: undefined as RunCursor | undefined,
    queryFn: ({ pageParam, signal }) =>
      unwrap(api.GET("/sync/runs", {
        params: { query: { connection_id: connectionId, limit: RUN_PAGE_SIZE, ...filters, ...pageParam } },
        signal,
      })),
    getNextPageParam: (lastPage): RunCursor | undefined => {
      if (lastPage.length < RUN_PAGE_SIZE) return undefined;
      const last = lastPage[lastPage.length - 1];
      // Preserve the API's timestamp precision. A Date round-trip loses microseconds.
      return { before: last.created_at, before_id: last.id };
    },
    // Infinite queries refresh from the first page, deriving later cursors from refreshed rows
    // instead of reusing boundaries saved before a new run or status change.
    retry,
    refetchInterval,
  });

export const runDetailQuery = (runId: string) =>
  queryOptions({
    queryKey: ["sync", "run", runId],
    queryFn: () => unwrap(api.GET("/sync/runs/{run_id}", { params: { path: { run_id: runId } } })),
    retry,
  });

export const refreshDataset = (connectionId: string, dataset: string) =>
  unwrap(api.POST("/sync/connections/{connection_id}/datasets/{dataset}/refresh", {
    params: { path: { connection_id: connectionId, dataset } },
  }));
export const retryRun = (runId: string) => unwrap(api.POST("/sync/runs/{run_id}/retry", { params: { path: { run_id: runId } } }));
export const resumeRun = (runId: string) => unwrap(api.POST("/sync/runs/{run_id}/resume", { params: { path: { run_id: runId } } }));
export const replayRun = (runId: string) => unwrap(api.POST("/sync/runs/{run_id}/replay", { params: { path: { run_id: runId } } }));

// Connection controls (owner only; the API says so if not). They return the connection, not a run.
const connectionPath = (connectionId: string) => ({ params: { path: { connection_id: connectionId } } });
export const pauseConnection = (connectionId: string) => unwrap(api.POST("/connections/{connection_id}/pause", connectionPath(connectionId)));
export const resumeConnection = (connectionId: string) => unwrap(api.POST("/connections/{connection_id}/resume", connectionPath(connectionId)));
export const disconnectConnection = (connectionId: string) =>
  unwrap(api.POST("/connections/{connection_id}/disconnect", connectionPath(connectionId)));
export const reconnectConnection = (connectionId: string, accessToken: string) =>
  unwrap(api.POST("/connections/{connection_id}/reconnect", {
    ...connectionPath(connectionId),
    body: { credentials: { access_token: accessToken } },
  }));

export type ImportExt = "csv" | "tsv" | "txt" | "json";

/** The body is the file itself; only the days it covers and its type go along, never its name. */
export const importFile = (connectionId: string, dataset: string,
  query: { start: string; end: string; ext: ImportExt }, file: Blob) =>
  unwrap(api.POST("/sync/connections/{connection_id}/datasets/{dataset}/imports", {
    params: { path: { connection_id: connectionId, dataset }, query },
    body: file as unknown as string,
    bodySerializer: (body: unknown) => body as Blob,
    headers: { "content-type": "application/octet-stream" },
  }));
