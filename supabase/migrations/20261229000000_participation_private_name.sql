-- A lender's own private name for a position (e.g. "Personal account, bank
-- 0588"), shown next to the Note ID on their pages when show_private_name is
-- on. Sits beside participations.user_notes and is written the same way: by
-- the service-role action in src/lib/notes/my-notes-actions.ts after an
-- ownership check. protect_participation_admin_columns() already blocks direct
-- lender writes to any column it doesn't list, so it needs no change.

alter table public.participations
  add column if not exists private_name text,
  add column if not exists show_private_name boolean not null default true;

alter table public.participations
  drop constraint if exists participations_private_name_length;
alter table public.participations
  add constraint participations_private_name_length
  check (private_name is null or char_length(private_name) <= 80);
