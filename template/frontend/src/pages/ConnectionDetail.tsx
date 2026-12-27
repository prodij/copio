import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Link, useParams } from "react-router";
import type { ApiError } from "@/api/errors";
import { ErrorState } from "@/components/ErrorState";
import { PageSkeleton } from "@/components/PageSkeleton";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { connectionHealthQuery, runsQuery } from "@/components/sync/api";
import { ConnectionStateBadge } from "@/components/sync/badges";
import { ConnectionActions } from "@/components/sync/ConnectionActions";
import { ConnectionSchedules } from "@/components/sync/ConnectionSchedules";
import { DatasetHealthTable } from "@/components/sync/DatasetHealthTable";
import { ImportFileForm } from "@/components/sync/ImportFileForm";
import { phoneControls } from "@/components/sync/stack";
import { RunsTable } from "@/components/sync/RunsTable";
import { ActionNotice, useSyncAction } from "@/components/sync/useSyncAction";

const STATUSES = ["failed", "waiting", "queued", "running", "succeeded", "cancelled"];

export function ConnectionDetail() {
  const { connectionId = "" } = useParams();
  const [status, setStatus] = useState("");
  const [datasetSelection, setDatasetSelection] = useState({ connectionId, dataset: "" });
  const runsHeading = useRef<HTMLHeadingElement>(null);
  // Reset before committing a new connection's screen. Never query that connection with the
  // prior connection's dataset, even for the render that detects the navigation.
  const dataset = datasetSelection.connectionId === connectionId ? datasetSelection.dataset : "";
  if (datasetSelection.connectionId !== connectionId) {
    setDatasetSelection({ connectionId, dataset: "" });
  }
  const health = useQuery(connectionHealthQuery(connectionId));
  const runs = useInfiniteQuery(runsQuery(connectionId, {
    ...(status ? { status } : {}), ...(dataset ? { dataset } : {}),
  }));
  const action = useSyncAction();
  const runRows = runs.data?.pages.flat();
  const selectDataset = (dataset: string) => setDatasetSelection({ connectionId, dataset });
  const viewRuns = (dataset: string) => {
    selectDataset(dataset);
    runsHeading.current?.focus({ preventScroll: true });
    runsHeading.current?.scrollIntoView({ block: "start" });
  };

  if (health.isPending) return <PageSkeleton />;
  if (!health.data) {
    return (
      <div className="space-y-3">
        <ErrorState error={health.error as ApiError} />
        <Link to="/connections" className="text-sm text-primary underline">All connections</Link>
      </div>
    );
  }
  const { connection, datasets } = health.data;
  // A health refresh can remove a dataset from its inventory. Keep an active filter visible
  // until the operator clears it, rather than showing "All datasets" while still filtering.
  const datasetNames = [...new Set([...datasets.map((d) => d.dataset), ...(dataset ? [dataset] : [])])].sort();
  return (
    <div className={`space-y-6 [overflow-wrap:anywhere] ${phoneControls}`}>
      <header className="space-y-2">
        <Link to="/connections" className="text-xs text-muted-foreground hover:underline">← Connections</Link>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="min-w-0 text-lg font-semibold">{connection.display_name}</h1>
          <ConnectionStateBadge state={connection.state} />
        </div>
        <p className="text-xs text-muted-foreground">
          {connection.provider} · {connection.account_ref}
          {connection.state_reason ? ` · ${connection.state_reason}` : ""}
        </p>
        <ConnectionActions connection={connection} action={action} />
        <ActionNotice notice={action.notice} scope={["connection"]} />
      </header>

      {health.error && <div className="space-y-2">
        <p role="alert" className="text-sm text-muted-foreground">
          Couldn't refresh connection data. Showing the last loaded connection and dataset health.
        </p>
        <Button size="sm" variant="outline" disabled={health.isFetching} onClick={() => void health.refetch()}>
          Retry loading connection
        </Button>
      </div>}

      <section aria-labelledby="datasets" className="space-y-2">
        <h2 id="datasets" className="font-medium">Datasets</h2>
        <p className="text-xs text-muted-foreground">Freshness comes from what has been published completely, not from the latest run.</p>
        <ActionNotice notice={action.notice} scope={["refresh"]} />
        <DatasetHealthTable connection={connection} datasets={datasets} action={action} onViewRuns={viewRuns} />
      </section>

      <ConnectionSchedules key={connection.id} connection={connection} datasets={datasets} />

      {connection.state !== "disconnected" && (
        <section aria-labelledby="import" className="space-y-2">
          <h2 id="import" className="font-medium">Import a report file</h2>
          <ActionNotice notice={action.notice} scope={["import"]} />
          <ImportFileForm connection={connection} datasets={datasets} action={action} />
        </section>
      )}

      <section id="runs" aria-labelledby="runs-title" className="space-y-2">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <h2 id="runs-title" ref={runsHeading} tabIndex={-1} className="scroll-mt-4 font-medium">Runs</h2>
          <div className="grid min-w-0 gap-2 sm:flex sm:items-center sm:justify-end">
            <label className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
              <span className="shrink-0">Dataset</span>
              <select value={dataset} onChange={(e) => selectDataset(e.target.value)} title={dataset || "All datasets"}
                className="h-7 w-full min-w-0 max-w-full truncate rounded-md border border-input bg-background px-2 text-xs text-foreground sm:w-48">
                <option value="">All datasets</option>
                {datasetNames.map((name) => <option key={name} value={name}>{name}</option>)}
              </select>
            </label>
            <label className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
              <span className="shrink-0">Status</span>
              <select value={status} onChange={(e) => setStatus(e.target.value)}
                className="h-7 w-full min-w-0 rounded-md border border-input bg-background px-2 text-xs text-foreground sm:w-auto">
                <option value="">All</option>
                {STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </label>
          </div>
        </div>
        <ActionNotice notice={action.notice} scope={["retry", "resume", "replay"]} />
        {runs.isPending ? <Skeleton className="h-24 w-full" /> : (
          <>
            {runRows && <RunsTable runs={runRows} connection={connection} action={action} />}
            {runs.error && (
              <div className="space-y-2">
                <p className="text-sm text-muted-foreground">
                  {runs.isFetchNextPageError ? "Couldn't load older runs. Loaded runs are still shown."
                    : runs.data ? "Couldn't refresh runs. Showing the last loaded results." : "Couldn't load runs."}
                </p>
                <ErrorState error={runs.error as ApiError} />
                {!runs.isFetchNextPageError && (
                  <Button size="sm" variant="outline" disabled={runs.isFetching} onClick={() => void runs.refetch()}>
                    Retry loading runs
                  </Button>
                )}
              </div>
            )}
            {runs.data && (
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-xs text-muted-foreground" aria-live="polite">
                  {runRows?.length} {runRows?.length === 1 ? "run" : "runs"} loaded{!runs.hasNextPage && !runs.error ? " · No older runs." : ""}
                </p>
                {runs.hasNextPage && (
                  <Button size="sm" variant="outline" disabled={runs.isFetching}
                    onClick={() => void runs.fetchNextPage({ cancelRefetch: false })}>
                    {runs.isFetchingNextPage ? "Loading older runs…" : runs.isFetchNextPageError ? "Retry older runs" : "Load older runs"}
                  </Button>
                )}
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
