import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import type { ApiError } from "@/api/errors";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { connectionsQuery, createSampleConnection, sampleWorkspaceQuery } from "./api";

export function SampleConnectionForm() {
  const workspace = useQuery(sampleWorkspaceQuery);
  const client = useQueryClient();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [displayName, setDisplayName] = useState("Sample report");
  const [accountRef, setAccountRef] = useState("sample-report");
  const create = useMutation<Awaited<ReturnType<typeof createSampleConnection>>, ApiError>({
    mutationFn: () => createSampleConnection(displayName.trim(), accountRef.trim()),
    onSuccess: (connection) => {
      void client.invalidateQueries({ queryKey: connectionsQuery.queryKey });
      void navigate(`/connections/${encodeURIComponent(connection.id)}`);
    },
  });

  if (workspace.data?.role !== "owner") return null;
  if (!open) return <Button type="button" size="sm" onClick={() => setOpen(true)}>Add sample connection</Button>;

  const valid = Boolean(displayName.trim() && accountRef.trim());
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (valid && !create.isPending) create.mutate();
  }

  return (
    <form onSubmit={submit} aria-labelledby="sample-connection-heading" className="max-w-xl space-y-3 rounded-lg border p-4">
      <h2 id="sample-connection-heading" className="font-medium">Sample connection</h2>
      <p className="text-sm text-muted-foreground">Try synthetic report files locally. No seller account or credentials are needed.</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-sm">
          <span>Connection name</span>
          <Input value={displayName} onChange={(event) => setDisplayName(event.target.value)}
            maxLength={120} disabled={create.isPending} required />
        </label>
        <label className="space-y-1 text-sm">
          <span>Reference</span>
          <Input value={accountRef} onChange={(event) => setAccountRef(event.target.value)}
            maxLength={255} disabled={create.isPending} required />
        </label>
      </div>
      {create.error && <p role="alert" className="text-sm text-destructive">
        {create.error.status === 409 ? "That reference is already in use. Open the existing connection or choose a different reference." : create.error.detail}
      </p>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={!valid || create.isPending}>
          {create.isPending ? "Creating…" : "Create sample connection"}
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={create.isPending}
          onClick={() => { create.reset(); setOpen(false); }}>Cancel</Button>
      </div>
    </form>
  );
}
