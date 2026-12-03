-- Check images: a photo (or scan/PDF) of a received paper check, attached to
--   * a lender's funding check  -> participations.funding_check_image_url
--                                  (column already exists from the domain schema)
--   * a borrower payment check  -> note_payments.check_image_path
--   * a borrower bonus check    -> note_bonuses.check_image_path
--
-- The files live in a PRIVATE bucket. All access goes through server actions
-- (src/lib/admin/check-image-actions.ts) using the service-role client after an
-- admin role check, and viewing is via short-lived signed URLs — so the bucket
-- needs no storage.objects policies (authenticated/anon get default-deny).
--
-- participations.funding_check_image_url is already admin-only: the lender
-- UPDATE guard (20261116000002) protects every column not on its allow-list,
-- and the lender INSERT policy requires it to be null.

insert into storage.buckets (id, name, public)
values ('check-images', 'check-images', false)
on conflict (id) do nothing;

alter table public.note_payments
  add column if not exists check_image_path text;

alter table public.note_bonuses
  add column if not exists check_image_path text;

comment on column public.participations.funding_check_image_url is
  'Storage object path in the private check-images bucket (not a public URL).';
comment on column public.note_payments.check_image_path is
  'Storage object path in the private check-images bucket.';
comment on column public.note_bonuses.check_image_path is
  'Storage object path in the private check-images bucket.';
