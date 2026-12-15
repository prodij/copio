import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { importFile, type ConnectionSummary, type DatasetHealth, type ImportExt } from "./api";
import type { useSyncAction } from "./useSyncAction";

const EXTS: readonly ImportExt[] = ["csv", "tsv", "txt", "json"];
const DATASET = /^[a-z0-9_]{1,64}$/;

function extOf(name: string): ImportExt | undefined {
  const ext = name.includes(".") ? name.split(".").pop()?.toLowerCase() : undefined;
  return EXTS.find((e) => e === ext);
}

/** Upload a report downloaded from the provider's own site. The file is queued as an import run and
 * goes through the same publish and coverage checks as a fetched run. Its name is never sent. */
export function ImportFileForm({ connection, datasets, action }: {
  connection: ConnectionSummary;
  datasets: DatasetHealth[];
  action: ReturnType<typeof useSyncAction>;
}) {
  const [dataset, setDataset] = useState(datasets[0]?.dataset ?? "");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const key = `import:${connection.id}`;
  const pending = action.pendingKey === key;

  if (connection.state === "disconnected") return null;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const ext = file ? extOf(file.name) : undefined;
    const why = !DATASET.test(dataset) ? "Dataset: lowercase letters, digits and underscores only."
      : !start || !end ? "Choose the first and last day the report covers."
        : end < start ? "The last day is before the first day."
          : !file ? "Choose a file."
            : !ext ? `The file must be ${EXTS.join(", ")}.`
              : file.size === 0 ? "The file is empty." : null;
    setProblem(why);
    if (why || !file || !ext) return;
    action.act(key, () => importFile(connection.id, dataset, { start, end, ext }, file),
      `File queued for import into ${dataset}. Check Runs for its status.`);
  };

  return (
    <form onSubmit={submit} noValidate aria-describedby="import-help" className="space-y-3">
      <p id="import-help" className="text-xs text-muted-foreground">
        Download the report from the provider&apos;s site, then upload it here with the days it covers.
        The same file and dates won&apos;t create a second run. A corrected file can replace older versions of its rows.
        {" "}<a href="#runs" className="text-primary underline">Check import runs</a>.
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-sm">
          <span className="font-medium">Dataset</span>
          <Input value={dataset} onChange={(e) => setDataset(e.target.value)} list="import-datasets"
            name="dataset" autoComplete="off" />
          <datalist id="import-datasets">
            {datasets.map((d) => <option key={d.dataset} value={d.dataset} />)}
          </datalist>
        </label>
        <label className="space-y-1 text-sm">
          <span className="font-medium">File</span>
          <Input type="file" name="file" accept={EXTS.map((x) => `.${x}`).join(",")}
            onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
        </label>
        <label className="space-y-1 text-sm">
          <span className="font-medium">First day</span>
          <Input type="date" name="start" value={start} onChange={(e) => setStart(e.target.value)} />
        </label>
        <label className="space-y-1 text-sm">
          <span className="font-medium">Last day</span>
          <Input type="date" name="end" value={end} onChange={(e) => setEnd(e.target.value)} />
        </label>
      </div>
      {problem && <p role="alert" className="text-sm text-destructive">{problem}</p>}
      <Button type="submit" size="sm" disabled={pending}>{pending ? "Uploading…" : "Import file"}</Button>
    </form>
  );
}
