import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { ApiError } from "@/api/errors";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { connectionDetailQuery, readScheduleConnection, saveSchedule, type ConnectionSchedule, type ScheduleInput } from "./api";

/** The parent captures this schedule when editing starts. Polling never replaces that snapshot. */
export function ScheduleEditor({ connectionId, schedule, onCancel, onSaved }: {
  connectionId: string; schedule: ConnectionSchedule; onCancel: () => void; onSaved: () => void;
}) {
  const client = useQueryClient();
  const id = useId();
  const [cron, setCron] = useState(schedule.cron);
  const [timezone, setTimezone] = useState(schedule.timezone);
  const [busy, setBusy] = useState<"checking" | "saving" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => { request.current?.abort(); }, []);

  const cancel = () => {
    request.current?.abort();
    onCancel();
  };
  const submit = async () => {
    if (request.current || !cron.trim() || !timezone.trim()) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy("checking");
    setError(null);
    const key = connectionDetailQuery(connectionId).queryKey;
    let writeStarted = false;
    try {
      const latest = await readScheduleConnection(connectionId, controller.signal);
      // Cancellation must also work when a fetch implementation finishes after abort.
      if (controller.signal.aborted) return;
      // Show the fresh configuration even when it reveals a conflict. Cancel/reopen must use this
      // version immediately, while the currently open draft retains the operator's entered values.
      await client.cancelQueries({ queryKey: key, exact: true });
      if (controller.signal.aborted) return;
      client.setQueryData(key, latest);
      const current = latest.schedules.find((s) => s.dataset === schedule.dataset);
      if (latest.file_only || latest.state === "disconnected") {
        throw new ApiError(409, "This connection can no longer change schedules.");
      }
      if (!current) throw new ApiError(409, "This schedule is no longer available. Cancel to return to the latest schedules.");
      if (current.cron !== schedule.cron || current.timezone !== schedule.timezone) {
        throw new ApiError(409, "This schedule changed while you were editing. No new save was sent. Cancel and reopen it to review the latest values.");
      }
      // ScheduleOut uses strings; validate these two enums before constructing the typed PUT body.
      const kind = current.kind;
      const overlap = current.overlap;
      if ((kind !== "incremental" && kind !== "backfill" && kind !== "report") ||
          (overlap !== "skip" && overlap !== "queue_one")) {
        throw new ApiError(409, "This schedule has unsupported settings and cannot be edited here.");
      }
      const body: ScheduleInput = {
        cron: cron.trim(), timezone: timezone.trim(), kind, overlap,
        jitter_s: current.jitter_s, catchup_window_s: current.catchup_window_s,
        lookback_s: current.lookback_s, paused: current.paused,
      };
      if (controller.signal.aborted) return;
      setBusy("saving");
      writeStarted = true;
      const updated = await saveSchedule(connectionId, schedule.dataset, body, controller.signal);
      // An older poll must not replace the saved response. Refreshes and notices stay scoped to the
      // captured connection even if navigation has already unmounted this editor.
      await client.cancelQueries({ queryKey: key, exact: true });
      client.setQueryData(key, updated);
      if (!controller.signal.aborted) onSaved();
    } catch (failure) {
      if (!controller.signal.aborted) {
        const status = failure instanceof ApiError ? failure.status : 0;
        const detail = failure instanceof ApiError ? failure.detail : "Network error";
        setError(writeStarted && (status === 0 || status >= 500)
          ? "Couldn't confirm the save. Your entries are kept. Review the latest schedule before trying again."
          : status === 403 ? "Only the workspace owner can change schedules. Your entries are kept."
          : detail);
      }
    } finally {
      if (writeStarted) {
        // A lost response or an aborted request may still have committed on the server.
        void client.invalidateQueries({ queryKey: ["sync", "connections", connectionId] });
        void client.invalidateQueries({ queryKey: ["sync", "connections"], exact: true });
      }
      if (request.current === controller) {
        request.current = null;
        if (!controller.signal.aborted) setBusy(null);
      }
    }
  };

  return (
    <form aria-label={`Edit schedule ${schedule.dataset}`} className="min-w-0 space-y-3 rounded-md border border-border p-3"
      onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <p className="text-sm font-medium [overflow-wrap:anywhere]">Edit schedule for {schedule.dataset}</p>
      <p id={`${id}-help`} className="text-xs text-muted-foreground">Change when this dataset syncs. Its other settings, including pause state, are kept.</p>
      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        <div className="min-w-0 space-y-1">
          <Label htmlFor={`${id}-cron`}>Cron</Label>
          <Input id={`${id}-cron`} value={cron} onChange={(event) => setCron(event.target.value)}
            autoFocus autoComplete="off" spellCheck={false} required minLength={9} maxLength={64}
            aria-describedby={`${id}-cron-help`} disabled={busy !== null} />
          <p id={`${id}-cron-help`} className="text-xs text-muted-foreground">Five fields: minute, hour, day, month, weekday. For example: 0 9 * * *.</p>
        </div>
        <div className="min-w-0 space-y-1">
          <Label htmlFor={`${id}-timezone`}>Timezone</Label>
          <Input id={`${id}-timezone`} value={timezone} onChange={(event) => setTimezone(event.target.value)}
            autoComplete="off" spellCheck={false} required aria-describedby={`${id}-timezone-help`} disabled={busy !== null} />
          <p id={`${id}-timezone-help`} className="text-xs text-muted-foreground">For example: UTC or America/Los_Angeles.</p>
        </div>
      </div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={busy !== null || !cron.trim() || !timezone.trim()}>
          {busy === "checking" ? "Checking schedule…" : busy === "saving" ? "Saving schedule…" : "Save schedule"}
        </Button>
        <Button type="button" variant="outline" size="sm" disabled={busy === "saving"} onClick={cancel}>Cancel</Button>
      </div>
    </form>
  );
}
