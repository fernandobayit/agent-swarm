import { useQuery } from "@tanstack/react-query";
import { BookOpen } from "lucide-react";
import { useState } from "react";
import { api } from "@/api/client";
import { useStats } from "@/api/hooks/use-stats";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";

type Page = {
  path: string | null;
  groupId: string | null;
  canJoin: boolean;
  canEdit: boolean;
  canManage: boolean;
  canPublish: boolean;
  notes: Array<{
    id: string;
    kind: string;
    scope: string;
    text: string;
    created: string;
    rootId: string | null;
  }>;
  files: Array<{ id: string; name: string; downloadable: boolean }>;
  more: boolean;
  moreFiles: boolean;
};

export function SessionContextPanel({ id }: { id: string }) {
  const { data } = useStats();
  if (!data?.sessionGroupContext) return null;
  return (
    <div className="flex items-center justify-between gap-2 border-b px-4 py-1 text-xs text-muted-foreground">
      <span>History stays in this session</span>
      <Dialog>
        <DialogTrigger asChild>
          <Button variant="outline" size="sm">
            <BookOpen className="size-4" />
            Session context
          </Button>
        </DialogTrigger>
        <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-xl">
          <DialogTitle>Session context</DialogTitle>
          <DialogDescription>
            Session notes follow session permissions. Other sessions receive only published group
            notes and delivered files. Company notes require a separate confirmation.
          </DialogDescription>
          <ContextForm id={id} />
        </DialogContent>
      </Dialog>
    </div>
  );
}
function ContextForm({ id }: { id: string }) {
  const [offset, setOffset] = useState(0),
    [scope, setScope] = useState("session"),
    [kind, setKind] = useState("decision"),
    [text, setText] = useState(""),
    [confirm, setConfirm] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const url = `/api/session-context/${encodeURIComponent(id)}`;
  const query = useQuery<Page>({
    queryKey: ["session-context", id, offset],
    gcTime: 0,
    retry: false,
    refetchInterval: 15000,
    queryFn: async ({ signal }) => {
      const r = await api.fetchApi(`${url}?offset=${offset}`, { signal });
      if (!r.ok) throw new Error();
      return r.json();
    },
  });
  if (query.isError)
    return (
      <div role="alert">
        Context unavailable. This session needs an active owner and session access.{" "}
        <Button variant="link" onClick={() => query.refetch()}>
          Retry
        </Button>
      </div>
    );
  const data = query.data;
  if (!data) return <output>Loading context…</output>;
  async function save(payload: object) {
    setBusy(true);
    setError("");
    try {
      const r = await api.fetchApi(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!r.ok) throw new Error();
      setText("");
      setScope("session");
      setConfirm(false);
      setOffset(0);
      await query.refetch();
    } catch {
      setError("Could not save. Check your access and the current group.");
      await query.refetch();
    } finally {
      setBusy(false);
    }
  }
  async function download(file: Page["files"][number]) {
    setError("");
    try {
      const r = await api.fetchApi(`${url}/${file.id}`);
      if (!r.ok) throw new Error();
      const link = document.createElement("a");
      link.href = URL.createObjectURL(
        new Blob([await r.blob()], { type: "application/octet-stream" }),
      );
      link.download = file.name.replace(/[\\/]/g, "_");
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    } catch {
      setError("File unavailable. Refresh the session to check access.");
    }
  }
  return (
    <div className="space-y-4 text-sm">
      <section className="space-y-2 rounded-md border p-3">
        <p className="break-all font-medium">
          {data.path ?? "No eligible group"} · {data.groupId ? "Sharing enabled" : "Session only"}
        </p>
        <p className="text-muted-foreground">
          Codex saves completed answers in this session. Only group notes and deliveries are shared
          with other joined sessions. Changing membership ends the current agent’s context access.
        </p>
        {data.canJoin && (
          <>
            <p>
              Joining shares existing and future agent deliveries with authorized sessions of the
              same owner in this group. Private notes stay here.
            </p>
            <Button
              disabled={busy}
              size="sm"
              onClick={() => save({ action: "join", path: data.path })}
            >
              Join group and share deliveries
            </Button>
          </>
        )}
        {data.groupId && data.canManage && (
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => save({ action: "leave", groupId: data.groupId })}
          >
            Leave group and withdraw shares
          </Button>
        )}
      </section>
      {data.canEdit && (
        <form
          className="space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!text.trim() || busy) return;
            void save({
              action: scope,
              text,
              kind,
              ...(scope === "group" ? { groupId: data.groupId } : {}),
              ...(scope === "global" && confirm ? { confirm: "PUBLISH TO COMPANY" } : {}),
            });
          }}
        >
          <div className="flex flex-wrap gap-2">
            <select
              className="rounded border bg-background p-2"
              aria-label="Note type"
              value={kind}
              onChange={(e) => setKind(e.target.value)}
            >
              <option value="decision">Decision</option>
              <option value="memory">Memory</option>
            </select>
            <select
              className="rounded border bg-background p-2"
              aria-label="Visibility"
              value={scope}
              onChange={(e) => {
                setScope(e.target.value);
                setConfirm(false);
              }}
            >
              <option value="session">This session</option>
              {data.groupId && data.canManage && <option value="group">Group</option>}
              {data.canPublish && <option value="global">Company</option>}
            </select>
          </div>
          <Textarea
            aria-label="Context note"
            placeholder="Write a decision or memory…"
            maxLength={4000}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setConfirm(false);
            }}
            required
          />
          {scope === "global" && (
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                checked={confirm}
                onChange={(e) => setConfirm(e.target.checked)}
              />
              I confirm this contains no confidential group data and may remain available across
              authorized groups after this session is deleted.
            </label>
          )}
          <Button
            size="sm"
            disabled={
              busy ||
              !text.trim() ||
              (scope === "global" && !confirm) ||
              (scope === "group" && !data.groupId)
            }
          >
            {scope === "global"
              ? "Publish to company"
              : scope === "group"
                ? "Share with group"
                : "Save in session"}
          </Button>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
      {!data.notes.length && !data.files.length && (
        <p className="text-muted-foreground">No notes or deliveries yet.</p>
      )}
      {data.notes.map((n) => (
        <article className="space-y-1 border-t pt-2" key={n.id}>
          <p className="text-xs capitalize text-muted-foreground">
            {n.scope === "global" ? "Company" : n.scope} · {n.kind} ·{" "}
            {new Date(n.created).toLocaleString()}
          </p>
          <p className="whitespace-pre-wrap break-words">{n.text}</p>
        </article>
      ))}
      {data.files.length > 0 && <h3 className="font-medium">Delivered files</h3>}
      {data.files.map((f) => (
        <button
          key={f.id}
          type="button"
          className="block max-w-full break-all text-left underline disabled:no-underline"
          disabled={!f.downloadable}
          onClick={() => download(f)}
        >
          {f.name}
          {!f.downloadable && " (unavailable)"}
        </button>
      ))}
      <div className="flex justify-between">
        {offset > 0 && (
          <Button size="sm" variant="outline" onClick={() => setOffset(offset - 30)}>
            Previous
          </Button>
        )}
        {(data.more || data.moreFiles) && (
          <Button size="sm" variant="outline" onClick={() => setOffset(offset + 30)}>
            Next
          </Button>
        )}
      </div>
    </div>
  );
}
