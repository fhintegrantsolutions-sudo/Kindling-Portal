import "server-only";

import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { requireAdmin, requireParticipationsAccess } from "@/lib/dal";
import { noteFirstPaymentFees } from "@/lib/notes/schedule";
import {
  describePaymentRange,
  isPaymentInRange,
  isTransferredIn,
  isTransferredOut,
  paymentRangeOf,
  positionStartingBalanceForTerms,
} from "@/lib/notes/position-range";

// Every exported reader checks the caller's role itself: requireAdmin(), or
// requireParticipationsAccess() for the data the scoped participations_admin
// role may see. Layouts are not an authorization boundary (an RSC request can
// render a page segment without its parent layouts), so don't drop these.

// Note statuses that count as active (funded, paying lenders).
const ACTIVE_NOTE_STATUSES = ["Funded", "Active"];

export type AdminStats = {
  // Leads
  pendingAccessRequests: number;
  awaitingLeadSubmission: number;
  convertedLeads: number;
  // Participations funding pipeline
  participationsAwaitingFunding: number;
  participationsReceived: number;
  participationsDeposited: number;
  participationsCleared: number;
  // Portfolio
  totalUsers: number;
  activeParticipations: number;
  totalInvested: number;
  activeNotes: number;
  activeNotesPublic: number;
  activeNotesPrivate: number;
};

// Count of unique lenders by US state for the admin geography heat map.
// Normalizes state to its uppercase 2-letter code; rows without a state are
// dropped (so only mappable lenders get plotted).
export type StateUserCount = {
  state: string; // uppercase 2-letter code, e.g. "TX"
  count: number;
};

export async function getUsersByState(): Promise<StateUserCount[]> {
  await requireAdmin();
  const supabase = await createClient();

  // Only count users who have at least one cleared participation on a live note
  // (Open or Funded) — admins/lenders without any active position don't
  // represent capital deployed and shouldn't show on the heat map.
  const { data: activeParts } = await supabase
    .from("participations")
    .select(
      "user_id, first_payment_number, last_payment_number, note:notes!inner(status)",
    )
    .eq("funding_cleared", true)
    .in("note.status", ["Open", "Funded"]);

  // A position transferred out to another lender is no longer deployed.
  const activeUserIds = new Set(
    ((activeParts ?? []) as Array<{
      user_id: string | null;
      first_payment_number: number | null;
      last_payment_number: number | null;
    }>)
      .filter((p) => !isTransferredOut(paymentRangeOf(p)))
      .map((p) => p.user_id)
      .filter(Boolean) as string[],
  );
  if (activeUserIds.size === 0) return [];

  // The mailing address lives on the investor entity, not the login. This is a
  // user-context count (unique lenders), so we read each login's PRIMARY entity.
  const { data } = await supabase
    .from("investor_entities")
    .select("owner_user_id, address_state")
    .in("owner_user_id", Array.from(activeUserIds))
    .eq("is_primary", true)
    .not("address_state", "is", null);

  const counts = new Map<string, number>();
  for (const row of (data ?? []) as Array<{ address_state: string | null }>) {
    const raw = (row.address_state ?? "").trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(raw)) continue;
    counts.set(raw, (counts.get(raw) ?? 0) + 1);
  }
  return Array.from(counts, ([state, count]) => ({ state, count })).sort(
    (a, b) => b.count - a.count,
  );
}

export type UpcomingNoteRow = {
  noteUuid: string;
  noteId: string;
  title: string;
  status: string;
  fundingStart: string;
  fundingEnd: string | null;
  rate: number | null;
  termMonths: number | null;
  isPrivate: boolean;
  participations: number;
  // "Interested" stage (from 30 days before funding opens).
  interestOpensOn: string;
  interested: number;
  interestedTotal: number;
};

// Notes whose funding window hasn't opened yet (funding_start_date in the
// future), not archived and not cancelled/completed — soonest first.
export async function getUpcomingNotes(): Promise<UpcomingNoteRow[]> {
  await requireAdmin();
  const supabase = await createClient();
  const today = new Date().toISOString().slice(0, 10);
  const { data } = await supabase
    .from("notes")
    .select(
      "id, note_id, title, status, funding_start_date, funding_end_date, rate, term_months, is_private, participations(count)",
    )
    .is("funding_archived_at", null)
    .gt("funding_start_date", today)
    .not("status", "in", "(Cancelled,Completed,Defaulted)")
    .order("funding_start_date", { ascending: true });
  const rows = (data ?? []) as unknown as Array<{
    id: string;
    note_id: string;
    title: string | null;
    status: string;
    funding_start_date: string;
    funding_end_date: string | null;
    rate: string | number | null;
    term_months: number | null;
    is_private: boolean;
    participations: Array<{ count: number }>;
  }>;
  const interestByNote = new Map<string, { n: number; total: number }>();
  if (rows.length > 0) {
    const { data: ints } = await supabase
      .from("note_interests")
      .select("note_id, estimated_amount")
      .in(
        "note_id",
        rows.map((r) => r.id),
      );
    for (const i of (ints ?? []) as Array<{
      note_id: string;
      estimated_amount: string | number | null;
    }>) {
      const cur = interestByNote.get(i.note_id) ?? { n: 0, total: 0 };
      cur.n += 1;
      cur.total += Number(i.estimated_amount ?? 0);
      interestByNote.set(i.note_id, cur);
    }
  }
  const { interestOpensOn } = await import("@/lib/notes/interest-window");
  return rows.map((n) => ({
    noteUuid: n.id,
    noteId: n.note_id,
    title: n.title ?? "",
    status: n.status,
    fundingStart: n.funding_start_date,
    fundingEnd: n.funding_end_date,
    rate: n.rate !== null ? Number(n.rate) : null,
    termMonths: n.term_months,
    isPrivate: n.is_private,
    participations: n.participations?.[0]?.count ?? 0,
    interestOpensOn: interestOpensOn(n.funding_start_date),
    interested: interestByNote.get(n.id)?.n ?? 0,
    interestedTotal:
      Math.round((interestByNote.get(n.id)?.total ?? 0) * 100) / 100,
  }));
}

export type NoteInterestRow = {
  id: string;
  lender_name: string | null;
  lender_email: string | null;
  entity_name: string | null;
  estimated_amount: number | null;
  created_at: string;
};

// Everyone who flagged interest in a note, newest first.
export async function getNoteInterests(
  noteUuid: string,
): Promise<NoteInterestRow[]> {
  await requireAdmin();
  const supabase = await createClient();
  const { data } = await supabase
    .from("note_interests")
    .select(
      "id, user_id, estimated_amount, created_at, entity:investor_entities ( display_name )",
    )
    .eq("note_id", noteUuid)
    .order("created_at", { ascending: false });
  const rows = (data ?? []) as unknown as Array<{
    id: string;
    user_id: string;
    estimated_amount: string | number | null;
    created_at: string;
    entity: { display_name: string } | null;
  }>;
  const ids = Array.from(new Set(rows.map((r) => r.user_id)));
  const people = new Map<string, { name: string | null; email: string | null }>();
  if (ids.length > 0) {
    const { data: profs } = await supabase
      .from("profiles")
      .select("id, first_name, last_name, email")
      .in("id", ids);
    for (const p of (profs ?? []) as Array<{
      id: string;
      first_name: string | null;
      last_name: string | null;
      email: string | null;
    }>) {
      people.set(p.id, {
        name: `${p.first_name ?? ""} ${p.last_name ?? ""}`.trim() || null,
        email: p.email,
      });
    }
  }
  return rows.map((r) => ({
    id: r.id,
    lender_name: people.get(r.user_id)?.name ?? null,
    lender_email: people.get(r.user_id)?.email ?? null,
    entity_name: r.entity?.display_name ?? null,
    estimated_amount:
      r.estimated_amount !== null ? Number(r.estimated_amount) : null,
    created_at: r.created_at,
  }));
}

export type NoteParticipationRow = {
  noteUuid: string;
  noteId: string;
  status: string;
  awaiting: number;
  received: number;
  deposited: number;
  cleared: number;
  total: number;
  clearedInvested: number;
};

// Funding-stage breakdown for the LATEST note currently being funded — the most
// recent note whose funding has started (window opened), hasn't been archived,
// and is either Open for funding or has participations to track. Skips empty
// notes (e.g. a Funded sub-note with no participations). Cleared invested =
// actual money in. Returns null if there's no such note.
export async function getLatestNoteParticipations(): Promise<NoteParticipationRow | null> {
  await requireAdmin();
  const supabase = await createClient();
  const today = new Date().toISOString().slice(0, 10);
  const { data: candidates } = await supabase
    .from("notes")
    .select("id, note_id, status, participations(count)")
    .is("funding_archived_at", null)
    .or(`funding_start_date.is.null,funding_start_date.lte.${today}`)
    .order("note_id", { ascending: false });
  const note = (
    (candidates ?? []) as unknown as Array<{
      id: string;
      note_id: string;
      status: string;
      participations: Array<{ count: number }>;
    }>
  ).find(
    (n) => n.status === "Open" || (n.participations?.[0]?.count ?? 0) > 0,
  );
  if (!note) return null;

  const { data: parts } = await supabase
    .from("participations")
    .select("invested_amount, funding_received, funding_deposited, funding_cleared")
    .eq("note_id", note.id);

  const row: NoteParticipationRow = {
    noteUuid: note.id,
    noteId: note.note_id,
    status: note.status,
    awaiting: 0,
    received: 0,
    deposited: 0,
    cleared: 0,
    total: 0,
    clearedInvested: 0,
  };
  for (const p of parts ?? []) {
    row.total += 1;
    if (p.funding_cleared) {
      row.cleared += 1;
      row.clearedInvested += Number(p.invested_amount ?? 0);
    } else if (p.funding_deposited) {
      row.deposited += 1;
    } else if (p.funding_received) {
      row.received += 1;
    } else {
      row.awaiting += 1;
    }
  }
  return row;
}

export async function getAdminStats(): Promise<AdminStats> {
  await requireAdmin();
  const supabase = await createClient();

  const [
    pendingAR,
    awaitingLead,
    convertedAR,
    awaitingFunding,
    received,
    deposited,
    cleared,
    totalUsers,
    activeParts,
    allActive,
    activeNotes,
    activeNotesPublic,
    activeNotesPrivate,
  ] = await Promise.all([
    // Leads
    supabase
      .from("access_requests")
      .select("*", { count: "exact", head: true })
      .eq("status", "pending")
      .is("archived_at", null),
    // Approved lead with a setup token, lead hasn't submitted yet
    supabase
      .from("access_requests")
      .select("*", { count: "exact", head: true })
      .eq("status", "approved")
      .is("archived_at", null),
    supabase
      .from("access_requests")
      .select("*", { count: "exact", head: true })
      .eq("status", "converted")
      .is("archived_at", null),
    // Participations by funding stage
    supabase
      .from("participations")
      .select("*, notes!inner(funding_archived_at)", { count: "exact", head: true })
      .eq("funding_received", false)
      .is("notes.funding_archived_at", null),
    supabase
      .from("participations")
      .select("*, notes!inner(funding_archived_at)", { count: "exact", head: true })
      .eq("funding_received", true)
      .eq("funding_deposited", false)
      .eq("funding_cleared", false)
      .is("notes.funding_archived_at", null),
    supabase
      .from("participations")
      .select("*, notes!inner(funding_archived_at)", { count: "exact", head: true })
      .eq("funding_deposited", true)
      .eq("funding_cleared", false)
      .is("notes.funding_archived_at", null),
    supabase
      .from("participations")
      .select("*, notes!inner(funding_archived_at)", { count: "exact", head: true })
      .eq("funding_cleared", true)
      .is("notes.funding_archived_at", null),
    // Portfolio. Exclude merged/banned logins so this matches the users list
    // (which hides them) — otherwise the stat over-counts absorbed duplicates.
    supabase
      .from("profiles")
      .select("*", { count: "exact", head: true })
      .is("merged_into", null),
    // "Active" participations = the row is Active AND the lender's funding
    // has cleared — un-cleared rows are still in the funding workflow, not
    // actually deployed capital.
    supabase
      .from("participations")
      .select("*", { count: "exact", head: true })
      .eq("status", "Active")
      .eq("funding_cleared", true)
      // Transferred-out positions (status should already be "Transferred")
      // are held by the incoming lender now — never count both.
      .is("last_payment_number", null),
    supabase
      .from("participations")
      .select("invested_amount")
      .eq("status", "Active")
      .eq("funding_cleared", true)
      .is("last_payment_number", null),
    // Active notes = funded and being serviced. The lifecycle status for that
    // is "Funded" (older notes may still say "Active").
    supabase
      .from("notes")
      .select("*", { count: "exact", head: true })
      .in("status", ACTIVE_NOTE_STATUSES),
    supabase
      .from("notes")
      .select("*", { count: "exact", head: true })
      .in("status", ACTIVE_NOTE_STATUSES)
      .eq("is_private", false),
    supabase
      .from("notes")
      .select("*", { count: "exact", head: true })
      .in("status", ACTIVE_NOTE_STATUSES)
      .eq("is_private", true),
  ]);

  const totalInvested = (allActive.data ?? []).reduce(
    (sum, row) => sum + Number(row.invested_amount ?? 0),
    0,
  );

  return {
    pendingAccessRequests: pendingAR.count ?? 0,
    awaitingLeadSubmission: awaitingLead.count ?? 0,
    convertedLeads: convertedAR.count ?? 0,
    participationsAwaitingFunding: awaitingFunding.count ?? 0,
    participationsReceived: received.count ?? 0,
    participationsDeposited: deposited.count ?? 0,
    participationsCleared: cleared.count ?? 0,
    totalUsers: totalUsers.count ?? 0,
    activeParticipations: activeParts.count ?? 0,
    totalInvested,
    activeNotes: activeNotes.count ?? 0,
    activeNotesPublic: activeNotesPublic.count ?? 0,
    activeNotesPrivate: activeNotesPrivate.count ?? 0,
  };
}

export type RegistrationListItem = {
  id: string;
  status: "pending" | "approved" | "rejected" | "converted";
  first_name: string;
  last_name: string;
  email: string;
  investment_amount: string;
  created_at: string;
  note: { note_id: string; title: string } | null;
};

export async function getRegistrations() {
  await requireAdmin();
  const supabase = await createClient();
  const { data } = await supabase
    .from("note_registrations")
    .select(
      `
      id, status, first_name, last_name, email,
      investment_amount, created_at,
      note:notes ( note_id, title )
      `,
    )
    .order("created_at", { ascending: false });
  return (data ?? []) as unknown as RegistrationListItem[];
}

export type RegistrationDetail = {
  id: string;
  status: "pending" | "approved" | "rejected" | "converted";
  user_id: string | null;
  first_name: string;
  last_name: string;
  phone: string;
  email: string;
  entity_type: string;
  name_for_agreement: string;
  mailing_address: string | null;
  city: string | null;
  state: string | null;
  zip_code: string | null;
  investment_amount: string;
  acknowledge_lender: boolean;
  created_at: string;
  note: {
    id: string;
    note_id: string;
    title: string;
    principal: string;
    rate: string;
    term_months: number;
  } | null;
};

export type AdminParticipationListItem = {
  id: string;
  user_id: string | null;
  access_request_id: string | null;
  invested_amount: string;
  status: string;
  funding_received: boolean;
  funding_deposited: boolean;
  funding_cleared: boolean;
  funding_type: string | null;
  created_at: string;
  // Payment range (src/lib/notes/position-range.ts).
  first_payment_number: number;
  last_payment_number: number | null;
  note: {
    note_id: string;
    title: string;
    funding_archived_at: string | null;
    term_months: number | null;
  } | null;
  lender_name: string | null;
  lender_email: string | null;
  business_name: string | null;
  is_prospect: boolean;
};

export async function getParticipations(filter?: {
  fundingState?: "awaiting_funding" | "received" | "deposited" | "cleared" | "awaiting_invite";
}) {
  await requireParticipationsAccess();
  const supabase = await createClient();
  let q = supabase
    .from("participations")
    .select(
      `
      id, user_id, access_request_id, invested_amount, status,
      funding_received, funding_deposited, funding_cleared,
      funding_type, created_at, first_payment_number, last_payment_number,
      note:notes ( note_id, title, funding_archived_at, term_months ),
      entity:investor_entities ( business_name )
      `,
    )
    .order("created_at", { ascending: false });

  switch (filter?.fundingState) {
    case "awaiting_funding":
      q = q.eq("funding_received", false);
      break;
    case "received":
      q = q.eq("funding_received", true).eq("funding_deposited", false);
      break;
    case "deposited":
      q = q.eq("funding_deposited", true).eq("funding_cleared", false);
      break;
    case "cleared":
      q = q.eq("funding_cleared", true);
      break;
    case "awaiting_invite":
      q = q.eq("funding_cleared", true).is("user_id", null);
      break;
  }

  const { data } = await q;
  // business_name now comes from the entity that holds the position (the
  // participation's entity_id), not from the login's profile. Leads that were
  // never converted have entity_id NULL and, exactly as before, show no
  // business name in this list.
  const rows = (data ?? []) as unknown as Array<
    Omit<
      AdminParticipationListItem,
      "lender_name" | "lender_email" | "business_name" | "is_prospect"
    > & { entity: { business_name: string | null } | null }
  >;
  if (rows.length === 0) return [];

  const userIds = Array.from(
    new Set(rows.map((r) => r.user_id).filter(Boolean) as string[]),
  );
  const arIds = Array.from(
    new Set(
      rows
        .filter((r) => r.user_id === null)
        .map((r) => r.access_request_id)
        .filter(Boolean) as string[],
    ),
  );

  // Name + email stay login-level (profiles) — those columns aren't moving.
  const profileMap = new Map<
    string,
    { name: string | null; email: string | null }
  >();
  if (userIds.length > 0) {
    const { data: profiles } = await supabase
      .from("profiles")
      .select("id, first_name, last_name, email")
      .in("id", userIds);
    for (const p of (profiles ?? []) as Array<{
      id: string;
      first_name: string | null;
      last_name: string | null;
      email: string | null;
    }>) {
      profileMap.set(p.id, {
        name:
          `${p.first_name ?? ""} ${p.last_name ?? ""}`.trim() || null,
        email: p.email,
      });
    }
  }

  const arMap = new Map<
    string,
    { name: string | null; email: string | null }
  >();
  if (arIds.length > 0) {
    const { data: ars } = await supabase
      .from("access_requests")
      .select("id, first_name, last_name, email")
      .in("id", arIds);
    for (const a of (ars ?? []) as Array<{
      id: string;
      first_name: string | null;
      last_name: string | null;
      email: string | null;
    }>) {
      arMap.set(a.id, {
        name:
          `${a.first_name ?? ""} ${a.last_name ?? ""}`.trim() || null,
        email: a.email,
      });
    }
  }

  return rows.map((r) => {
    const { entity, ...rest } = r;
    let lenderName: string | null = null;
    let lenderEmail: string | null = null;
    let isProspect = false;
    if (r.user_id) {
      const p = profileMap.get(r.user_id);
      lenderName = p?.name ?? null;
      lenderEmail = p?.email ?? null;
    } else if (r.access_request_id) {
      const a = arMap.get(r.access_request_id);
      lenderName = a?.name ?? null;
      lenderEmail = a?.email ?? null;
      isProspect = true;
    }
    return {
      ...rest,
      lender_name: lenderName,
      lender_email: lenderEmail,
      business_name: entity?.business_name ?? null,
      is_prospect: isProspect,
    };
  });
}

export type AdminParticipationDetail = {
  id: string;
  user_id: string | null;
  access_request_id: string | null;
  invested_amount: string;
  submitted_amount: string | null;
  status: string;
  user_notes: string | null;
  funding_received: boolean;
  funding_deposited: boolean;
  funding_cleared: boolean;
  funding_type: "wire" | "check" | "ach" | "other" | null;
  funding_investment_amount: string | null;
  funding_check_number: string | null;
  funding_wire_reference_number: string | null;
  funding_check_image_url: string | null;
  funding_received_date: string | null;
  funding_deposited_date: string | null;
  funding_cleared_date: string | null;
  funding_notes: string | null;
  funding_other_type_description: string | null;
  created_at: string;
  note: {
    id: string;
    note_id: string;
    title: string;
    principal: string;
    rate: string;
    term_months: number;
  } | null;
  // For returning lenders (user_id set): name + email from profiles
  // For new leads (user_id null, access_request_id set): name + email + phone
  // from the linked access_request
  lender: {
    name: string | null;
    email: string | null;
    phone: string | null;
    isProspect: boolean;
  } | null;
};

export async function getParticipationById(id: string) {
  await requireParticipationsAccess();
  const supabase = await createClient();
  const { data: p } = await supabase
    .from("participations")
    .select("*, note:notes ( id, note_id, title, principal, rate, term_months )")
    .eq("id", id)
    .maybeSingle();
  if (!p) return null;

  const row = p as {
    user_id: string | null;
    access_request_id: string | null;
  };

  let lender: AdminParticipationDetail["lender"] = null;
  if (row.user_id) {
    const { data: profile } = await supabase
      .from("profiles")
      .select("first_name, last_name, email, phone")
      .eq("id", row.user_id)
      .maybeSingle();
    if (profile) {
      const fn = (profile.first_name as string | null) ?? "";
      const ln = (profile.last_name as string | null) ?? "";
      const fullName = `${fn} ${ln}`.trim();
      lender = {
        name: fullName || null,
        email: (profile.email as string | null) ?? null,
        phone: (profile.phone as string | null) ?? null,
        isProspect: false,
      };
    }
  } else if (row.access_request_id) {
    const { data: ar } = await supabase
      .from("access_requests")
      .select("first_name, last_name, email, phone")
      .eq("id", row.access_request_id)
      .maybeSingle();
    if (ar) {
      const fn = (ar.first_name as string | null) ?? "";
      const ln = (ar.last_name as string | null) ?? "";
      const fullName = `${fn} ${ln}`.trim();
      lender = {
        name: fullName || null,
        email: (ar.email as string | null) ?? null,
        phone: (ar.phone as string | null) ?? null,
        isProspect: true,
      };
    }
  }

  return {
    ...(p as object),
    lender,
  } as unknown as AdminParticipationDetail;
}

export async function getRegistrationById(
  id: string,
): Promise<RegistrationDetail | null> {
  await requireAdmin();
  const supabase = await createClient();
  const { data } = await supabase
    .from("note_registrations")
    .select("*")
    .eq("id", id)
    .maybeSingle();
  if (!data) return null;

  let note: RegistrationDetail["note"] = null;
  const row = data as { note_id: string };
  if (row.note_id) {
    const { data: noteRow } = await supabase
      .from("notes")
      .select("id, note_id, title, principal, rate, term_months")
      .eq("id", row.note_id)
      .maybeSingle();
    if (noteRow) {
      note = noteRow as RegistrationDetail["note"];
    }
  }

  return { ...(data as object), note } as unknown as RegistrationDetail;
}

export type UserListItem = {
  id: string;
  email: string;
  first_name: string | null;
  last_name: string | null;
  role: "admin" | "lender";
  is_referral_partner: boolean;
  created_at: string;
  /** How many investor entities this login owns. */
  entity_count: number;
  /** Entity display names, primary first. */
  entity_names: string[];
  /** Participations across every entity this login owns. */
  position_count: number;
};

type EntityStats = {
  entity_count: number;
  entity_names: string[];
  position_count: number;
};

/**
 * Entity counts / names / position counts keyed by owner user id.
 *
 * There is no FK between `profiles` and `investor_entities` (the FK points at
 * auth.users), so PostgREST cannot embed them — fetch separately, join in JS.
 */
async function getEntityStatsByOwner(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userIds: string[],
): Promise<Map<string, EntityStats>> {
  const stats = new Map<string, EntityStats>();
  if (userIds.length === 0) return stats;

  const { data: ents } = await supabase
    .from("investor_entities")
    .select("id, display_name, owner_user_id, is_primary")
    .in("owner_user_id", userIds)
    // Primary first, then alphabetical — the order the chips render in.
    .order("is_primary", { ascending: false })
    .order("display_name", { ascending: true });
  const rows = (ents ?? []) as Array<{
    id: string;
    display_name: string;
    owner_user_id: string;
    is_primary: boolean;
  }>;
  if (rows.length === 0) return stats;

  // Positions = funds cleared only (a lender is on a note only once cleared).
  const { data: parts } = await supabase
    .from("participations")
    .select("entity_id")
    .eq("funding_cleared", true)
    .in(
      "entity_id",
      rows.map((r) => r.id),
    );
  const positionsByEntity = new Map<string, number>();
  for (const p of (parts ?? []) as Array<{ entity_id: string | null }>) {
    if (!p.entity_id) continue;
    positionsByEntity.set(
      p.entity_id,
      (positionsByEntity.get(p.entity_id) ?? 0) + 1,
    );
  }

  for (const r of rows) {
    const cur = stats.get(r.owner_user_id) ?? {
      entity_count: 0,
      entity_names: [],
      position_count: 0,
    };
    cur.entity_count += 1;
    cur.entity_names.push(r.display_name);
    cur.position_count += positionsByEntity.get(r.id) ?? 0;
    stats.set(r.owner_user_id, cur);
  }
  return stats;
}

export type UserCounts = {
  all: number;
  admins: number;
  lenders: number;
  // Distinct people who hold at least one participation, regardless of role —
  // the true lender count. Exceeds the role='lender' count because some admins
  // are also lenders (role is single-valued).
  byPosition: number;
  adminLenders: number;
};

export async function getUserCounts(): Promise<UserCounts> {
  await requireAdmin();
  const supabase = await createClient();
  const { data: profs } = await supabase
    .from("profiles")
    .select("id, role")
    .is("merged_into", null);
  const rows = (profs ?? []) as Array<{ id: string; role: string }>;
  const roleById = new Map(rows.map((r) => [r.id, r.role]));

  // Only cleared positions make someone a lender.
  const { data: parts } = await supabase
    .from("participations")
    .select("user_id")
    .eq("funding_cleared", true);
  const withPosition = new Set(
    (parts ?? [])
      .map((p) => (p as { user_id: string | null }).user_id)
      .filter((id): id is string => Boolean(id) && roleById.has(id!)),
  );

  return {
    all: rows.length,
    admins: rows.filter((r) => r.role === "admin").length,
    lenders: rows.filter((r) => r.role === "lender").length,
    byPosition: withPosition.size,
    adminLenders: [...withPosition].filter(
      (id) => roleById.get(id) !== "lender",
    ).length,
  };
}

/**
 * Logins that are deactivated: their auth user is banned (banned_until in the
 * future), as done when a lender's position is transferred away or a login is
 * merged. Ban status lives only in Supabase Auth, so this reads it with the
 * service-role client.
 */
export async function getDeactivatedUserIds(): Promise<Set<string>> {
  await requireAdmin();
  const admin = createAdminClient();
  const now = Date.now();
  const ids = new Set<string>();
  for (let page = 1; ; page++) {
    const { data, error } = await admin.auth.admin.listUsers({
      page,
      perPage: 1000,
    });
    if (error || !data) break;
    for (const u of data.users) {
      if (u.banned_until && Date.parse(u.banned_until) > now) ids.add(u.id);
    }
    if (data.users.length < 1000) break;
  }
  return ids;
}

export async function getUsers(filter?: {
  role?: "admin" | "lender";
  q?: string;
}): Promise<UserListItem[]> {
  await requireAdmin();
  const supabase = await createClient();
  let q = supabase
    .from("profiles")
    .select(
      "id, email, first_name, last_name, role, is_referral_partner, created_at",
    )
    // Hide logins that were merged away — they're banned and own no entities.
    .is("merged_into", null)
    // Sort by first_name (nulls last so unfilled profiles drop to the end);
    // last_name and email are tie-breakers.
    .order("first_name", { ascending: true, nullsFirst: false })
    .order("last_name", { ascending: true, nullsFirst: false })
    .order("email", { ascending: true });
  if (filter?.role) q = q.eq("role", filter.role);
  if (filter?.q) {
    const term = filter.q.replace(/[%_]/g, "");
    q = q.or(
      `first_name.ilike.%${term}%,last_name.ilike.%${term}%,email.ilike.%${term}%`,
    );
  }
  const { data } = await q;
  const profiles = (data ?? []) as Omit<
    UserListItem,
    "entity_count" | "entity_names" | "position_count"
  >[];

  const stats = await getEntityStatsByOwner(
    supabase,
    profiles.map((p) => p.id),
  );
  return profiles.map((p) => ({
    ...p,
    entity_count: stats.get(p.id)?.entity_count ?? 0,
    entity_names: stats.get(p.id)?.entity_names ?? [],
    position_count: stats.get(p.id)?.position_count ?? 0,
  }));
}

export type DuplicateGroup = {
  name: string;
  logins: Array<{
    id: string;
    email: string | null;
    entity_count: number;
    position_count: number;
    created_at: string;
  }>;
};

/**
 * Logins that share a first+last name (case-insensitive, trimmed).
 *
 * A name match is a HINT, not a judgement — two different people can share a
 * name. The UI must present these as candidates to review, never as confirmed
 * duplicates. Blank names are skipped; only groups of 2+ are returned.
 */
export async function getPossibleDuplicateLogins(): Promise<DuplicateGroup[]> {
  await requireAdmin();
  const supabase = await createClient();
  const { data } = await supabase
    .from("profiles")
    .select("id, email, first_name, last_name, created_at");
  const profiles = (data ?? []) as Array<{
    id: string;
    email: string | null;
    first_name: string | null;
    last_name: string | null;
    created_at: string;
  }>;

  const groups = new Map<
    string,
    { name: string; ids: typeof profiles }
  >();
  for (const p of profiles) {
    const name = `${(p.first_name ?? "").trim()} ${(p.last_name ?? "").trim()}`
      .replace(/\s+/g, " ")
      .trim();
    if (!name) continue;
    const key = name.toLowerCase();
    const g = groups.get(key) ?? { name, ids: [] };
    g.ids.push(p);
    groups.set(key, g);
  }

  const dupes = [...groups.values()].filter((g) => g.ids.length >= 2);
  if (dupes.length === 0) return [];

  const stats = await getEntityStatsByOwner(
    supabase,
    dupes.flatMap((g) => g.ids.map((p) => p.id)),
  );

  return dupes
    .map((g) => ({
      name: g.name,
      logins: g.ids
        // Oldest login first — the likeliest survivor in a merge.
        .slice()
        .sort((a, b) => a.created_at.localeCompare(b.created_at))
        .map((p) => ({
          id: p.id,
          email: p.email,
          entity_count: stats.get(p.id)?.entity_count ?? 0,
          position_count: stats.get(p.id)?.position_count ?? 0,
          created_at: p.created_at,
        }))
        // Drop logins that own zero entities — a merged-away (banned) login has
        // already had its entities re-parented, so it's not a live duplicate.
        .filter((l) => l.entity_count > 0),
    }))
    // Only a real duplicate if 2+ live logins still share the name.
    .filter((g) => g.logins.length >= 2)
    .sort((a, b) => a.name.localeCompare(b.name));
}

export type UserProfile = {
  id: string;
  email: string;
  first_name: string | null;
  last_name: string | null;
  role: "admin" | "lender";
  phone: string | null;
  address_street: string | null;
  address_city: string | null;
  address_state: string | null;
  address_zip: string | null;
  entity_type: string | null;
  loan_agreement_title: string | null;
  created_at: string;
  updated_at: string;
};

export type UserParticipationRow = {
  id: string;
  invested_amount: string;
  status: string;
  funding_received: boolean;
  funding_deposited: boolean;
  funding_cleared: boolean;
  note: { note_id: string; title: string } | null;
  // The investor entity this participation belongs to. A single login can own
  // several legally-separate entities, so the detail page groups by this.
  entity: { id: string; display_name: string } | null;
  // Monthly payment the lender is expected to receive on this
  // participation: their pro-rata share of the note's monthly payment.
  // null when the note doesn't have enough info to compute one (missing
  // principal/rate/term, or when the lender's funding hasn't cleared).
  monthly_payment: number | null;
  // Until the note's first payment date, the first payment is reduced by the
  // lender's one-time fee share. null once that date has passed or no fee.
  first_payment: { amount: number; date: string } | null;
  // Payment range annotation (e.g. "Transferred after #9") when the position
  // doesn't cover the whole note, and whether it was transferred out (then it
  // carries no monthly payment and is left out of the user's totals).
  range_label: string | null;
  transferred_out: boolean;
  // For a position transferred in mid-note: its starting balance. null otherwise.
  starting_balance: number | null;
};

export type UserBeneficiary = {
  id: string;
  name: string;
  relation: string;
  type: string;
  percentage: number;
  // Beneficiary designations are per-entity, each with its own 100% total, so
  // the detail page groups by this.
  entity: { id: string; display_name: string } | null;
};

export type UserDetail = {
  profile: UserProfile;
  participations: UserParticipationRow[];
  beneficiaries: UserBeneficiary[];
};

export async function getUserById(userId: string): Promise<UserDetail | null> {
  await requireAdmin();
  const supabase = await createClient();

  const [profileRes, entityRes, partsRes, bensRes] = await Promise.all([
    supabase.from("profiles").select("*").eq("id", userId).maybeSingle(),
    // Entity identity (type / agreement title / mailing address) lives on the
    // investor entity now. This is a user-context view, so read the PRIMARY one.
    supabase
      .from("investor_entities")
      .select(
        "entity_type, loan_agreement_title, address_street, address_city, address_state, address_zip",
      )
      .eq("owner_user_id", userId)
      .eq("is_primary", true)
      .maybeSingle(),
    supabase
      .from("participations")
      .select(
        `id, note_id, invested_amount, status,
         funding_received, funding_deposited, funding_cleared,
         first_payment_number, last_payment_number,
         entity:investor_entities ( id, display_name ),
         note:notes ( id, note_id, title, principal, rate, term_months,
                      interest_type, first_payment_date, fee, cospark_fee )`,
      )
      .eq("user_id", userId)
      .order("created_at", { ascending: false }),
    supabase
      .from("beneficiaries")
      .select(
        "id, name, relation, type, percentage, entity:investor_entities ( id, display_name )",
      )
      .eq("user_id", userId)
      .order("type", { ascending: true })
      .order("created_at", { ascending: true }),
  ]);

  if (!profileRes.data) return null;

  const rawParts = (partsRes.data ?? []) as unknown as Array<{
    id: string;
    note_id: string;
    invested_amount: string;
    status: string;
    funding_received: boolean;
    funding_deposited: boolean;
    funding_cleared: boolean;
    first_payment_number: number | null;
    last_payment_number: number | null;
    entity: { id: string; display_name: string } | null;
    note: {
      id: string;
      note_id: string;
      title: string;
      principal: string | number | null;
      rate: string | number | null;
      term_months: number | null;
      interest_type: string;
      first_payment_date: string | null;
      fee: string | number | null;
      cospark_fee: string | number | null;
    } | null;
  }>;

  // Pre-fetch totals of cleared invested_amount per note so we can compute
  // each lender's pro-rata share of the note's monthly payment.
  const noteIds = Array.from(
    new Set(rawParts.map((r) => r.note_id).filter(Boolean)),
  );
  const totalsByNote = new Map<string, number>();
  if (noteIds.length > 0) {
    const { data: allParts } = await supabase
      .from("participations")
      .select(
        "note_id, invested_amount, funding_cleared, first_payment_number, last_payment_number",
      )
      .in("note_id", noteIds)
      .eq("funding_cleared", true);
    for (const p of (allParts ?? []) as Array<{
      note_id: string;
      invested_amount: string;
      first_payment_number: number | null;
      last_payment_number: number | null;
    }>) {
      // A transferred position is counted once (the incoming lender's row).
      if (isTransferredOut(paymentRangeOf(p))) continue;
      const inv = Number(p.invested_amount);
      if (!Number.isFinite(inv)) continue;
      totalsByNote.set(p.note_id, (totalsByNote.get(p.note_id) ?? 0) + inv);
    }
  }

  const { computeMonthlyPayment, lenderFeeShare } = await import(
    "@/lib/notes/schedule"
  );
  // US Pacific, matching when lenders see a payment flip to Received.
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
  }).format(new Date());

  const participations: UserParticipationRow[] = rawParts.map((r) => {
    let monthly: number | null = null;
    const n = r.note;
    const total = totalsByNote.get(r.note_id);
    const range = paymentRangeOf(r);
    const transferredOut = isTransferredOut(range);
    if (
      !transferredOut &&
      r.funding_cleared &&
      n &&
      n.principal !== null &&
      n.rate !== null &&
      n.term_months &&
      total &&
      total > 0
    ) {
      // The lender's own amortization, matching their schedule.
      monthly = computeMonthlyPayment({
        principal: Number(r.invested_amount),
        annualRatePct: Number(n.rate),
        termMonths: Number(n.term_months),
        interestType: n.interest_type,
      });
    }
    let firstPayment: UserParticipationRow["first_payment"] = null;
    if (
      monthly !== null &&
      isPaymentInRange(range, 1) &&
      n?.first_payment_date &&
      n.first_payment_date >= today
    ) {
      const feeShare = lenderFeeShare(
        noteFirstPaymentFees(n),
        Number(r.invested_amount),
        Number(n.principal),
      );
      if (feeShare > 0) {
        firstPayment = {
          amount: Math.max(0, Math.round((monthly - feeShare) * 100) / 100),
          date: n.first_payment_date,
        };
      }
    }
    return {
      id: r.id,
      invested_amount: r.invested_amount,
      status: r.status,
      funding_received: r.funding_received,
      funding_deposited: r.funding_deposited,
      funding_cleared: r.funding_cleared,
      note: n ? { note_id: n.note_id, title: n.title } : null,
      entity: r.entity
        ? { id: r.entity.id, display_name: r.entity.display_name }
        : null,
      monthly_payment: monthly,
      first_payment: firstPayment,
      range_label: describePaymentRange(range, n?.term_months ?? null),
      transferred_out: transferredOut,
      starting_balance:
        isTransferredIn(range) && n
          ? positionStartingBalanceForTerms(
              range,
              Number(r.invested_amount),
              n,
            )
          : null,
    };
  });

  const entity = (entityRes.data ?? null) as Pick<
    UserProfile,
    | "entity_type"
    | "loan_agreement_title"
    | "address_street"
    | "address_city"
    | "address_state"
    | "address_zip"
  > | null;

  return {
    profile: {
      ...(profileRes.data as object),
      entity_type: entity?.entity_type ?? null,
      loan_agreement_title: entity?.loan_agreement_title ?? null,
      address_street: entity?.address_street ?? null,
      address_city: entity?.address_city ?? null,
      address_state: entity?.address_state ?? null,
      address_zip: entity?.address_zip ?? null,
    } as UserProfile,
    participations,
    // Supabase types the embedded entity as an array; it's a to-one FK, so
    // normalize to a single object (or null).
    beneficiaries: (
      (bensRes.data ?? []) as unknown as Array<
        Omit<UserBeneficiary, "entity"> & {
          entity: { id: string; display_name: string }[] | { id: string; display_name: string } | null;
        }
      >
    ).map((b) => ({
      ...b,
      entity: Array.isArray(b.entity) ? (b.entity[0] ?? null) : b.entity,
    })),
  };
}

export type ReferralCodeListItem = {
  id: string;
  user_id: string;
  code: string;
  is_active: boolean;
  created_at: string;
  user_name: string | null;
  user_email: string;
  total_referrals: number;
  signed_up_referrals: number;
  invested_referrals: number;
  total_volume: number;
  referred_names: string[];
};

export async function getAllReferralCodes(): Promise<ReferralCodeListItem[]> {
  await requireAdmin();
  const supabase = await createClient();

  const [codesRes, statsRes, profilesRes, refsRes] = await Promise.all([
    supabase
      .from("referral_codes")
      .select("id, user_id, code, is_active, created_at")
      .order("created_at", { ascending: false }),
    supabase
      .from("referral_stats")
      .select(
        "user_id, total_referrals, signed_up_referrals, invested_referrals, total_investment_volume",
      ),
    supabase.from("profiles").select("id, first_name, last_name, email"),
    supabase
      .from("referrals")
      .select("referrer_id, referred_name, first_investment_amount")
      .order("first_investment_amount", { ascending: false, nullsFirst: false }),
  ]);

  const codes = codesRes.data ?? [];
  const statsByUser = new Map(
    (statsRes.data ?? []).map((s) => [s.user_id as string, s]),
  );
  const profilesById = new Map(
    (profilesRes.data ?? []).map((p) => [p.id as string, p]),
  );
  // Referred names per partner, ordered by amount (query is already sorted).
  const namesByReferrer = new Map<string, string[]>();
  for (const r of (refsRes.data ?? []) as Array<{
    referrer_id: string;
    referred_name: string | null;
  }>) {
    if (!namesByReferrer.has(r.referrer_id))
      namesByReferrer.set(r.referrer_id, []);
    if (r.referred_name) namesByReferrer.get(r.referrer_id)!.push(r.referred_name);
  }

  return codes.map((c) => {
    const s = statsByUser.get(c.user_id as string);
    const profile = profilesById.get(c.user_id as string);
    const fn = (profile?.first_name as string | null) ?? "";
    const ln = (profile?.last_name as string | null) ?? "";
    const userName = `${fn} ${ln}`.trim() || null;
    return {
      id: c.id as string,
      user_id: c.user_id as string,
      code: c.code as string,
      is_active: c.is_active as boolean,
      created_at: c.created_at as string,
      user_name: userName,
      user_email: (profile?.email as string) ?? "",
      total_referrals: (s?.total_referrals as number) ?? 0,
      signed_up_referrals: (s?.signed_up_referrals as number) ?? 0,
      invested_referrals: (s?.invested_referrals as number) ?? 0,
      total_volume: Number(s?.total_investment_volume ?? 0),
      referred_names: namesByReferrer.get(c.user_id as string) ?? [],
    };
  });
}

export type ReferralPartnerDetail = {
  partner: { user_id: string; name: string; email: string | null; code: string | null } | null;
  referrals: {
    referred_name: string | null;
    referred_email: string | null;
    referred_user_id: string | null;
    status: string;
    first_investment_amount: string | null;
    first_investment_date: string | null;
    created_at: string;
  }[];
  totalVolume: number;
};

// One referral partner's detail: who they referred + amounts. Powers the
// per-partner referral stats page (clicked from the referrals roster).
export async function getReferralPartnerDetail(
  userId: string,
): Promise<ReferralPartnerDetail> {
  await requireAdmin();
  const supabase = await createClient();
  const [profRes, codeRes, refsRes] = await Promise.all([
    supabase
      .from("profiles")
      .select("id, first_name, last_name, email")
      .eq("id", userId)
      .maybeSingle(),
    supabase
      .from("referral_codes")
      .select("code")
      .eq("user_id", userId)
      .maybeSingle(),
    supabase
      .from("referrals")
      .select(
        "referred_name, referred_email, referred_user_id, status, first_investment_amount, first_investment_date, created_at",
      )
      .eq("referrer_id", userId)
      .order("first_investment_amount", { ascending: false, nullsFirst: false }),
  ]);

  const prof = profRes.data as {
    id: string;
    first_name: string | null;
    last_name: string | null;
    email: string | null;
  } | null;
  const referrals = (refsRes.data ?? []) as ReferralPartnerDetail["referrals"];
  const totalVolume = referrals.reduce(
    (s, r) => s + Number(r.first_investment_amount ?? 0),
    0,
  );

  return {
    partner: prof
      ? {
          user_id: prof.id,
          name: [prof.first_name, prof.last_name].filter(Boolean).join(" ") || "—",
          email: prof.email,
          code: (codeRes.data as { code: string } | null)?.code ?? null,
        }
      : null,
    referrals,
    totalVolume,
  };
}

export type ExternalReferralPartner = {
  id: string;
  first_name: string;
  last_name: string | null;
  email: string | null;
  phone: string | null;
  business_name: string | null;
  referral_code: string;
  notes: string | null;
  converted_user_id: string | null;
  converted_at: string | null;
  created_at: string;
};

export async function getExternalReferralPartners(): Promise<
  ExternalReferralPartner[]
> {
  await requireAdmin();
  const supabase = await createClient();
  const { data } = await supabase
    .from("referral_partners")
    .select(
      "id, first_name, last_name, email, phone, business_name, referral_code, notes, converted_user_id, converted_at, created_at",
    )
    .order("created_at", { ascending: false });
  return (data ?? []) as ExternalReferralPartner[];
}

export type AdminReferralCodeForUser = {
  id: string;
  code: string;
  is_active: boolean;
  created_at: string;
  total_referrals: number;
  signed_up_referrals: number;
  invested_referrals: number;
};

export async function getReferralCodeByUserId(
  userId: string,
): Promise<AdminReferralCodeForUser | null> {
  await requireAdmin();
  const supabase = await createClient();
  const { data: code } = await supabase
    .from("referral_codes")
    .select("id, code, is_active, created_at")
    .eq("user_id", userId)
    .maybeSingle();
  if (!code) return null;

  const { data: stats } = await supabase
    .from("referral_stats")
    .select(
      "total_referrals, signed_up_referrals, invested_referrals",
    )
    .eq("user_id", userId)
    .maybeSingle();

  return {
    id: code.id as string,
    code: code.code as string,
    is_active: code.is_active as boolean,
    created_at: code.created_at as string,
    total_referrals: (stats?.total_referrals as number) ?? 0,
    signed_up_referrals: (stats?.signed_up_referrals as number) ?? 0,
    invested_referrals: (stats?.invested_referrals as number) ?? 0,
  };
}

export type AccessRequestListItem = {
  id: string;
  status: "pending" | "approved" | "rejected" | "converted";
  first_name: string;
  last_name: string;
  email: string;
  phone: string;
  investment_amount: string | null;
  is_tcc_member: boolean;
  referral_code: string | null;
  created_at: string;
  archived_at: string | null;
  message: string | null;
  setup_token: string | null;
  setup_token_expires_at: string | null;
  // Other access requests (any status, archived or not) with the same email.
  other_request_count: number;
  note: { note_id: string; title: string } | null;
};

// Archived requests only appear when `archived: true`; every status tab
// excludes them.
export async function getAccessRequests(filter?: {
  status?: "pending" | "approved" | "rejected" | "converted";
  archived?: boolean;
  // Every request, archived or not, any status (the kanban board).
  all?: boolean;
}): Promise<AccessRequestListItem[]> {
  await requireAdmin();
  const supabase = await createClient();
  let q = supabase
    .from("access_requests")
    .select(
      `
      id, status, first_name, last_name, email, phone, note_id,
      investment_amount, is_tcc_member, referral_code, created_at,
      archived_at, message, setup_token, setup_token_expires_at
      `,
    )
    .order("created_at", { ascending: false });
  if (!filter?.all) {
    if (filter?.archived) q = q.not("archived_at", "is", null);
    else q = q.is("archived_at", null);
    if (filter?.status) q = q.eq("status", filter.status);
  }
  const { data } = await q;
  const rows = (data ?? []) as Array<{
    id: string;
    status: AccessRequestListItem["status"];
    first_name: string;
    last_name: string;
    email: string;
    phone: string;
    note_id: string | null;
    investment_amount: string | null;
    is_tcc_member: boolean;
    referral_code: string | null;
    created_at: string;
    archived_at: string | null;
    message: string | null;
    setup_token: string | null;
    setup_token_expires_at: string | null;
  }>;

  const noteIds = Array.from(
    new Set(rows.map((r) => r.note_id).filter(Boolean) as string[]),
  );
  const noteMap = new Map<string, { note_id: string; title: string }>();
  if (noteIds.length > 0) {
    const { data: notes } = await supabase
      .from("notes")
      .select("id, note_id, title")
      .in("id", noteIds);
    for (const n of notes ?? []) {
      noteMap.set(n.id as string, {
        note_id: n.note_id as string,
        title: n.title as string,
      });
    }
  }

  // Count requests per email across the whole table so returning leads can be
  // flagged. Case-insensitive: older rows predate email normalization.
  const emailCounts = new Map<string, number>();
  if (rows.length > 0) {
    const { data: all } = await supabase.from("access_requests").select("email");
    for (const a of (all ?? []) as Array<{ email: string | null }>) {
      const e = (a.email ?? "").trim().toLowerCase();
      if (e) emailCounts.set(e, (emailCounts.get(e) ?? 0) + 1);
    }
  }

  return rows.map((r) => ({
    ...r,
    other_request_count: Math.max(
      0,
      (emailCounts.get(r.email.trim().toLowerCase()) ?? 1) - 1,
    ),
    note: r.note_id ? (noteMap.get(r.note_id) ?? null) : null,
  }));
}

export type RelatedAccessRequest = {
  id: string;
  status: AccessRequestListItem["status"];
  created_at: string;
  archived_at: string | null;
};

// Other access requests from the same email (case-insensitive), newest first.
export async function getRelatedAccessRequests(
  id: string,
  email: string,
): Promise<RelatedAccessRequest[]> {
  await requireAdmin();
  const trimmed = email.trim();
  if (!trimmed) return [];
  const supabase = await createClient();
  // Escape LIKE wildcards so the ilike is an exact, case-insensitive match.
  const pattern = trimmed.replace(/[\\%_]/g, (c) => `\\${c}`);
  const { data } = await supabase
    .from("access_requests")
    .select("id, status, created_at, archived_at")
    .ilike("email", pattern)
    .neq("id", id)
    .order("created_at", { ascending: false });
  return (data ?? []) as RelatedAccessRequest[];
}

export type AccessRequestDetail = {
  id: string;
  status: "pending" | "approved" | "rejected" | "converted";
  first_name: string;
  last_name: string;
  email: string;
  phone: string;
  is_tcc_member: boolean;
  message: string | null;
  referral_code: string | null;
  sms_consent: boolean;
  sms_consent_at: string | null;
  note_id: string | null;
  investment_amount: string | null;
  setup_token: string | null;
  setup_token_expires_at: string | null;
  setup_completed_at: string | null;
  created_at: string;
  archived_at: string | null;
  note: { id: string; note_id: string; title: string } | null;
};

export async function getAccessRequestById(
  id: string,
): Promise<AccessRequestDetail | null> {
  await requireAdmin();
  const supabase = await createClient();
  const { data } = await supabase
    .from("access_requests")
    .select("*")
    .eq("id", id)
    .maybeSingle();
  if (!data) return null;

  let note: AccessRequestDetail["note"] = null;
  const row = data as { note_id: string | null };
  if (row.note_id) {
    const { data: noteRow } = await supabase
      .from("notes")
      .select("id, note_id, title")
      .eq("id", row.note_id)
      .maybeSingle();
    if (noteRow) {
      note = {
        id: noteRow.id as string,
        note_id: noteRow.note_id as string,
        title: noteRow.title as string,
      };
    }
  }

  return { ...(data as object), note } as unknown as AccessRequestDetail;
}

export type NotePickerOption = {
  id: string;
  note_id: string;
  title: string;
};

export async function getNotesForPicker(): Promise<NotePickerOption[]> {
  await requireAdmin();
  const supabase = await createClient();
  const { data } = await supabase
    .from("notes")
    .select("id, note_id, title")
    .order("note_id", { ascending: false });
  return (data ?? []) as NotePickerOption[];
}

export type BorrowerPickerOption = {
  id: string;
  business_name: string;
};

export async function getBorrowersForPicker(): Promise<BorrowerPickerOption[]> {
  await requireAdmin();
  const supabase = await createClient();
  const { data } = await supabase
    .from("borrowers")
    .select("id, business_name")
    .order("business_name", { ascending: true });
  return (data ?? []) as BorrowerPickerOption[];
}

export type AdminBorrowerListItem = {
  id: string;
  business_name: string;
  first_name: string;
  last_name: string | null;
  email: string;
  phone: string;
  business_type: string | null;
  city: string | null;
  state: string | null;
  created_at: string;
};

export async function getAdminBorrowers(): Promise<AdminBorrowerListItem[]> {
  await requireAdmin();
  const supabase = await createClient();
  const { data } = await supabase
    .from("borrowers")
    .select(
      "id, business_name, first_name, last_name, email, phone, business_type, city, state, created_at",
    )
    .order("business_name", { ascending: true });
  return (data ?? []) as AdminBorrowerListItem[];
}

export type AdminBorrowerDetail = {
  id: string;
  business_name: string;
  first_name: string;
  last_name: string | null;
  email: string;
  phone: string;
  address: string | null;
  city: string | null;
  state: string | null;
  zip_code: string | null;
  tax_id: string | null;
  business_type: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
};

export async function getAdminBorrowerById(
  id: string,
): Promise<AdminBorrowerDetail | null> {
  await requireAdmin();
  const supabase = await createClient();
  const { data } = await supabase
    .from("borrowers")
    .select("*")
    .eq("id", id)
    .maybeSingle();
  return data as AdminBorrowerDetail | null;
}

export type BorrowerNoteRow = {
  id: string;
  note_id: string;
  title: string;
  status: string;
  client_status: string;
};

export async function getNotesForBorrower(
  borrowerId: string,
): Promise<BorrowerNoteRow[]> {
  await requireAdmin();
  const supabase = await createClient();
  const { data } = await supabase
    .from("notes")
    .select("id, note_id, title, status, client_status")
    .eq("borrower_id", borrowerId)
    .order("created_at", { ascending: false });
  return (data ?? []) as BorrowerNoteRow[];
}

export type LenderPickerOption = {
  id: string;
  email: string;
  name: string | null;
};

export async function getLendersForPicker(): Promise<LenderPickerOption[]> {
  await requireAdmin();
  const supabase = await createClient();
  const { data } = await supabase
    .from("profiles")
    .select("id, email, first_name, last_name")
    .order("first_name", { ascending: true });
  const rows = (data ?? []) as Array<{
    id: string;
    email: string;
    first_name: string | null;
    last_name: string | null;
  }>;
  return rows.map((r) => ({
    id: r.id,
    email: r.email,
    name:
      `${r.first_name ?? ""} ${r.last_name ?? ""}`.trim() || null,
  }));
}

export type EntityPickerOption = {
  entity_id: string;
  display_name: string;
  owner_user_id: string;
  owner_name: string | null;
  owner_email: string | null;
};

// Every investor entity, labelled with the person who owns it. Private-note
// visibility is granted per ENTITY (you invite "Smith LLC", not the human).
//
// There is no FK between `profiles` and `investor_entities` (the FK points at
// auth.users), so PostgREST cannot embed them — join in JS.
export async function getEntitiesForPicker(): Promise<EntityPickerOption[]> {
  await requireAdmin();
  const supabase = await createClient();
  const { data: entities } = await supabase
    .from("investor_entities")
    .select("id, display_name, owner_user_id")
    .order("display_name", { ascending: true });
  const rows = (entities ?? []) as Array<{
    id: string;
    display_name: string;
    owner_user_id: string;
  }>;
  if (rows.length === 0) return [];

  const ownerIds = Array.from(new Set(rows.map((r) => r.owner_user_id)));
  const { data: profiles } = await supabase
    .from("profiles")
    .select("id, first_name, last_name, email")
    .in("id", ownerIds);
  const byId = new Map(
    (
      (profiles ?? []) as Array<{
        id: string;
        first_name: string | null;
        last_name: string | null;
        email: string | null;
      }>
    ).map((p) => [
      p.id,
      {
        name: `${p.first_name ?? ""} ${p.last_name ?? ""}`.trim() || null,
        email: p.email,
      },
    ]),
  );

  return rows.map((r) => ({
    entity_id: r.id,
    display_name: r.display_name,
    owner_user_id: r.owner_user_id,
    owner_name: byId.get(r.owner_user_id)?.name ?? null,
    owner_email: byId.get(r.owner_user_id)?.email ?? null,
  }));
}

// Returns the ENTITY ids on the note's allowlist. A note_visibility row without
// entity_id grants nothing (the RLS gate joins through investor_entities), so
// such rows are filtered out rather than surfaced as selections.
export async function getNoteVisibility(
  noteUuid: string,
): Promise<string[]> {
  await requireAdmin();
  const supabase = await createClient();
  const { data } = await supabase
    .from("note_visibility")
    .select("entity_id")
    .eq("note_id", noteUuid);
  return ((data ?? []) as Array<{ entity_id: string | null }>)
    .map((r) => r.entity_id)
    .filter(Boolean) as string[];
}

export type AdminNoteListItem = {
  id: string;
  note_id: string;
  title: string;
  principal: string | null;
  rate: string;
  term_months: number;
  status: string;
  client_status: string;
  project_type: string;
  created_at: string;
  borrower: { business_name: string } | null;
};

export async function getAdminNotes(opts?: {
  sort?: "asc" | "desc";
  q?: string;
}): Promise<AdminNoteListItem[]> {
  await requireAdmin();
  const supabase = await createClient();
  let q = supabase
    .from("notes")
    .select(
      `id, note_id, title, principal, rate, term_months, status, client_status,
       project_type, created_at, borrower_id`,
    );
  if (opts?.q) {
    const term = opts.q.replace(/[%_]/g, ""); // strip wildcards
    q = q.or(`note_id.ilike.%${term}%,title.ilike.%${term}%`);
  }
  q = q.order("note_id", { ascending: opts?.sort === "asc" });
  const { data } = await q;

  const rows = (data ?? []) as Array<{
    id: string;
    note_id: string;
    title: string;
    principal: string;
    rate: string;
    term_months: number;
    status: string;
    client_status: string;
    project_type: string;
    created_at: string;
    borrower_id: string | null;
  }>;

  const borrowerIds = Array.from(
    new Set(rows.map((r) => r.borrower_id).filter(Boolean) as string[]),
  );
  const borrowerMap = new Map<string, string>();
  if (borrowerIds.length > 0) {
    const { data: borrowers } = await supabase
      .from("borrowers")
      .select("id, business_name")
      .in("id", borrowerIds);
    for (const b of borrowers ?? []) {
      borrowerMap.set(b.id as string, b.business_name as string);
    }
  }

  return rows.map((r) => {
    const { borrower_id, ...rest } = r;
    return {
      ...rest,
      borrower: borrower_id
        ? { business_name: borrowerMap.get(borrower_id) ?? "—" }
        : null,
    };
  });
}

export type AdminNoteDetail = {
  id: string;
  note_id: string;
  borrower_id: string | null;
  title: string;
  principal: string | null;
  fee: string | null;
  service_fee_rate: string | null;
  cospark_fee: string | null;
  rate: string;
  term_months: number;
  term_years: number | null;
  project_type: string;
  loan_payment_status: string;
  contract_date: string | null;
  payment_start_date: string | null;
  maturity_date: string | null;
  funding_start_date: string | null;
  funding_end_date: string | null;
  funding_window_end: string | null;
  first_payment_date: string | null;
  monthly_payment: string | null;
  status: string;
  client_status: string;
  type: string;
  interest_type: string;
  is_private: boolean;
  has_profit_bonus: boolean;
  description: string | null;
  admin_notes: string | null;
  target_raise: string | null;
  min_investment: string | null;
  created_at: string;
  funding_archived_at: string | null;
  funding_archived_by: string | null;
  updated_at: string;
};

export async function getAdminNoteById(
  id: string,
): Promise<AdminNoteDetail | null> {
  await requireAdmin();
  const supabase = await createClient();
  const { data } = await supabase
    .from("notes")
    .select("*")
    .eq("id", id)
    .maybeSingle();
  if (!data) return null;
  // Admin notes live in the admin-only note_admin_notes table (notes rows are
  // lender-readable). Fail loudly rather than show a blank that a later save
  // of the note form would write back over the real text.
  const { data: adminNotes, error: adminNotesErr } = await supabase
    .from("note_admin_notes")
    .select("body")
    .eq("note_id", id)
    .maybeSingle();
  if (adminNotesErr) {
    throw new Error(`Failed to load admin notes: ${adminNotesErr.message}`);
  }
  return {
    ...data,
    admin_notes: (adminNotes?.body as string | null | undefined) ?? null,
  } as unknown as AdminNoteDetail;
}

export type LedgerRow = {
  note_uuid: string;
  note_id: string;
  note_title: string;
  borrower_id: string | null;
  borrower_name: string | null;
  payment_number: number;
  due_date: string;
  principal_amount: number;
  interest_amount: number;
  received_date: string | null;
  payment_id: string | null;
  payment_method: string | null;
  check_number: string | null;
  wire_reference: string | null;
  payment_notes: string | null;
  // When the payment was recorded in the portal (note_payments.created_at).
  logged_at: string | null;
  has_funded_participants: boolean;
};

// Returns every scheduled payment due in [yearMonth-01, +1 month) across all
// notes, joined with whether it's been recorded. yearMonth = "YYYY-MM".
// Optionally filters to a single borrower for per-borrower statement views.
export async function getLedgerForMonth(
  yearMonth: string,
  borrowerId?: string | null,
): Promise<LedgerRow[]> {
  await requireAdmin();
  const supabase = await createClient();
  const { generateSchedule } = await import("@/lib/notes/schedule");

  let q = supabase
    .from("notes")
    .select(
      "id, note_id, title, borrower_id, principal, rate, term_months, interest_type, first_payment_date, fee, cospark_fee",
    );
  if (borrowerId) q = q.eq("borrower_id", borrowerId);
  const { data: notes } = await q;
  const noteRows = (notes ?? []) as Array<{
    id: string;
    note_id: string;
    title: string;
    borrower_id: string | null;
    principal: string | null;
    rate: string | null;
    term_months: number | null;
    interest_type: string;
    first_payment_date: string | null;
    fee: string | null;
    cospark_fee: string | null;
  }>;

  const borrowerIds = Array.from(
    new Set(noteRows.map((n) => n.borrower_id).filter(Boolean) as string[]),
  );
  const borrowerNameById = new Map<string, string>();
  if (borrowerIds.length > 0) {
    const { data: bs } = await supabase
      .from("borrowers")
      .select("id, business_name")
      .in("id", borrowerIds);
    for (const b of (bs ?? []) as Array<{ id: string; business_name: string }>) {
      borrowerNameById.set(b.id, b.business_name);
    }
  }

  // For each candidate note, ask: do you have any funded participants?
  // (Drives whether the checkbox is enabled.)
  const noteIds = noteRows.map((n) => n.id);
  const fundedSet = new Set<string>();
  if (noteIds.length > 0) {
    const { data: parts } = await supabase
      .from("participations")
      .select("note_id")
      .in("note_id", noteIds)
      .eq("funding_cleared", true);
    for (const p of (parts ?? []) as Array<{ note_id: string }>) {
      fundedSet.add(p.note_id);
    }
  }

  // Recorded payments (with payment_number) for the month so we can mark
  // rows received. We pull a wider window than the requested month to
  // tolerate the schedule's clamped-end-of-month dates landing in adjacent
  // months when first_payment_date is, say, the 31st.
  const monthStart = `${yearMonth}-01`;
  const monthEnd = nextMonthStart(yearMonth);
  const { data: receivedRows } = await supabase
    .from("note_payments")
    .select(
      "id, note_id, payment_number, payment_date, payment_method, check_number, wire_reference, notes, created_at",
    )
    .gte("payment_date", monthStart)
    .lt("payment_date", monthEnd)
    .not("payment_number", "is", null);
  type ReceivedRow = {
    id: string;
    note_id: string;
    payment_number: number;
    payment_date: string;
    payment_method: string | null;
    check_number: string | null;
    wire_reference: string | null;
    notes: string | null;
    created_at: string;
  };
  const receivedByKey = new Map<string, ReceivedRow>();
  for (const r of (receivedRows ?? []) as ReceivedRow[]) {
    receivedByKey.set(`${r.note_id}:${r.payment_number}`, r);
  }

  const out: LedgerRow[] = [];
  for (const n of noteRows) {
    if (
      n.principal === null ||
      n.rate === null ||
      !n.term_months ||
      !n.first_payment_date
    ) {
      continue;
    }
    const result = generateSchedule({
      principal: Number(n.principal),
      annualRatePct: Number(n.rate),
      termMonths: Number(n.term_months),
      interestType: n.interest_type,
      firstPaymentDate: n.first_payment_date,
      fee: noteFirstPaymentFees(n),
    });
    if (!result.ok) continue;
    for (const row of result.rows) {
      // Filter to rows whose scheduled due_date falls in the requested
      // month. Receipts that drift to an adjacent month are caught above
      // via the wider range of receivedRows; here we still group by the
      // schedule's intent.
      if (!row.due_date.startsWith(yearMonth)) continue;
      const got = receivedByKey.get(`${n.id}:${row.payment_number}`);
      out.push({
        note_uuid: n.id,
        note_id: n.note_id,
        note_title: n.title,
        borrower_id: n.borrower_id,
        borrower_name: n.borrower_id
          ? (borrowerNameById.get(n.borrower_id) ?? null)
          : null,
        payment_number: row.payment_number,
        due_date: row.due_date,
        // What the BORROWER owes, in full. One-time fees only reduce the
        // lenders' first interest payout (see recordScheduledPayment), never
        // the borrower's payment.
        principal_amount: row.principal_amount,
        interest_amount: row.interest_amount,
        received_date: got ? got.payment_date : null,
        payment_id: got ? got.id : null,
        payment_method: got ? got.payment_method : null,
        check_number: got ? got.check_number : null,
        wire_reference: got ? got.wire_reference : null,
        payment_notes: got ? got.notes : null,
        logged_at: got ? got.created_at : null,
        has_funded_participants: fundedSet.has(n.id),
      });
    }
  }

  // Primary sort: note_id ascending (oldest note first). Tie-breaker:
  // due_date ascending so a single note's payments group in date order.
  out.sort((a, b) => {
    if (a.note_id !== b.note_id) return a.note_id < b.note_id ? -1 : 1;
    return a.due_date < b.due_date ? -1 : 1;
  });
  return out;
}

export type BonusLedgerRow = {
  id: string;
  note_uuid: string;
  note_id: string;
  note_title: string;
  borrower_id: string | null;
  borrower_name: string | null;
  paid_date: string;
  gross_amount: string;
  retained_amount: string;
  status: "requested" | "received";
  payment_method: string | null;
  check_number: string | null;
  wire_reference: string | null;
  notes: string | null;
};

// All bonuses with paid_date in [yearMonth, +1 month). Optional borrower
// filter for sending statements to a single borrower.
export async function getBonusLedgerForMonth(
  yearMonth: string,
  borrowerId?: string | null,
): Promise<BonusLedgerRow[]> {
  await requireAdmin();
  const supabase = await createClient();
  const monthStart = `${yearMonth}-01`;
  const monthEnd = nextMonthStart(yearMonth);

  const { data: bonuses } = await supabase
    .from("note_bonuses")
    .select(
      "id, note_id, paid_date, gross_amount, retained_amount, status, payment_method, check_number, wire_reference, notes",
    )
    .gte("paid_date", monthStart)
    .lt("paid_date", monthEnd)
    .order("paid_date", { ascending: true });
  const bRows = (bonuses ?? []) as Array<{
    id: string;
    note_id: string;
    paid_date: string;
    gross_amount: string;
    retained_amount: string;
    status: "requested" | "received";
    payment_method: string | null;
    check_number: string | null;
    wire_reference: string | null;
    notes: string | null;
  }>;
  if (bRows.length === 0) return [];

  const noteIds = Array.from(new Set(bRows.map((b) => b.note_id)));
  const { data: notes } = await supabase
    .from("notes")
    .select("id, note_id, title, borrower_id")
    .in("id", noteIds);
  const noteMap = new Map<
    string,
    { note_id: string; title: string; borrower_id: string | null }
  >();
  for (const n of (notes ?? []) as Array<{
    id: string;
    note_id: string;
    title: string;
    borrower_id: string | null;
  }>) {
    noteMap.set(n.id, {
      note_id: n.note_id,
      title: n.title,
      borrower_id: n.borrower_id,
    });
  }

  const borrowerIds = Array.from(
    new Set(
      Array.from(noteMap.values())
        .map((n) => n.borrower_id)
        .filter(Boolean) as string[],
    ),
  );
  const borrowerNameById = new Map<string, string>();
  if (borrowerIds.length > 0) {
    const { data: bs } = await supabase
      .from("borrowers")
      .select("id, business_name")
      .in("id", borrowerIds);
    for (const b of (bs ?? []) as Array<{ id: string; business_name: string }>) {
      borrowerNameById.set(b.id, b.business_name);
    }
  }

  const out: BonusLedgerRow[] = bRows
    .map((b) => {
      const n = noteMap.get(b.note_id);
      if (!n) return null;
      return {
        id: b.id,
        note_uuid: b.note_id,
        note_id: n.note_id,
        note_title: n.title,
        borrower_id: n.borrower_id,
        borrower_name: n.borrower_id
          ? (borrowerNameById.get(n.borrower_id) ?? null)
          : null,
        paid_date: b.paid_date,
        gross_amount: b.gross_amount,
        retained_amount: b.retained_amount,
        status: b.status,
        payment_method: b.payment_method,
        check_number: b.check_number,
        wire_reference: b.wire_reference,
        notes: b.notes,
      };
    })
    .filter((x): x is BonusLedgerRow => x !== null);

  return borrowerId ? out.filter((r) => r.borrower_id === borrowerId) : out;
}

function nextMonthStart(yearMonth: string): string {
  const [y, m] = yearMonth.split("-").map((s) => parseInt(s, 10));
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  return `${String(ny).padStart(4, "0")}-${String(nm).padStart(2, "0")}-01`;
}

export async function countAdmins(): Promise<number> {
  await requireAdmin();
  const supabase = await createClient();
  const { count } = await supabase
    .from("profiles")
    .select("*", { count: "exact", head: true })
    .eq("role", "admin");
  return count ?? 0;
}

export type FundedParticipantRow = {
  participation_id: string;
  user_id: string | null;
  lender_name: string | null;
  lender_email: string | null;
  business_name: string | null;
  invested_amount: string;
  share_pct: number;
  monthly_payment: number | null;
  // This lender's pro-rata share of the note's one-time fee (0 when the note
  // has no fee, or the position doesn't include payment #1).
  fee: number;
  // Payment range annotation when the position doesn't cover the whole note
  // (e.g. "Transferred after #9"). A transferred-out position is listed for
  // history but has share_pct 0 and no monthly payment, and callers leave it
  // out of note totals so a transferred position is never counted twice.
  range_label: string | null;
  transferred_out: boolean;
  // For a position transferred in mid-note: its starting balance. null otherwise.
  starting_balance: number | null;
};

export async function getFundedParticipantsForNote(
  noteUuid: string,
): Promise<FundedParticipantRow[]> {
  await requireParticipationsAccess();
  const supabase = await createClient();
  const { data: note } = await supabase
    .from("notes")
    .select(
      "principal, rate, term_months, interest_type, first_payment_date, fee, cospark_fee",
    )
    .eq("id", noteUuid)
    .maybeSingle();
  // business_name comes from the entity holding the position; name/email stay
  // login-level (profiles).
  const { data: parts } = await supabase
    .from("participations")
    .select(
      "id, user_id, invested_amount, first_payment_number, last_payment_number, entity:investor_entities ( business_name )",
    )
    .eq("note_id", noteUuid)
    .eq("funding_cleared", true);

  const rows = (parts ?? []) as unknown as Array<{
    id: string;
    user_id: string | null;
    invested_amount: string;
    first_payment_number: number | null;
    last_payment_number: number | null;
    entity: { business_name: string | null } | null;
  }>;
  if (rows.length === 0) return [];

  const userIds = Array.from(
    new Set(rows.map((r) => r.user_id).filter(Boolean) as string[]),
  );
  const profileMap = new Map<
    string,
    { name: string | null; email: string | null }
  >();
  if (userIds.length > 0) {
    const { data: profiles } = await supabase
      .from("profiles")
      .select("id, first_name, last_name, email")
      .in("id", userIds);
    for (const p of (profiles ?? []) as Array<{
      id: string;
      first_name: string | null;
      last_name: string | null;
      email: string | null;
    }>) {
      const fullName =
        `${p.first_name ?? ""} ${p.last_name ?? ""}`.trim() || null;
      profileMap.set(p.id, {
        name: fullName,
        email: p.email,
      });
    }
  }

  // Share basis excludes positions transferred out (the incoming lender's
  // position carries the same invested_amount).
  const total = rows.reduce(
    (s, r) =>
      isTransferredOut(paymentRangeOf(r))
        ? s
        : s + Number(r.invested_amount ?? 0),
    0,
  );
  const noteFee = note ? noteFirstPaymentFees(note) : 0;

  const { computeMonthlyPayment, lenderFeeShare } = await import(
    "@/lib/notes/schedule"
  );
  const notePrincipal = note?.principal != null ? Number(note.principal) : 0;

  return rows
    .map((r) => {
      const profile = r.user_id ? profileMap.get(r.user_id) : null;
      const invested = Number(r.invested_amount ?? 0);
      const range = paymentRangeOf(r);
      const transferredOut = isTransferredOut(range);
      // Same figures the lender sees: their own amortization and their
      // fee share (fees x invested / note principal).
      const monthly =
        !transferredOut && note && note.rate !== null && note.term_months
          ? computeMonthlyPayment({
              principal: invested,
              annualRatePct: Number(note.rate),
              termMonths: Number(note.term_months),
              interestType: String(note.interest_type),
            })
          : null;
      const fee = isPaymentInRange(range, 1)
        ? lenderFeeShare(noteFee, invested, notePrincipal)
        : 0;
      return {
        participation_id: r.id,
        user_id: r.user_id,
        lender_name: profile?.name ?? null,
        lender_email: profile?.email ?? null,
        business_name: r.entity?.business_name ?? null,
        invested_amount: r.invested_amount,
        share_pct:
          !transferredOut && total > 0 ? (invested / total) * 100 : 0,
        monthly_payment: monthly,
        fee,
        range_label: describePaymentRange(range, note?.term_months ?? null),
        transferred_out: transferredOut,
        starting_balance:
          isTransferredIn(range) && note
            ? positionStartingBalanceForTerms(range, invested, note)
            : null,
      };
    })
    .sort((a, b) => {
      // Alphabetize by lender name (fall back to email so rows without
      // a name still group together at the end).
      const an = (a.lender_name ?? a.lender_email ?? "").toLowerCase();
      const bn = (b.lender_name ?? b.lender_email ?? "").toLowerCase();
      return an.localeCompare(bn);
    });
}

export type AdminBonusRow = {
  id: string;
  paid_date: string;
  gross_amount: string;
  retained_amount: string;
  status: "requested" | "received";
  payment_method: string | null;
  check_number: string | null;
  wire_reference: string | null;
  notes: string | null;
  created_at: string;
  payouts: Array<{
    id: string;
    amount: string;
    share_basis: string;
    participation_id: string;
    lender_name: string | null;
    lender_email: string | null;
  }>;
};

export async function getNoteBonuses(
  noteUuid: string,
): Promise<AdminBonusRow[]> {
  await requireAdmin();
  const supabase = await createClient();
  const { data: bonuses } = await supabase
    .from("note_bonuses")
    .select(
      "id, paid_date, gross_amount, retained_amount, status, payment_method, check_number, wire_reference, notes, created_at",
    )
    .eq("note_id", noteUuid)
    .order("paid_date", { ascending: false });
  if (!bonuses || bonuses.length === 0) return [];

  const bonusIds = bonuses.map((b) => b.id as string);
  const { data: payouts } = await supabase
    .from("participation_bonus_payouts")
    .select(
      `id, bonus_id, amount, share_basis, participation_id,
       participation:participations ( user_id )`,
    )
    .in("bonus_id", bonusIds);

  const rows = (payouts ?? []) as unknown as Array<{
    id: string;
    bonus_id: string;
    amount: string;
    share_basis: string;
    participation_id: string;
    participation: { user_id: string | null } | null;
  }>;
  const userIds = Array.from(
    new Set(
      rows.map((r) => r.participation?.user_id).filter(Boolean) as string[],
    ),
  );
  const profileMap = new Map<string, { name: string | null; email: string | null }>();
  if (userIds.length > 0) {
    const { data: profiles } = await supabase
      .from("profiles")
      .select("id, first_name, last_name, email")
      .in("id", userIds);
    for (const p of (profiles ?? []) as Array<{
      id: string;
      first_name: string | null;
      last_name: string | null;
      email: string | null;
    }>) {
      const fullName =
        `${p.first_name ?? ""} ${p.last_name ?? ""}`.trim() || null;
      profileMap.set(p.id, { name: fullName, email: p.email });
    }
  }

  const byBonus = new Map<string, AdminBonusRow["payouts"]>();
  for (const p of rows) {
    const list = byBonus.get(p.bonus_id) ?? [];
    const profile = p.participation?.user_id
      ? profileMap.get(p.participation.user_id)
      : null;
    list.push({
      id: p.id,
      amount: p.amount,
      share_basis: p.share_basis,
      participation_id: p.participation_id,
      lender_name: profile?.name ?? null,
      lender_email: profile?.email ?? null,
    });
    byBonus.set(p.bonus_id, list);
  }

  return bonuses.map((b) => {
    const row = b as {
      id: string;
      paid_date: string;
      gross_amount: string;
      retained_amount: string | null;
      status: "requested" | "received";
      payment_method: string | null;
      check_number: string | null;
      wire_reference: string | null;
      notes: string | null;
      created_at: string;
    };
    return {
      id: row.id,
      paid_date: row.paid_date,
      gross_amount: row.gross_amount,
      retained_amount: row.retained_amount ?? "0",
      status: row.status,
      payment_method: row.payment_method,
      check_number: row.check_number,
      wire_reference: row.wire_reference,
      notes: row.notes,
      created_at: row.created_at,
      payouts: byBonus.get(row.id) ?? [],
    };
  });
}

export type AdminNotePaymentRow = {
  id: string;
  payment_number: number | null;
  payment_date: string;
  principal_amount: string;
  interest_amount: string;
  payment_method: string | null;
  check_number: string | null;
  wire_reference: string | null;
  notes: string | null;
  created_at: string;
  payouts: Array<{
    id: string;
    principal_amount: string;
    interest_amount: string;
    share_basis: string;
    participation_id: string;
    lender_name: string | null;
    lender_email: string | null;
  }>;
};

export async function getNotePayments(
  noteUuid: string,
): Promise<AdminNotePaymentRow[]> {
  await requireAdmin();
  const supabase = await createClient();
  const { data: payments } = await supabase
    .from("note_payments")
    .select(
      "id, payment_number, payment_date, principal_amount, interest_amount, payment_method, check_number, wire_reference, notes, created_at",
    )
    .eq("note_id", noteUuid)
    .order("payment_date", { ascending: false });
  if (!payments || payments.length === 0) return [];

  const paymentIds = payments.map((p) => p.id as string);
  const { data: payouts } = await supabase
    .from("participation_payment_payouts")
    .select(
      `id, note_payment_id, principal_amount, interest_amount, share_basis,
       participation_id, participation:participations ( user_id )`,
    )
    .in("note_payment_id", paymentIds);

  const rows = (payouts ?? []) as unknown as Array<{
    id: string;
    note_payment_id: string;
    principal_amount: string;
    interest_amount: string;
    share_basis: string;
    participation_id: string;
    participation: { user_id: string | null } | null;
  }>;
  const userIds = Array.from(
    new Set(
      rows
        .map((r) => r.participation?.user_id)
        .filter(Boolean) as string[],
    ),
  );
  const profileMap = new Map<
    string,
    { name: string | null; email: string | null }
  >();
  if (userIds.length > 0) {
    const { data: profiles } = await supabase
      .from("profiles")
      .select("id, first_name, last_name, email")
      .in("id", userIds);
    for (const p of (profiles ?? []) as Array<{
      id: string;
      first_name: string | null;
      last_name: string | null;
      email: string | null;
    }>) {
      const fullName =
        `${p.first_name ?? ""} ${p.last_name ?? ""}`.trim() || null;
      profileMap.set(p.id, { name: fullName, email: p.email });
    }
  }

  const byPayment = new Map<string, AdminNotePaymentRow["payouts"]>();
  for (const r of rows) {
    const list = byPayment.get(r.note_payment_id) ?? [];
    const profile = r.participation?.user_id
      ? profileMap.get(r.participation.user_id)
      : null;
    list.push({
      id: r.id,
      principal_amount: r.principal_amount,
      interest_amount: r.interest_amount,
      share_basis: r.share_basis,
      participation_id: r.participation_id,
      lender_name: profile?.name ?? null,
      lender_email: profile?.email ?? null,
    });
    byPayment.set(r.note_payment_id, list);
  }

  return payments.map((p) => {
    const row = p as {
      id: string;
      payment_number: number | null;
      payment_date: string;
      principal_amount: string;
      interest_amount: string;
      payment_method: string | null;
      check_number: string | null;
      wire_reference: string | null;
      notes: string | null;
      created_at: string;
    };
    return {
      id: row.id,
      payment_number: row.payment_number ?? null,
      payment_date: row.payment_date,
      principal_amount: row.principal_amount,
      interest_amount: row.interest_amount,
      payment_method: row.payment_method,
      check_number: row.check_number,
      wire_reference: row.wire_reference,
      notes: row.notes,
      created_at: row.created_at,
      payouts: byPayment.get(row.id) ?? [],
    };
  });
}

/**
 * Prev/next note neighbors for the admin note detail header, ordered by note_id
 * ascending so they read left-to-right by number. prev is the next-LOWER note_id
 * (the ‹ control), next is the next-HIGHER note_id (the › control). Either side
 * is null at the ends of the range.
 */
export async function getAdminNoteNeighbors(currentNoteId: string): Promise<{
  prev: { id: string; note_id: string } | null;
  next: { id: string; note_id: string } | null;
}> {
  await requireAdmin();
  const supabase = await createClient();
  const [prev, next] = await Promise.all([
    supabase
      .from("notes")
      .select("id, note_id")
      .lt("note_id", currentNoteId)
      .order("note_id", { ascending: false })
      .limit(1)
      .maybeSingle(),
    supabase
      .from("notes")
      .select("id, note_id")
      .gt("note_id", currentNoteId)
      .order("note_id", { ascending: true })
      .limit(1)
      .maybeSingle(),
  ]);
  return {
    prev: (prev.data as { id: string; note_id: string } | null) ?? null,
    next: (next.data as { id: string; note_id: string } | null) ?? null,
  };
}

/**
 * Funding-archive eligibility summary for a note: total participations and how
 * many have not cleared funding yet. Used to build the soft warning on the
 * Settings tab archive button.
 */
export async function getNoteFundingArchiveSummary(
  noteUuid: string,
): Promise<{ total: number; uncleared: number }> {
  await requireAdmin();
  const supabase = await createClient();
  const { data } = await supabase
    .from("participations")
    .select("funding_cleared")
    .eq("note_id", noteUuid);
  const rows = (data ?? []) as Array<{ funding_cleared: boolean }>;
  return {
    total: rows.length,
    uncleared: rows.filter((r) => !r.funding_cleared).length,
  };
}

export type AdminEntity = {
  id: string;
  display_name: string;
  entity_type: string | null;
  business_name: string | null;
  loan_agreement_title: string | null;
  address_street: string | null;
  address_city: string | null;
  address_state: string | null;
  address_zip: string | null;
  /**
   * Contact email for this entity. Seeded from the owning login, but INDEPENDENT
   * of it: after a merge the entity keeps the address it corresponded under.
   */
  email: string | null;
  /** Exact QuickBooks vendor name (admin-only table entity_quickbooks_names). */
  quickbooks_name: string | null;
  is_primary: boolean;
  positions: number;
  // Uncleared registrations (not on any note, but still block deletion).
  awaiting: number;
  invested: number;
};

/**
 * All investor entities owned by a login, primary first, with each entity's
 * participation count + invested total (used by the admin entities panel to
 * show — and pre-disable — the delete guard).
 */
export async function getEntitiesForUser(
  userId: string,
): Promise<AdminEntity[]> {
  await requireAdmin();
  const supabase = await createClient();
  const { data: ents } = await supabase
    .from("investor_entities")
    .select(
      "id, display_name, entity_type, business_name, loan_agreement_title, address_street, address_city, address_state, address_zip, email, is_primary",
    )
    .eq("owner_user_id", userId)
    .order("is_primary", { ascending: false })
    .order("display_name", { ascending: true });
  const rows = (ents ?? []) as Omit<
    AdminEntity,
    "positions" | "invested" | "quickbooks_name"
  >[];
  if (rows.length === 0) return [];

  const { data: qb } = await supabase
    .from("entity_quickbooks_names")
    .select("entity_id, quickbooks_name")
    .in(
      "entity_id",
      rows.map((r) => r.id),
    );
  const qbByEntity = new Map(
    ((qb ?? []) as Array<{ entity_id: string; quickbooks_name: string }>).map(
      (q) => [q.entity_id, q.quickbooks_name],
    ),
  );

  const { data: parts } = await supabase
    .from("participations")
    .select("entity_id, invested_amount, funding_cleared")
    .in(
      "entity_id",
      rows.map((r) => r.id),
    );

  // positions/invested count cleared funds only (on the note); awaiting =
  // uncleared registrations, which still block deleting the entity.
  const agg = new Map<
    string,
    { positions: number; invested: number; awaiting: number }
  >();
  for (const p of (parts ?? []) as Array<{
    entity_id: string | null;
    invested_amount: string | null;
    funding_cleared: boolean | null;
  }>) {
    if (!p.entity_id) continue;
    const cur = agg.get(p.entity_id) ?? {
      positions: 0,
      invested: 0,
      awaiting: 0,
    };
    if (p.funding_cleared) {
      cur.positions += 1;
      cur.invested += Number(p.invested_amount ?? 0);
    } else cur.awaiting += 1;
    agg.set(p.entity_id, cur);
  }
  return rows.map((r) => ({
    ...r,
    quickbooks_name: qbByEntity.get(r.id) ?? null,
    positions: agg.get(r.id)?.positions ?? 0,
    invested: agg.get(r.id)?.invested ?? 0,
    awaiting: agg.get(r.id)?.awaiting ?? 0,
  }));
}

export type UserNeighbor = { id: string; label: string } | null;

/**
 * Prev/next neighbors for the admin user detail header, in the SAME order the
 * users list uses (first name, last name, email — nulls last) so paging through
 * lenders matches the list you came from. Merged-away logins are skipped, since
 * they're hidden from the list and shouldn't be reachable by arrow.
 */
export async function getAdminUserNeighbors(currentUserId: string): Promise<{
  prev: UserNeighbor;
  next: UserNeighbor;
}> {
  await requireAdmin();
  const supabase = await createClient();
  const { data } = await supabase
    .from("profiles")
    .select("id, first_name, last_name, email")
    .is("merged_into", null)
    .order("first_name", { ascending: true, nullsFirst: false })
    .order("last_name", { ascending: true, nullsFirst: false })
    .order("email", { ascending: true });

  const rows = (data ?? []) as Array<{
    id: string;
    first_name: string | null;
    last_name: string | null;
    email: string | null;
  }>;
  const idx = rows.findIndex((r) => r.id === currentUserId);
  if (idx === -1) return { prev: null, next: null };

  const label = (r: (typeof rows)[number]) =>
    `${r.first_name ?? ""} ${r.last_name ?? ""}`.trim() || r.email || "—";
  const at = (i: number): UserNeighbor =>
    i >= 0 && i < rows.length ? { id: rows[i].id, label: label(rows[i]) } : null;

  return { prev: at(idx - 1), next: at(idx + 1) };
}

export type AdminChangeRequest = {
  id: string;
  user_id: string;
  entity_id: string | null;
  type: string;
  details: Record<string, string>;
  message: string | null;
  status: "open" | "completed" | "declined";
  admin_note: string | null;
  resolved_at: string | null;
  created_at: string;
  lender_name: string | null;
  lender_email: string | null;
  entity: {
    display_name: string;
    email: string | null;
    entity_type: string | null;
    business_name: string | null;
    loan_agreement_title: string | null;
    address_street: string | null;
    address_city: string | null;
    address_state: string | null;
    address_zip: string | null;
  } | null;
  // Current profile name, for "current vs requested" on name changes.
  current_first_name: string | null;
  current_last_name: string | null;
};

const CHANGE_REQUEST_SELECT = `id, user_id, entity_id, type, details, message, status, admin_note,
  resolved_at, created_at,
  entity:investor_entities ( display_name, email, entity_type, business_name,
    loan_agreement_title, address_street, address_city, address_state, address_zip )`;

async function attachRequesters(
  supabase: Awaited<ReturnType<typeof createClient>>,
  rows: Array<Record<string, unknown>>,
): Promise<AdminChangeRequest[]> {
  const ids = Array.from(new Set(rows.map((r) => r.user_id as string)));
  const people = new Map<
    string,
    { first: string | null; last: string | null; email: string | null }
  >();
  if (ids.length > 0) {
    const { data } = await supabase
      .from("profiles")
      .select("id, first_name, last_name, email")
      .in("id", ids);
    for (const p of (data ?? []) as Array<{
      id: string;
      first_name: string | null;
      last_name: string | null;
      email: string | null;
    }>) {
      people.set(p.id, { first: p.first_name, last: p.last_name, email: p.email });
    }
  }
  return rows.map((r) => {
    const p = people.get(r.user_id as string);
    const entity = (Array.isArray(r.entity) ? r.entity[0] : r.entity) as
      | AdminChangeRequest["entity"]
      | undefined;
    return {
      ...(r as unknown as AdminChangeRequest),
      details: (r.details ?? {}) as Record<string, string>,
      entity: entity ?? null,
      lender_name: p ? `${p.first ?? ""} ${p.last ?? ""}`.trim() || null : null,
      lender_email: p?.email ?? null,
      current_first_name: p?.first ?? null,
      current_last_name: p?.last ?? null,
    };
  });
}

export async function getChangeRequests(
  status: "open" | "completed" | "declined",
): Promise<AdminChangeRequest[]> {
  await requireAdmin();
  const supabase = await createClient();
  const { data } = await supabase
    .from("change_requests")
    .select(CHANGE_REQUEST_SELECT)
    .eq("status", status)
    .order("created_at", { ascending: status === "open" });
  return attachRequesters(supabase, (data ?? []) as Array<Record<string, unknown>>);
}

export async function getChangeRequestById(
  id: string,
): Promise<AdminChangeRequest | null> {
  await requireAdmin();
  const supabase = await createClient();
  const { data } = await supabase
    .from("change_requests")
    .select(CHANGE_REQUEST_SELECT)
    .eq("id", id)
    .maybeSingle();
  if (!data) return null;
  const [row] = await attachRequesters(supabase, [data as Record<string, unknown>]);
  return row;
}

export async function getOpenChangeRequestCount(): Promise<number> {
  await requireAdmin();
  const supabase = await createClient();
  const { count } = await supabase
    .from("change_requests")
    .select("id", { count: "exact", head: true })
    .eq("status", "open");
  return count ?? 0;
}

export type InterestPaidYear = {
  year: string;
  payments: number;
  principal: number;
  interest: number;
  // Same totals split by payee entity, for logins with more than one.
  entities: { name: string; payments: number; principal: number; interest: number }[];
};

/**
 * Recorded payouts to one login, totalled by calendar year of the payment
 * date — for checking interest paid (e.g. against 1099s). Interest is what was
 * actually paid out, so a first payment's interest is net of its one-time fee.
 * A payout sent late to this lender counts in the year of its own paid_date.
 * Payments dated after today (US Pacific) aren't counted yet, matching the
 * lender's view.
 */
export async function getInterestPaidByYear(
  userId: string,
): Promise<InterestPaidYear[]> {
  await requireAdmin();
  const supabase = await createClient();
  const { data: parts } = await supabase
    .from("participations")
    .select("id, entity:investor_entities ( display_name )")
    .eq("user_id", userId);
  const entityOf = new Map<string, string>();
  for (const p of (parts ?? []) as unknown as Array<{
    id: string;
    entity: { display_name: string } | null;
  }>) {
    entityOf.set(p.id, p.entity?.display_name ?? "No entity");
  }
  if (entityOf.size === 0) return [];

  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
  }).format(new Date()); // YYYY-MM-DD

  const rows: Array<{
    participation_id: string;
    principal_amount: string;
    interest_amount: string;
    paid_date: string | null;
    payment: { payment_date: string } | null;
  }> = [];
  const PAGE = 1000;
  for (let from = 0; ; from += PAGE) {
    const { data } = await supabase
      .from("participation_payment_payouts")
      .select(
        "id, participation_id, principal_amount, interest_amount, paid_date, payment:note_payments ( payment_date )",
      )
      .in("participation_id", [...entityOf.keys()])
      .order("id")
      .range(from, from + PAGE - 1);
    const page = (data ?? []) as unknown as typeof rows;
    rows.push(...page);
    if (page.length < PAGE) break;
  }

  const years = new Map<string, InterestPaidYear>();
  for (const r of rows) {
    const date = r.paid_date ?? r.payment?.payment_date;
    if (!date || date > today) continue;
    const yearKey = date.slice(0, 4);
    let y = years.get(yearKey);
    if (!y) {
      y = { year: yearKey, payments: 0, principal: 0, interest: 0, entities: [] };
      years.set(yearKey, y);
    }
    const principal = Number(r.principal_amount);
    const interest = Number(r.interest_amount);
    y.payments += 1;
    y.principal += principal;
    y.interest += interest;
    const name = entityOf.get(r.participation_id) ?? "No entity";
    let e = y.entities.find((x) => x.name === name);
    if (!e) {
      e = { name, payments: 0, principal: 0, interest: 0 };
      y.entities.push(e);
    }
    e.payments += 1;
    e.principal += principal;
    e.interest += interest;
  }

  const round2 = (n: number) => Math.round(n * 100) / 100;
  return [...years.values()]
    .sort((a, b) => a.year.localeCompare(b.year))
    .map((y) => ({
      ...y,
      principal: round2(y.principal),
      interest: round2(y.interest),
      entities: y.entities
        .map((e) => ({ ...e, principal: round2(e.principal), interest: round2(e.interest) }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    }));
}
