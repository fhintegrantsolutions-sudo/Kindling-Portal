"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { requireAdmin, requireParticipationsAccess } from "@/lib/dal";

// Images of received paper checks. Files live in the private `check-images`
// bucket (service-role only); the record holds the object path and viewing is
// through short-lived signed URLs. See migration 20261123000000_check_images.

const BUCKET = "check-images";
// Vercel rejects function request bodies over ~4.5 MB before they reach us, so
// stay under that. The field shrinks large photos in the browser first.
const MAX_BYTES = 4 * 1024 * 1024;

export type CheckImageTarget = "participation" | "payment" | "bonus";

const TARGETS: Record<
  CheckImageTarget,
  { table: string; column: string; auth: () => Promise<unknown> }
> = {
  // Lender funding check — participations managers may handle these too.
  participation: {
    table: "participations",
    column: "funding_check_image_url",
    auth: requireParticipationsAccess,
  },
  // Borrower checks paying a note / a bonus — full admins only.
  payment: {
    table: "note_payments",
    column: "check_image_path",
    auth: requireAdmin,
  },
  bonus: {
    table: "note_bonuses",
    column: "check_image_path",
    auth: requireAdmin,
  },
};

const EXT_BY_TYPE: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/heic": "heic",
  "image/heif": "heif",
  "application/pdf": "pdf",
};

export type CheckImageInfo = {
  url: string | null;
  isPdf: boolean;
  error?: string;
};

function resolve(target: CheckImageTarget) {
  const t = TARGETS[target];
  if (!t) throw new Error("Unknown check image target.");
  return t;
}

// Read the stored path through the caller's session, so RLS still applies.
async function readPath(
  target: CheckImageTarget,
  id: string,
): Promise<string | null> {
  const t = resolve(target);
  const supabase = await createClient();
  const { data } = await supabase
    .from(t.table)
    .select(t.column)
    .eq("id", id)
    .maybeSingle();
  const row = data as Record<string, string | null> | null;
  return row?.[t.column] ?? null;
}

function revalidate() {
  revalidatePath("/admin", "layout");
}

// Signed link to the check image on file (null url if there isn't one).
export async function getCheckImage(
  target: CheckImageTarget,
  id: string,
  expiresInSeconds = 300,
): Promise<CheckImageInfo> {
  await resolve(target).auth();
  const path = await readPath(target, id);
  if (!path) return { url: null, isPdf: false };

  const { data, error } = await createAdminClient()
    .storage.from(BUCKET)
    .createSignedUrl(path, expiresInSeconds);
  if (error || !data) {
    return { url: null, isPdf: false, error: "Could not load the check image." };
  }
  return { url: data.signedUrl, isPdf: path.toLowerCase().endsWith(".pdf") };
}

// Upload (or replace) the check image. formData carries the file as "file".
export async function uploadCheckImage(
  target: CheckImageTarget,
  id: string,
  formData: FormData,
): Promise<{ error?: string }> {
  const t = resolve(target);
  await t.auth();

  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) {
    return { error: "Choose an image to upload." };
  }
  const ext = EXT_BY_TYPE[file.type];
  if (!ext) return { error: "Use a JPG, PNG, WebP, HEIC or PDF file." };
  if (file.size > MAX_BYTES) return { error: "File is larger than 4 MB." };

  // Confirm the record exists (and that the caller can see it).
  const supabase = await createClient();
  const { data: row } = await supabase
    .from(t.table)
    .select(`id, ${t.column}`)
    .eq("id", id)
    .maybeSingle();
  if (!row) return { error: "Record not found." };
  const oldPath = (row as unknown as Record<string, string | null>)[t.column];

  const admin = createAdminClient();
  const path = `${target}/${id}/${crypto.randomUUID()}.${ext}`;
  const buffer = Buffer.from(await file.arrayBuffer());
  const { error: upErr } = await admin.storage
    .from(BUCKET)
    .upload(path, buffer, { contentType: file.type, upsert: false });
  if (upErr) return { error: "The check image failed to upload." };

  const { error: linkErr } = await supabase
    .from(t.table)
    .update({ [t.column]: path })
    .eq("id", id);
  if (linkErr) {
    // Don't leave an orphaned object behind.
    await admin.storage.from(BUCKET).remove([path]);
    return { error: "Uploaded, but linking the check image failed." };
  }

  // Replaced: drop the previous file. Only touch paths in our own layout.
  if (oldPath && oldPath !== path && oldPath.startsWith(`${target}/${id}/`)) {
    await admin.storage.from(BUCKET).remove([oldPath]);
  }

  revalidate();
  return {};
}

export async function removeCheckImage(
  target: CheckImageTarget,
  id: string,
): Promise<{ error?: string }> {
  const t = resolve(target);
  await t.auth();

  const path = await readPath(target, id);
  if (!path) return {};

  const supabase = await createClient();
  const { error } = await supabase
    .from(t.table)
    .update({ [t.column]: null })
    .eq("id", id);
  if (error) return { error: "Could not remove the check image." };

  if (path.startsWith(`${target}/${id}/`)) {
    await createAdminClient().storage.from(BUCKET).remove([path]);
  }

  revalidate();
  return {};
}
