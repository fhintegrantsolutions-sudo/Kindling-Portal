"use client";

import { useRef, useState } from "react";
import {
  updateMyParticipationNotes,
  type MyPrivateNotes,
} from "@/lib/notes/my-notes-actions";
import { PRIVATE_NAME_MAX, PRIVATE_NOTES_MAX } from "@/lib/notes/private-name";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

// Render with key={participationId}: the draft belongs to one position and
// must not carry over when switching to another.
export function MyNotesCard({
  participationId,
  initial,
}: {
  participationId: string;
  initial: MyPrivateNotes;
}) {
  const [draft, setDraft] = useState(initial);
  const [status, setStatus] = useState<"idle" | "saving" | "saved" | "error">(
    "idle",
  );
  const [error, setError] = useState<string | null>(null);

  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const inFlight = useRef(false);
  const pending = useRef<MyPrivateNotes | null>(null);

  // Autosave a second after the last change, or as soon as a field loses
  // focus. Saves never overlap: the newest draft waits for the one in flight.
  function change(patch: Partial<MyPrivateNotes>) {
    const next = { ...draft, ...patch };
    setDraft(next);
    setStatus("saving");
    pending.current = next;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void save(), 1000);
  }

  async function save() {
    clearTimeout(timer.current);
    if (inFlight.current) return;
    inFlight.current = true;
    while (pending.current) {
      const snapshot = pending.current;
      pending.current = null;
      let failure: string | null;
      try {
        const res = await updateMyParticipationNotes(participationId, snapshot);
        failure = res.error ?? null;
      } catch {
        failure = "Couldn't save. Check your connection and try again.";
      }
      // A newer draft is already waiting: leave the status at "Saving…".
      if (pending.current) continue;
      setError(failure);
      setStatus(failure ? "error" : "saved");
    }
    inFlight.current = false;
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>My notes</CardTitle>
        <p className="text-sm text-muted-foreground">
          There are two optional fields here: a name for this note, and your own
          notes about it. Both are private to you. Only you can see them.
        </p>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        <div className="flex flex-col gap-2">
          <Label htmlFor="private-name">1. Private name</Label>
          <p id="private-name-help" className="text-xs text-muted-foreground">
            A short name to help you tell your notes apart.
          </p>
          <Input
            id="private-name"
            aria-describedby="private-name-help"
            value={draft.name}
            maxLength={PRIVATE_NAME_MAX}
            autoComplete="off"
            onChange={(e) => change({ name: e.target.value })}
            onBlur={() => void save()}
            placeholder="e.g. Personal account, bank ending 0588"
            className="bg-background"
          />
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={draft.showName}
              onChange={(e) => change({ showName: e.target.checked })}
              onBlur={() => void save()}
            />
            Show this name next to the Note ID
          </label>
        </div>

        <div className="flex flex-col gap-2">
          <Label htmlFor="private-notes">2. Private notes</Label>
          <p id="private-notes-help" className="text-xs text-muted-foreground">
            Anything you want to remember about this note. Shown only in this
            section.
          </p>
          <textarea
            id="private-notes"
            aria-describedby="private-notes-help"
            rows={4}
            value={draft.notes}
            maxLength={PRIVATE_NOTES_MAX}
            onChange={(e) => change({ notes: e.target.value })}
            onBlur={() => void save()}
            placeholder="Add a private note…"
            className="w-full rounded-md border bg-background p-2 text-sm"
          />
          {draft.notes.length >= PRIVATE_NOTES_MAX * 0.8 ? (
            <p className="text-right text-xs tabular-nums text-muted-foreground">
              {draft.notes.length.toLocaleString("en-US")} /{" "}
              {PRIVATE_NOTES_MAX.toLocaleString("en-US")}
            </p>
          ) : null}
        </div>

        <div className="text-xs" aria-live="polite">
          {status === "error" ? (
            <span className="text-destructive">{error}</span>
          ) : status === "saving" ? (
            <span className="text-muted-foreground">Saving…</span>
          ) : status === "saved" ? (
            <span className="text-muted-foreground">Saved</span>
          ) : (
            <span className="text-muted-foreground">
              Changes save automatically.
            </span>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
