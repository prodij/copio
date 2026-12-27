import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { connectionDetailQuery, type ConnectionSchedule, type ConnectionSummary, type DatasetHealth } from "./api";
import { stack } from "./stack";
import { ScheduleEditor } from "./ScheduleEditor";

/** Only describe a few unambiguous cron forms; always retain the exact expression. */
function cadence(cron: string): string {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5 || fields.slice(2).some((part) => part !== "*")) return "Custom cron schedule";
  const [minute, hour] = fields;
  if (minute === "*" && hour === "*") return "Every minute";
  const step = minute.match(/^\*\/(\d+)$/);
  if (step && hour === "*") {
    const n = Number(step[1]);
    // A step such as */7 restarts at the hour, so it is not an even seven-minute cadence.
    if (n > 0 && n < 60 && 60 % n === 0) return n === 1 ? "Every minute" : `Every ${n} minutes`;
  }
  if (/^\d+$/.test(minute) && Number(minute) < 60) {
    if (hour === "*") return `Hourly at minute ${minute.padStart(2, "0")}`;
    if (/^\d+$/.test(hour) && Number(hour) < 24) return `Daily at ${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`;
  }
  return "Custom cron schedule";
}

function nextDue(schedule: ConnectionSchedule): string | null {
  const iso = schedule.next_due_at;
  // Do not interpret a malformed timestamp in the viewer's local timezone.
  if (!iso || !/(Z|[+-]\d{2}:\d{2})$/i.test(iso)) return null;
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return null;
  try {
    return new Intl.DateTimeFormat(undefined, {
      year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
      timeZone: schedule.timezone, timeZoneName: "shortOffset",
    }).format(date);
  } catch {
    return null;
  }
}

function ScheduleRow({ name, schedule, blocked, paused, canEdit, editing, onEdit }: {
  name: string; schedule?: ConnectionSchedule; blocked: boolean; paused: boolean; canEdit: boolean;
  editing: boolean; onEdit: (schedule: ConnectionSchedule, button: HTMLButtonElement) => void;
}) {
  const due = schedule && !blocked && !paused ? nextDue(schedule) : null;
  return (
    <tr className={`border-b align-top last:border-0 ${stack.row}`}>
      <td className={`py-2 pr-3 font-medium ${stack.cell} ${stack.wide}`}>
        {name}
        {schedule && <div className="text-xs font-normal text-muted-foreground">{schedule.kind.replaceAll("_", " ")}</div>}
      </td>
      <td data-label="Cadence" className={`space-y-1 py-2 pr-3 ${stack.cell} ${stack.labelled} ${stack.wide}`}>
        {schedule ? <>
          <div>{cadence(schedule.cron)}</div>
          <p className="text-xs text-muted-foreground">Cron: <code>{schedule.cron}</code></p>
        </> : "No schedule configured"}
      </td>
      <td data-label="Timezone" className={`py-2 pr-3 ${stack.cell} ${stack.labelled}`}>
        {schedule?.timezone ?? "—"}
      </td>
      <td data-label="Next due" className={`py-2 ${stack.cell} ${stack.labelled}`}>
        {!schedule ? "—" : paused ? "Schedule paused" : blocked ? "Connection unavailable" : due ? (
          <time dateTime={schedule.next_due_at!}>{due}</time>
        ) : "Next due unavailable"}
      </td>
      <td data-label="Actions" className={`py-2 ${stack.cell} ${stack.wide}`}>
        {schedule && canEdit && <Button size="sm" variant="outline" disabled={editing}
          aria-label={`Edit schedule ${name}`} onClick={(event) => onEdit(schedule, event.currentTarget)}>
          Edit schedule
        </Button>}
      </td>
    </tr>
  );
}

export function ConnectionSchedules({ connection, datasets }: {
  connection: ConnectionSummary; datasets: DatasetHealth[];
}) {
  const [editing, setEditing] = useState<ConnectionSchedule | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const editButton = useRef<HTMLButtonElement | null>(null);
  const heading = useRef<HTMLHeadingElement | null>(null);
  useEffect(() => {
    if (!editing && editButton.current) {
      if (editButton.current.isConnected) editButton.current.focus();
      else heading.current?.focus();
    }
  }, [editing]);
  const startEdit = (schedule: ConnectionSchedule, button: HTMLButtonElement) => {
    editButton.current = button;
    setSaved(null);
    setEditing({ ...schedule });
  };
  const details = useQuery(connectionDetailQuery(connection.id));
  const schedules = details.data?.schedules;
  // Health and detail poll independently. Either response can tell us scheduling is unavailable.
  const blockedState = connection.state !== "healthy" ? connection.state
    : details.data && details.data.state !== "healthy" ? details.data.state : null;
  const fileOnly = connection.file_only || details.data?.file_only;
  const importsUnavailable = connection.state === "disconnected" || details.data?.state === "disconnected";
  const names = [...new Set([...datasets.map((d) => d.dataset), ...(schedules?.map((s) => s.dataset) ?? [])])].sort();
  const byDataset = new Map(schedules?.map((s) => [s.dataset, s]));
  const pausedDatasets = new Set(datasets.filter((d) => d.schedule_paused).map((d) => d.dataset));

  return (
    <section aria-labelledby="schedules-title" className="space-y-2">
      <h2 id="schedules-title" ref={heading} tabIndex={-1} className="font-medium">Schedules</h2>
      {details.isPending && <p role="status" className="text-sm text-muted-foreground">Loading schedules…</p>}
      {details.error && (
        <div className="space-y-2">
          <p role="alert" className="text-sm text-destructive">
            {details.data ? "Couldn't refresh schedules. Showing the last loaded schedules." : "Couldn't load schedules."}
          </p>
          <Button size="sm" variant="outline" disabled={details.isFetching} onClick={() => void details.refetch()}>
            Retry loading schedules
          </Button>
        </div>
      )}
      {details.data && (fileOnly ? (
        <>
          <p className="text-sm text-muted-foreground">From files. Data updates through manual file imports; no automatic sync schedule.</p>
          {importsUnavailable && <p className="text-sm text-muted-foreground">
            File imports are unavailable while the connection is disconnected.
          </p>}
        </>
      ) : (
        <>
          <p className="text-xs text-muted-foreground">Times use each schedule's timezone. Next due is a scheduling target, not a guaranteed start time.</p>
          {blockedState && <p className="text-sm text-muted-foreground">
            Automatic sync is unavailable while the connection is {blockedState.replaceAll("_", " ")}.
          </p>}
          {!schedules?.length && <p className="text-sm text-muted-foreground">No schedules configured.</p>}
          {!!names.length && (
            <div className="relative overflow-x-auto">
              <table className={`w-full text-left text-sm ${stack.table}`}>
                <thead className={`text-xs text-muted-foreground ${stack.head}`}>
                  <tr className="border-b">
                    <th className="py-2 pr-3 font-medium">Dataset</th>
                    <th className="py-2 pr-3 font-medium">Cadence</th>
                    <th className="py-2 pr-3 font-medium">Timezone</th>
                    <th className="py-2 font-medium">Next due</th>
                    <th className="py-2 font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody className={stack.body}>
                  {names.map((name) => <ScheduleRow key={name} name={name} schedule={byDataset.get(name)}
                    blocked={!!blockedState} paused={!!byDataset.get(name)?.paused || pausedDatasets.has(name)}
                    canEdit={!importsUnavailable} editing={!!editing} onEdit={startEdit} />)}
                </tbody>
              </table>
            </div>
          )}
        </>
      ))}
      {editing && <ScheduleEditor key={`${connection.id}:${editing.dataset}`} connectionId={connection.id} schedule={editing}
        onCancel={() => setEditing(null)} onSaved={() => { setSaved(editing.dataset); setEditing(null); }} />}
      {saved && <p role="status" className="text-sm">Schedule saved for {saved}.</p>}
    </section>
  );
}
