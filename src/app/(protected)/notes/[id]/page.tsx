import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import {
  getNoteByNoteId,
  getMyParticipationByNoteId,
  getMyBonusPayoutsForParticipation,
  getMyScheduleForNote,
  getMyParticipationsForNote,
  getMyParticipationDocuments,
} from "@/lib/db/queries";
import { formatCurrency, formatDate } from "@/lib/format";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { NoteDetailCard } from "@/components/note-detail-card";
import {
  AnnualSummaryTable,
  type YearStatus,
} from "@/components/annual-summary-table";
import { rollupByYear } from "@/lib/notes/annual-summary";
import { computeMonthlyPayment } from "@/lib/notes/schedule";
import { TRANSFERRED_STATUS } from "@/lib/notes/position-range";
import { isPendingFunding } from "@/lib/notes/on-note";
import { shownPrivateName } from "@/lib/notes/private-name";
import { getCurrentProfile } from "@/lib/dal";
import { getCurrentEntityContext } from "@/lib/entities/context";
import { DownloadScheduleButton } from "./download-schedule-button";
import { EditInvestedAmount } from "./edit-invested-amount";
import { MyNotesCard } from "./my-notes-card";
import { PrivateNameTag } from "../private-name-tag";
import { FeeField } from "./fee-field";
import { DocumentDownloadButton } from "@/components/document-download-button";

export default async function MyNoteDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ p?: string }>;
}) {
  const { id } = await params;
  const { p: requestedId } = await searchParams;
  const note = await getNoteByNoteId(id);
  if (!note) notFound();

  // ?p= picks a specific position when the note is held through more than one
  // entity; fall back to the earliest if it isn't one of this lender's.
  // A lender is on a note only once funds clear; an uncleared registration is
  // shown (as pending) only while the note is still Open for funding.
  const clearedOnly = note.status !== "Open";
  const participation =
    (requestedId
      ? await getMyParticipationByNoteId(note.id, requestedId, { clearedOnly })
      : null) ??
    (await getMyParticipationByNoteId(note.id, undefined, { clearedOnly }));
  if (!participation) {
    redirect(`/opportunities/${note.note_id}`);
  }
  const positions = await getMyParticipationsForNote(note.id, { clearedOnly });
  const pendingFunding = isPendingFunding(participation, note.status);

  const [bonuses, schedule, profile, ctx, documents] = await Promise.all([
    getMyBonusPayoutsForParticipation(participation.id),
    getMyScheduleForNote(note.id, participation.id),
    getCurrentProfile(),
    getCurrentEntityContext(),
    getMyParticipationDocuments(participation.id),
  ]);
  // Prefer the formal loan-agreement title (e.g. "Specialized Trust Company
  // Custodian FBO Felipe Vazquez ROTH IRA") since that's what appears on the
  // executed loan docs — it lives on the investor entity that actually HOLDS
  // this participation (not necessarily the login's primary entity). Fall back
  // to first + last, then email, then a generic placeholder.
  const lenderName =
    (participation.entity?.loan_agreement_title ?? "").trim() ||
    [
      (profile?.first_name as string | null) ?? "",
      (profile?.last_name as string | null) ?? "",
    ]
      .filter(Boolean)
      .join(" ") ||
    profile?.email ||
    "Lender";
  const totalBonuses = bonuses.reduce((s, b) => s + Number(b.amount), 0);

  const scheduleRows = schedule.ok ? schedule.rows : [];
  const receivedRows = scheduleRows.filter((r) => r.received_date !== null);
  const totalPrincipal = receivedRows.reduce(
    (s, r) => s + r.my_principal,
    0,
  );
  const totalInterest = receivedRows.reduce((s, r) => s + r.my_interest, 0);
  const totalReceived = totalPrincipal + totalInterest;
  // One-time fee for this participation (charged on the first payment). Comes
  // from the schedule result so it shows even after the first payment is
  // received (when per-row my_fee is already baked into the recorded payout).
  const totalFee = schedule.ok ? schedule.one_time_fee : 0;
  const hasFee = totalFee > 0;
  // The lender's own monthly payment: their invested amount amortized at the
  // note's rate and term (the same figure as every row of their schedule).
  // Not shown until funds clear: until then they are not on the note.
  const monthlyPayment =
    participation.funding_cleared && note.rate !== null && note.term_months
      ? computeMonthlyPayment({
          principal: Number(participation.invested_amount),
          annualRatePct: Number(note.rate),
          termMonths: Number(note.term_months),
          interestType: String(note.interest_type ?? ""),
        })
      : null;
  const cosparkFee = schedule.ok ? schedule.cospark_fee : 0;
  // A position transferred in mid-note starts at a later payment with the
  // schedule's balance at that point; one transferred out stops after its last
  // payment (rows are already limited to the position's range).
  const transferredIn = schedule.ok && schedule.first_payment_number > 1;
  const transferredOut = schedule.ok && schedule.transferred_out;
  const totalPayments = schedule.ok ? schedule.total_payments : 0;
  const paymentsLeft = transferredOut
    ? 0
    : Math.max(0, totalPayments - receivedRows.length);

  // Calendar-year rollup of this participation's schedule. Each year is tagged
  // from received_date: Paid = every payment that year received, In progress =
  // some, Upcoming = none.
  const annual = rollupByYear(
    scheduleRows.map((r) => ({
      date: r.due_date,
      principal: r.my_principal,
      // Net the one-time fee out of interest (row 1 only) so the annual
      // interest matches what the lender actually receives — and stays
      // consistent with the dashboard's fee-netted annual summary.
      interest: r.my_interest - r.my_fee,
    })),
  );
  const yearStatus = new Map<number, YearStatus>();
  for (const row of annual.rows) {
    const inYear = scheduleRows.filter(
      (r) => Number(r.due_date.slice(0, 4)) === row.year,
    );
    const received = inYear.filter((r) => r.received_date !== null).length;
    yearStatus.set(
      row.year,
      received === 0
        ? "Upcoming"
        : received === inYear.length
          ? "Paid"
          : "In progress",
    );
  }

  // Only meaningful when the login owns more than one entity — single-entity
  // lenders would just see their own name restated.
  const heldByName =
    (ctx?.entities.length ?? 0) > 1
      ? (participation.entity?.display_name ?? null)
      : null;

  const privateName = shownPrivateName(participation);

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 p-8">
      <Link
        href="/notes"
        className="text-sm text-muted-foreground underline-offset-4 hover:underline"
      >
        ← Back to my notes
      </Link>

      <header>
        <p className="text-xs uppercase tracking-wider text-muted-foreground">
          Note
        </p>
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h1 className="text-2xl font-semibold tracking-tight">
            {note.note_id}
            {note.title ? (
              <span className="ml-2 text-base font-normal text-muted-foreground">
                {note.title}
              </span>
            ) : null}
          </h1>
          {privateName ? <PrivateNameTag name={privateName} /> : null}
        </div>
      </header>

      {positions.length > 1 ? (
        <nav
          aria-label="Choose which entity's position to view"
          className="flex flex-wrap gap-1 border-b"
        >
          {positions.map((pos) => {
            const active = pos.id === participation.id;
            return (
              <Link
                key={pos.id}
                href={`/notes/${note.note_id}?p=${pos.id}`}
                aria-current={active ? "page" : undefined}
                className={`border-b-2 px-3 py-2 text-sm transition-colors ${
                  active
                    ? "border-foreground font-medium text-foreground"
                    : "border-transparent text-muted-foreground hover:text-foreground"
                }`}
              >
                {pos.entity_name ?? "Position"}
              </Link>
            );
          })}
        </nav>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Your participation</CardTitle>
          {heldByName ? (
            <p className="text-xs text-muted-foreground">
              Held by {heldByName}
            </p>
          ) : null}
        </CardHeader>
        <CardContent className="grid grid-cols-2 gap-4 sm:grid-cols-5">
          {transferredIn && schedule.ok ? (
            <Field
              label="Starting balance"
              value={formatCurrency(schedule.starting_balance)}
            />
          ) : (
            <div>
              <p className="text-xs text-muted-foreground">Invested</p>
              <EditInvestedAmount
                participationId={participation.id}
                invested={participation.invested_amount}
                minInvestment={note.min_investment}
                fundingReceived={Boolean(participation.funding_received)}
              />
            </div>
          )}
          <Field
            label="Monthly payment"
            value={monthlyPayment !== null ? formatCurrency(monthlyPayment) : "—"}
          />
          <Field
            label="Status"
            value={
              transferredOut
                ? TRANSFERRED_STATUS
                : pendingFunding
                  ? "Pending – awaiting funds"
                  : participation.status
            }
          />
          <Field
            label="Funding"
            value={
              participation.funding_cleared
                ? "Cleared"
                : participation.funding_deposited
                  ? "Deposited"
                  : participation.funding_received
                    ? "Received"
                    : "Pending"
            }
          />
          <Field
            label="Funding type"
            value={titleCaseFundingType(participation.funding_type)}
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div className="flex items-center justify-between gap-3">
            <CardTitle>Payment schedule</CardTitle>
            {schedule.ok && scheduleRows.length > 0 ? (
              <DownloadScheduleButton
                rows={scheduleRows}
                noteId={note.note_id}
                noteTitle={note.title}
                lenderName={lenderName}
                invested={participation.invested_amount}
                startingBalance={schedule.starting_balance}
                paymentCount={schedule.total_payments}
                annualRatePct={Number(note.rate ?? 0)}
                termMonths={Number(note.term_months ?? 0)}
                interestType={String(note.interest_type ?? "")}
                startDate={
                  transferredIn
                    ? (scheduleRows[0]?.due_date ?? null)
                    : (note.first_payment_date ?? null)
                }
                oneTimeFee={totalFee}
              />
            ) : null}
          </div>
        </CardHeader>
        <CardContent>
          {!schedule.ok ? (
            <p className="text-sm text-muted-foreground">{schedule.reason}</p>
          ) : (
            <>
              <div
                className={`mb-3 grid grid-cols-2 gap-3 text-sm ${
                  hasFee ? "sm:grid-cols-5" : "sm:grid-cols-4"
                }`}
              >
                <Field
                  label="Received to date"
                  value={formatCurrency(totalReceived)}
                />
                <Field
                  label="Principal"
                  value={formatCurrency(totalPrincipal)}
                />
                <Field
                  label="Interest"
                  value={formatCurrency(totalInterest)}
                />
                {hasFee ? (
                  <FeeField
                    label={cosparkFee > 0 ? "Fees (one-time)" : "Fee (one-time)"}
                    value={formatCurrency(totalFee)}
                  />
                ) : null}
                <Field
                  label="Payments left"
                  value={`${paymentsLeft} of ${totalPayments}`}
                />
              </div>
              {transferredIn ? (
                <p className="mb-3 text-xs text-muted-foreground">
                  Your position starts with payment #
                  {schedule.first_payment_number} at a balance of{" "}
                  {formatCurrency(schedule.starting_balance)}.
                </p>
              ) : null}
              {transferredOut ? (
                <p className="mb-3 text-xs text-muted-foreground">
                  This position was transferred after payment #
                  {schedule.last_payment_number}.
                </p>
              ) : null}
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b text-left text-xs uppercase tracking-wider text-muted-foreground">
                      <th className="py-2 pr-2 font-medium">#</th>
                      <th className="py-2 pr-2 font-medium">Date</th>
                      <th className="py-2 pr-2 font-medium text-right">
                        Principal
                      </th>
                      <th className="py-2 pr-2 font-medium text-right">
                        Interest
                      </th>
                      <th className="py-2 pr-2 font-medium text-right">
                        Balance
                      </th>
                      <th className="py-2 pr-2 font-medium text-right">
                        Status
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {scheduleRows.map((r) => (
                      <tr
                        key={r.payment_number}
                        className={`border-b last:border-b-0 ${
                          r.received_date ? "bg-muted/40" : ""
                        }`}
                      >
                        <td className="py-2 pr-2 text-muted-foreground">
                          {r.payment_number}
                        </td>
                        <td className="py-2 pr-2">
                          {formatDate(r.received_date ?? r.due_date)}
                        </td>
                        <td className="py-2 pr-2 text-right tabular-nums">
                          {formatCurrency(r.my_principal)}
                        </td>
                        <td className="py-2 pr-2 text-right tabular-nums">
                          {/* Net of the one-time fee on the first payment
                              (received rows already are; my_fee is 0). */}
                          {formatCurrency(r.my_interest - r.my_fee)}
                          {hasFee && r.payment_number === 1 ? (
                            <span className="text-muted-foreground">*</span>
                          ) : null}
                        </td>
                        <td className="py-2 pr-2 text-right tabular-nums text-muted-foreground">
                          {formatCurrency(r.my_balance)}
                        </td>
                        <td className="py-2 pr-2 text-right text-xs">
                          {r.received_date ? (
                            <span className="text-green-700">Received</span>
                          ) : r.pending ? (
                            <span className="text-amber-700 dark:text-amber-400">
                              Pending
                            </span>
                          ) : (
                            <span className="text-muted-foreground">
                              Scheduled
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {hasFee ? (
                <p className="mt-2 text-xs text-muted-foreground">
                  * Interest on your first payment is reduced by{" "}
                  {cosparkFee > 0 ? "one-time fees" : "a one-time fee"} of{" "}
                  {formatCurrency(totalFee)}.
                </p>
              ) : null}
            </>
          )}
        </CardContent>
      </Card>

      {schedule.ok && annual.rows.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle>Annual summary</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="mb-3 text-sm text-muted-foreground">
              Principal and interest by calendar year for this note.
            </p>
            <AnnualSummaryTable summary={annual} statusByYear={yearStatus} />
          </CardContent>
        </Card>
      ) : null}

      {participation.funding_cleared && documents.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle>Documents</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-2">
            {documents.map((d) => (
              <div
                key={d.id}
                className="flex items-center justify-between gap-4 rounded-md border px-3 py-2 text-sm"
              >
                <div className="min-w-0">
                  <p className="truncate font-medium">{d.file_name}</p>
                </div>
                <DocumentDownloadButton documentId={d.id} />
              </div>
            ))}
          </CardContent>
        </Card>
      ) : null}

      {note.has_profit_bonus ? (
      <Card>
        <CardHeader>
          <CardTitle>Profit bonuses</CardTitle>
        </CardHeader>
        <CardContent>
          {bonuses.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No bonuses paid on this note yet.
            </p>
          ) : (
            <>
              <p className="mb-3 text-sm">
                <span className="text-muted-foreground">Total received: </span>
                <span className="font-medium">{formatCurrency(totalBonuses)}</span>
              </p>
              <ul className="flex flex-col gap-2">
                {bonuses.map((b) => (
                  <li
                    key={b.id}
                    className="flex items-start justify-between gap-3 rounded-md border p-3 text-sm"
                  >
                    <div>
                      <p className="font-medium">{formatDate(b.paid_date)}</p>
                      {b.notes ? (
                        <p className="text-xs text-muted-foreground">
                          {b.notes}
                        </p>
                      ) : null}
                    </div>
                    <span className="font-medium">
                      {formatCurrency(b.amount)}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </CardContent>
      </Card>
      ) : null}

      <MyNotesCard
        key={participation.id}
        participationId={participation.id}
        initial={{
          name: participation.private_name ?? "",
          showName: participation.show_private_name,
          notes: participation.user_notes ?? "",
        }}
      />

      {/* The note's total principal is the whole deal size — admin-only.
          A lender sees their own position in "Your participation" above. */}
      <NoteDetailCard note={note} showPrincipal={false} />
    </div>
  );
}

function titleCaseFundingType(value: string | null): string {
  if (!value) return "—";
  if (value.toLowerCase() === "ach") return "ACH";
  return value.charAt(0).toUpperCase() + value.slice(1).toLowerCase();
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-sm font-medium">{value}</p>
    </div>
  );
}
