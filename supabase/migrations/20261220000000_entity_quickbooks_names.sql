-- QuickBooks vendor name for each investor entity, so journal entries can use
-- the exact vendor name QuickBooks has (e.g. "Craig Griffis-2", "RYAN SNEDDEN
-- KEE"). Internal bookkeeping data: investor_entities rows are readable by
-- their lender (row policy, not column), so — like note_admin_notes — it lives
-- in its own table that only full admins can read or write.

create table if not exists public.entity_quickbooks_names (
  entity_id uuid primary key references public.investor_entities(id) on delete cascade,
  quickbooks_name text not null check (length(btrim(quickbooks_name)) > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

drop trigger if exists entity_quickbooks_names_set_updated_at on public.entity_quickbooks_names;
create trigger entity_quickbooks_names_set_updated_at before update
  on public.entity_quickbooks_names
  for each row execute function public.set_updated_at();

alter table public.entity_quickbooks_names enable row level security;

drop policy if exists "entity_quickbooks_names admin all" on public.entity_quickbooks_names;
create policy "entity_quickbooks_names admin all"
  on public.entity_quickbooks_names for all
  using (public.is_admin())
  with check (public.is_admin());
