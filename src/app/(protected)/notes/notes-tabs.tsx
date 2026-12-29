"use client";

import { useState } from "react";
import Link from "next/link";
import type { ParticipationWithNote } from "@/lib/db/queries";
import { formatCurrency, formatPercent } from "@/lib/format";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  isTransferredIn,
  isTransferredOut,
  paymentRangeOf,
  rangePaymentCount,
  TRANSFERRED_STATUS,
} from "@/lib/notes/position-range";
import { shownPrivateName } from "@/lib/notes/private-name";
import { PrivateNameTag } from "./private-name-tag";
import { isPendingFunding, isVisibleToLender } from "@/lib/notes/on-note";

type Bucket = "active" | "pending" | "closed";

// A lender is ON a note only once their funds have cleared. An uncleared
// position is "Pending" while the note is still Open (they can still send
// funds); once funding has closed it is "Closed" and flagged Not funded (they
// requested to participate but funds never arrived, so they're not on the
// note). A cleared position on a live note (Open/Funded) is "Active"; anything
// on a Completed/Defaulted/Cancelled note is "Closed", as is a position
// transferred out to another lender (it receives nothing further).
function isNotFunded(p: ParticipationWithNote): boolean {
  return !isVisibleToLender(p, p.note?.status);
}

function bucketOf(p: ParticipationWithNote): Bucket {
  const s = p.note?.status;
  if (isNotFunded(p)) return "closed";
  if (isPendingFunding(p, s)) return "pending";
  if (isTransferredOut(paymentRangeOf(p))) return "closed";
  if (s === "Open" || s === "Funded") return "active";
  return "closed";
}

function fundingLabel(p: ParticipationWithNote): string {
  if (p.funding_cleared) return "Cleared";
  if (p.funding_deposited) return "Deposited";
  if (p.funding_received) return "Received";
  return isNotFunded(p) ? "Not funded" : "Pending";
}

const TABS: { key: Bucket; label: string; description: string }[] = [
  {
    key: "active",
    label: "Active",
    description: "Notes you've funded — earning interest through the term.",
  },
  {
    key: "pending",
    label: "Pending",
    description:
      "You've committed to these notes but haven't sent funds yet. You can still fund them while the note is open.",
  },
  {
    key: "closed",
    label: "Closed",
    description:
      "The note has finished, the position was transferred, or funds were not received before the note closed. No action is needed.",
  },
];

export function NotesTabs({
  participations,
  showEntity,
}: {
  participations: ParticipationWithNote[];
  // True when the login owns more than one entity: label each card with it.
  showEntity: boolean;
}) {
  const rows = participations.map((p) => ({ p, bucket: bucketOf(p) }));
  const counts: Record<Bucket, number> = {
    active: rows.filter((r) => r.bucket === "active").length,
    pending: rows.filter((r) => r.bucket === "pending").length,
    closed: rows.filter((r) => r.bucket === "closed").length,
  };
  // Open on the first non-empty tab, preferring Active.
  const [tab, setTab] = useState<Bucket>(
    counts.active ? "active" : counts.pending ? "pending" : "closed",
  );
  const shown = rows.filter((r) => r.bucket === tab);

  return (
    <>
      <nav className="flex gap-1 border-b">
        {TABS.map((t) => {
          const isActive = tab === t.key;
          return (
            <button
              key={t.key}
              type="button"
              onClick={() => setTab(t.key)}
              className={`border-b-2 px-3 py-2 text-sm transition-colors ${
                isActive
                  ? "border-foreground font-medium text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground"
              }`}
            >
              {t.label}
              <span className="ml-1.5 text-xs text-muted-foreground">
                {counts[t.key]}
              </span>
            </button>
          );
        })}
      </nav>

      <p className="text-sm text-muted-foreground">
        {TABS.find((t) => t.key === tab)?.description}
      </p>

      {shown.length === 0 ? (
        <Card>
          <CardContent className="py-12 text-center text-sm text-muted-foreground">
            No {tab} participations.
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-4">
          {shown.map(({ p }) => {
            const note = p.note;
            // Link to this exact position, so a note held through two
            // entities opens the right one.
            const href = note ? `/notes/${note.note_id}?p=${p.id}` : "#";
            const range = paymentRangeOf(p);
            const transferredIn = isTransferredIn(range);
            const notFunded = isNotFunded(p);
            const privateName = shownPrivateName(p);
            const card = (
              <Card>
                <CardHeader>
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      <div className="flex flex-wrap items-baseline gap-x-2">
                        <p className="text-xs uppercase tracking-wider text-muted-foreground">
                          {note?.note_id}
                        </p>
                        {privateName ? (
                          <PrivateNameTag name={privateName} />
                        ) : null}
                      </div>
                      <CardTitle>{note?.title}</CardTitle>
                      {showEntity && p.entity ? (
                        <p className="mt-1 text-xs text-muted-foreground">
                          Held by {p.entity.display_name}
                        </p>
                      ) : null}
                      {notFunded ? (
                        <p className="mt-1 text-sm text-amber-700 dark:text-amber-400">
                          Requested to participate, but funds were not received.
                        </p>
                      ) : null}
                    </div>
                    <span className="rounded-full border px-2 py-0.5 text-xs">
                      {notFunded
                        ? "Not funded"
                        : isTransferredOut(range)
                          ? TRANSFERRED_STATUS
                          : note?.status}
                    </span>
                  </div>
                </CardHeader>
                <CardContent className="grid grid-cols-2 gap-4 sm:grid-cols-4">
                  <Field
                    label={
                      notFunded
                        ? "Requested"
                        : transferredIn
                          ? "Starting balance"
                          : "Invested"
                    }
                    value={formatCurrency(
                      transferredIn ? p.starting_balance : p.invested_amount,
                    )}
                  />
                  <Field
                    label="Rate"
                    value={note ? formatPercent(note.rate) : "—"}
                  />
                  <Field
                    label="Term"
                    value={
                      note
                        ? `${rangePaymentCount(range, Number(note.term_months))} mo`
                        : "—"
                    }
                  />
                  <Field label="Funding" value={fundingLabel(p)} />
                </CardContent>
              </Card>
            );
            // Not on the note, so there's no note page to open.
            if (notFunded) return <div key={p.id}>{card}</div>;
            return (
              <Link
                key={p.id}
                href={href}
                className="block rounded-lg transition-colors hover:bg-muted/40"
              >
                {card}
              </Link>
            );
          })}
        </div>
      )}
    </>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-sm font-medium">{value}</p>
    </div>
  );
}
