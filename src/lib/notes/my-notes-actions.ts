"use server";

import { refresh } from "next/cache";
import { DEMO_MESSAGE, isDemo } from "@/lib/demo";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { PRIVATE_NAME_MAX, PRIVATE_NOTES_MAX } from "@/lib/notes/private-name";

export type MyPrivateNotes = {
  name: string;
  showName: boolean;
  notes: string;
};

// A lender's own private name and notes on one of their participations. The lender UPDATE
// RLS policy only permits changes pre-funding, but these notes must be editable
// at any time — so we verify ownership in code (session user owns the
// participation directly, or owns the entity that holds it) and write with the
// service-role client, touching ONLY the private columns. Mirrors the ownership check in
// getDocumentDownloadUrl. Never shown to admins or other lenders.
export async function updateMyParticipationNotes(
  participationId: string,
  input: MyPrivateNotes,
): Promise<{ error?: string }> {
  if (await isDemo()) return { error: DEMO_MESSAGE };
  const name = String(input.name ?? "").trim() || null;
  const showName = input.showName === true;
  const notes = String(input.notes ?? "").trim() || null;
  if (name && name.length > PRIVATE_NAME_MAX) {
    return { error: `Keep the name to ${PRIVATE_NAME_MAX} characters or fewer.` };
  }
  if (notes && notes.length > PRIVATE_NOTES_MAX) {
    return {
      error: `Keep your notes to ${PRIVATE_NOTES_MAX.toLocaleString("en-US")} characters or fewer.`,
    };
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Not signed in." };

  const admin = createAdminClient();
  const { data: part } = await admin
    .from("participations")
    .select("id, user_id, entity_id, private_name, show_private_name")
    .eq("id", participationId)
    .maybeSingle();
  if (!part) return { error: "Participation not found." };

  let owns = part.user_id === user.id;
  if (!owns && part.entity_id) {
    const { data: entity } = await admin
      .from("investor_entities")
      .select("id")
      .eq("id", part.entity_id)
      .eq("owner_user_id", user.id)
      .maybeSingle();
    owns = Boolean(entity);
  }
  if (!owns) return { error: "Not available." };

  const { error } = await admin
    .from("participations")
    .update({
      user_notes: notes,
      private_name: name,
      show_private_name: showName,
    })
    .eq("id", participationId);
  if (error) return { error: error.message };
  // The name also appears beside the Note ID, outside the form.
  if (part.private_name !== name || part.show_private_name !== showName) {
    refresh();
  }
  return {};
}
