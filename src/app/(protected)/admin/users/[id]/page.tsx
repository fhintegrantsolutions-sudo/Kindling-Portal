import { Fragment } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import {
  getUserById,
  countAdmins,
  getReferralCodeByUserId,
  getEntitiesForUser,
  getAdminUserNeighbors,
  getInterestPaidByYear,
  getDeactivatedUserIds,
  type UserDetail,
} from "@/lib/db/admin-queries";
import { verifySession } from "@/lib/dal";
import { formatCurrency, formatDate, formatNoteLabel } from "@/lib/format";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { EntitiesPanel } from "./entities-panel";
import { ReferralsPanel } from "./referrals-panel";
import { RoleChange } from "./role-change";
import { ChangeLoginEmail } from "./change-login-email";
import { DeleteUser } from "./delete-user";
import { UserSiblingNav } from "./user-sibling-nav";

export default async function AdminUserDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const detail = await getUserById(id);
  if (!detail) notFound();

  const session = await verifySession();
  const [adminCount, referralCode, entities, neighbors, paidByYear, deactivated] =
    await Promise.all([
      countAdmins(),
      getReferralCodeByUserId(id),
      getEntitiesForUser(id),
      getAdminUserNeighbors(id),
      getInterestPaidByYear(id),
      getDeactivatedUserIds(),
    ]);
  const isSelf = session.userId === detail.profile.id;
  const isLastAdmin =
    detail.profile.role === "admin" && adminCount <= 1;

  const p = detail.profile;

  // Investment stats. detail.participations is ordered created_at DESC
  // (newest first) — so head=last note invested, tail=first note invested.
  // Count unique notes since a lender could in theory hold multiple
  // participations on the same note.
  // A position transferred out to another lender is no longer held, so it's
  // left out of the invested totals (it carries no monthly payment either).
  // A lender is on a note only once funds have CLEARED: uncleared registrations
  // are listed below but left out of every total and count.
  const onNote = detail.participations.filter((r) => r.funding_cleared);
  const awaitingCount = detail.participations.length - onNote.length;
  const totalInvested = onNote.reduce(
    (sum, row) =>
      sum + (row.transferred_out ? 0 : Number(row.invested_amount ?? 0)),
    0,
  );
  const totalMonthly = detail.participations.reduce(
    (sum, row) => sum + (row.monthly_payment ?? 0),
    0,
  );
  // The coming month's total: any participation whose first payment is still
  // ahead counts at its fee-reduced first payment instead of the regular one.
  const firstMonthOf = (row: (typeof detail.participations)[number]) =>
    row.first_payment ? row.first_payment.amount : (row.monthly_payment ?? 0);
  const totalFirstMonth = detail.participations.reduce(
    (sum, row) => sum + firstMonthOf(row),
    0,
  );
  const hasFirstPayment = detail.participations.some((r) => r.first_payment);
  const uniqueNoteIds = new Set(
    onNote
      .map((r) => r.note?.note_id)
      .filter((x): x is string => Boolean(x)),
  );
  const participationCount = onNote.length;
  // First / latest by NOTE chronology, not participation creation time.
  // note_id sorts chronologically (year + sequence: K25002 < K25004 < K26001),
  // so positions entered out of order still report the right first/latest note.
  const sortedNoteIds = [...uniqueNoteIds].sort();
  const firstNoteId = sortedNoteIds[0] ?? null;
  const latestNoteId = sortedNoteIds[sortedNoteIds.length - 1] ?? null;

  // A single login can own several legally-separate entities, so group the
  // participations under each entity and subtotal per group — a blended
  // whole-login monthly (kept above in the summary) isn't a real payee.
  // Insertion order follows detail.participations (created_at DESC), so the
  // entity of the newest participation heads the list.
  const entityGroups: {
    key: string;
    name: string;
    invested: number;
    monthly: number;
    firstMonth: number;
    hasFirstPayment: boolean;
    rows: typeof detail.participations;
  }[] = [];
  const groupIndex = new Map<string, number>();
  for (const row of detail.participations) {
    const key = row.entity?.id ?? "__none__";
    let i = groupIndex.get(key);
    if (i === undefined) {
      i = entityGroups.length;
      groupIndex.set(key, i);
      entityGroups.push({
        key,
        name: row.entity?.display_name ?? "No entity",
        invested: 0,
        monthly: 0,
        firstMonth: 0,
        hasFirstPayment: false,
        rows: [],
      });
    }
    if (!row.transferred_out && row.funding_cleared) {
      entityGroups[i].invested += Number(row.invested_amount ?? 0);
    }
    entityGroups[i].monthly += row.monthly_payment ?? 0;
    entityGroups[i].firstMonth += firstMonthOf(row);
    if (row.first_payment) entityGroups[i].hasFirstPayment = true;
    entityGroups[i].rows.push(row);
  }

  // Beneficiary designations are per-entity, and within an entity Primary and
  // Contingent are separate classes that EACH total 100% — so we group by
  // entity, then split each entity into its two classes with their own totals.
  // Order: primary entity first (then entities A-Z); within an entity, Primary
  // class before Contingent; within a class, beneficiaries A-Z by name.
  const primaryEntityId = entities.find((e) => e.is_primary)?.id ?? null;
  type BenClass = { total: number; rows: typeof detail.beneficiaries };
  const beneficiaryGroups = new Map<
    string,
    { name: string; isPrimary: boolean; primary: BenClass; contingent: BenClass }
  >();
  for (const b of detail.beneficiaries) {
    const key = b.entity?.id ?? "__none__";
    let group = beneficiaryGroups.get(key);
    if (!group) {
      group = {
        name: b.entity?.display_name ?? "No entity",
        isPrimary: key === primaryEntityId,
        primary: { total: 0, rows: [] },
        contingent: { total: 0, rows: [] },
      };
      beneficiaryGroups.set(key, group);
    }
    const cls = b.type === "Contingent" ? group.contingent : group.primary;
    cls.total += Number(b.percentage ?? 0);
    cls.rows.push(b);
  }
  const byName = (a: (typeof detail.beneficiaries)[number], b: typeof a) =>
    a.name.localeCompare(b.name);
  const orderedBenGroups = [...beneficiaryGroups.entries()]
    .map(([key, g]) => {
      g.primary.rows.sort(byName);
      g.contingent.rows.sort(byName);
      return { key, ...g };
    })
    .sort(
      (a, b) =>
        Number(b.isPrimary) - Number(a.isPrimary) ||
        a.name.localeCompare(b.name),
    );

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 p-8">
      <div className="flex items-center justify-between gap-4">
        <Link
          href="/admin/users"
          className="text-sm text-muted-foreground underline-offset-4 hover:underline"
        >
          ← Back to users
        </Link>
        <UserSiblingNav prev={neighbors.prev} next={neighbors.next} />
      </div>

      <header className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            {[p.first_name, p.last_name].filter(Boolean).join(" ") || "—"}
          </h1>
          <p className="text-sm text-muted-foreground">{p.email}</p>
          <p className="text-xs text-muted-foreground">
            {p.phone ?? "No phone"} · Joined {formatDate(p.created_at)}
          </p>
          {isSelf ? (
            <p className="mt-1 text-xs text-muted-foreground">
              (this is you)
            </p>
          ) : null}
        </div>
        <div className="flex flex-col items-end gap-1 text-xs">
          <span className="rounded-full border px-3 py-1">{p.role}</span>
          {deactivated.has(p.id) ? (
            <span
              className="rounded-full border border-destructive/40 bg-destructive/10 px-3 py-1 text-destructive"
              title="This login is blocked from signing in."
            >
              Deactivated
            </span>
          ) : null}
          {(p as { is_referral_partner?: boolean }).is_referral_partner ? (
            <span className="rounded-full border border-primary/40 bg-primary/10 px-3 py-1 text-primary">
              Referral partner
            </span>
          ) : null}
        </div>
      </header>

      <EntitiesPanel userId={p.id} entities={entities} />

      {detail.participations.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Investment summary</CardTitle>
          </CardHeader>
          <CardContent className="grid grid-cols-2 gap-4 sm:grid-cols-3">
            <Field
              label="Total invested"
              value={formatCurrency(totalInvested)}
            />
            <Field
              label="Monthly payment"
              value={
                totalMonthly <= 0
                  ? "—"
                  : hasFirstPayment
                    ? `${formatCurrency(totalFirstMonth)} first month, then ${formatCurrency(totalMonthly)}`
                    : formatCurrency(totalMonthly)
              }
            />
            <Field
              label="Participations"
              value={String(participationCount)}
            />
            <Field
              label={`Notes (${uniqueNoteIds.size})`}
              value={String(uniqueNoteIds.size)}
            />
            <Field
              label="First note"
              value={firstNoteId ?? "—"}
            />
            <Field
              label="Latest note"
              value={latestNoteId ?? "—"}
            />
          </CardContent>
        </Card>
      ) : null}

      {paidByYear.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Paid by year</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left text-xs text-muted-foreground">
                  <th className="py-1 font-medium">Year</th>
                  <th className="py-1 text-right font-medium">Payments</th>
                  <th className="py-1 text-right font-medium">Principal</th>
                  <th className="py-1 text-right font-medium">Interest</th>
                </tr>
              </thead>
              <tbody>
                {paidByYear.map((y) => (
                  <Fragment key={y.year}>
                    <tr className="border-b last:border-0">
                      <td className="py-1.5 font-medium">{y.year}</td>
                      <td className="py-1.5 text-right tabular-nums">
                        {y.payments}
                      </td>
                      <td className="py-1.5 text-right tabular-nums">
                        {formatCurrency(y.principal)}
                      </td>
                      <td className="py-1.5 text-right font-medium tabular-nums">
                        {formatCurrency(y.interest)}
                      </td>
                    </tr>
                    {y.entities.length > 1
                      ? y.entities.map((e) => (
                          <tr
                            key={e.name}
                            className="text-xs text-muted-foreground"
                          >
                            <td className="py-1 pl-4">{e.name}</td>
                            <td className="py-1 text-right tabular-nums">
                              {e.payments}
                            </td>
                            <td className="py-1 text-right tabular-nums">
                              {formatCurrency(e.principal)}
                            </td>
                            <td className="py-1 text-right tabular-nums">
                              {formatCurrency(e.interest)}
                            </td>
                          </tr>
                        ))
                      : null}
                  </Fragment>
                ))}
              </tbody>
            </table>
            <p className="text-xs text-muted-foreground">
              Recorded payouts by payment date, through today. Interest is the
              amount paid out, so a first payment&apos;s interest is after its
              one-time fee.
            </p>
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">
            Participations ({onNote.length})
            {awaitingCount > 0
              ? ` · ${awaitingCount} awaiting funds (not on the note)`
              : ""}
          </CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-5">
          {detail.participations.length === 0 ? (
            <p className="text-sm text-muted-foreground">No participations.</p>
          ) : (
            entityGroups.map((group) => (
              <div key={group.key} className="flex flex-col gap-2">
                <div className="flex items-baseline justify-between gap-4 border-b pb-1">
                  <h3 className="text-sm font-semibold">{group.name}</h3>
                  <p className="text-xs text-muted-foreground">
                    {formatCurrency(group.invested)}
                    {group.monthly > 0
                      ? group.hasFirstPayment
                        ? ` · ${formatCurrency(group.firstMonth)} first month, then ${formatCurrency(group.monthly)}/mo`
                        : ` · ${formatCurrency(group.monthly)}/mo`
                      : ""}
                  </p>
                </div>
                {group.rows.map((row) => {
                  const label = row.funding_cleared
                    ? "Cleared"
                    : row.funding_deposited
                      ? "Deposited"
                      : row.funding_received
                        ? "Received"
                        : "Awaiting funding";
                  return (
                    <Link
                      key={row.id}
                      href={`/admin/participations/${row.id}`}
                      className="flex items-center justify-between gap-4 rounded-md border px-3 py-2 text-sm transition-colors hover:bg-muted/40"
                    >
                      <div>
                        <p className="font-medium">
                          {row.note
                            ? formatNoteLabel(row.note.note_id, row.note.title)
                            : "—"}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {formatCurrency(row.invested_amount)} · {label} ·{" "}
                          {row.funding_cleared
                            ? row.status
                            : "Not on the note until funds clear"}
                          {row.range_label ? ` · ${row.range_label}` : ""}
                          {row.starting_balance !== null
                            ? ` · starting balance ${formatCurrency(row.starting_balance)}`
                            : ""}
                          {row.monthly_payment !== null
                            ? row.first_payment
                              ? ` · ${formatCurrency(row.first_payment.amount)} first payment (${formatDate(row.first_payment.date)}, after one-time fee), then ${formatCurrency(row.monthly_payment)}/mo`
                              : ` · ${formatCurrency(row.monthly_payment)}/mo`
                            : ""}
                        </p>
                      </div>
                    </Link>
                  );
                })}
              </div>
            ))
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">
            Beneficiaries ({detail.beneficiaries.length})
          </CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-6">
          {detail.beneficiaries.length === 0 ? (
            <p className="text-sm text-muted-foreground">No beneficiaries.</p>
          ) : (
            orderedBenGroups.map((group) => (
              <div key={group.key} className="flex flex-col gap-3">
                <h3 className="flex items-center gap-2 text-sm font-semibold">
                  {group.name}
                  {group.isPrimary ? (
                    <span className="rounded-full border border-primary/40 bg-primary/10 px-2 py-0.5 text-xs font-normal text-primary">
                      Primary entity
                    </span>
                  ) : null}
                </h3>
                <BeneficiaryClass
                  label="Primary"
                  total={group.primary.total}
                  rows={group.primary.rows}
                />
                {group.contingent.rows.length > 0 ? (
                  <BeneficiaryClass
                    label="Contingent"
                    total={group.contingent.total}
                    rows={group.contingent.rows}
                  />
                ) : null}
              </div>
            ))
          )}
        </CardContent>
      </Card>

      <ReferralsPanel userId={p.id} referralCode={referralCode} />

      <ChangeLoginEmail userId={p.id} currentEmail={p.email} />

      <RoleChange
        userId={p.id}
        currentRole={p.role}
        isSelf={isSelf}
        isLastAdmin={isLastAdmin}
      />

      <DeleteUser
        userId={p.id}
        userLabel={
          [p.first_name, p.last_name].filter(Boolean).join(" ") ||
          p.email ||
          "this user"
        }
        isSelf={isSelf}
        isLastAdmin={isLastAdmin}
        participationCount={participationCount}
      />
    </div>
  );
}

// One beneficiary class (Primary or Contingent) within an entity, with its own
// 100% total — shown red when it doesn't add up.
function BeneficiaryClass({
  label,
  total,
  rows,
}: {
  label: string;
  total: number;
  rows: UserDetail["beneficiaries"];
}) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-baseline justify-between gap-4 border-b pb-1">
        <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
          {label}
        </p>
        <p
          className={
            Math.round(total) === 100
              ? "text-xs text-muted-foreground"
              : "text-xs text-destructive"
          }
        >
          {total}%
        </p>
      </div>
      {rows.map((b) => (
        <div
          key={b.id}
          className="flex items-center justify-between gap-4 rounded-md border px-3 py-2 text-sm"
        >
          <div>
            <p className="font-medium">{b.name}</p>
            <p className="text-xs text-muted-foreground">{b.relation}</p>
          </div>
          <span className="rounded-full border px-2 py-0.5 text-xs">
            {b.percentage}%
          </span>
        </div>
      ))}
    </div>
  );
}

function Field({
  label,
  value,
  className,
}: {
  label: string;
  value: string;
  className?: string;
}) {
  return (
    <div className={className}>
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-sm font-medium">{value}</p>
    </div>
  );
}
