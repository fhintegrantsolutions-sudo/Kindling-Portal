-- APPLY. K25004 transfer: Kurtis Solberg (MVS Marine LLC) -> Charles Johnson
-- (Johnson Legacy LLC), effective payment #5 (2026-04-22). Charles continues
-- the note as is: same $25,000 schedule basis, so every payment amount is
-- unchanged. Starting balance = Kurtis's balance before #5 = $23,675.86;
-- 60 - 4 = 56 payments (#5-#60).
--   * creates Charles's "Johnson Legacy LLC" entity if he has none by that name;
--   * creates Charles's K25004 position (first_payment_number = 5);
--   * moves Kurtis's recorded payouts #5 onward to it (amounts unchanged);
--   * closes Kurtis's position after #4 (status 'Transferred').
-- Kurtis's login was deactivated (auth ban) on 2026-12-02.
-- Stops with an error, changing nothing, if Charles is missing or it already ran.
begin;

do $$
declare
  kurtis_part  constant uuid := '467c7d3e-78ab-4aae-9afc-be716ae4f3be';
  charles_user constant uuid := 'f433db20-432b-4b30-adbd-16bd8c5b9f44';
  charles_ent  uuid;
  charles_part uuid;
  moved        int;
begin
  if not exists (select 1 from public.profiles
                 where id = charles_user) then
    raise exception 'Charles Johnson (profile %) not found', charles_user;
  end if;

  if exists (select 1 from public.participations
             where id = kurtis_part and last_payment_number is not null) then
    raise exception 'Already applied: Kurtis''s K25004 position is already closed';
  end if;

  select id into charles_ent from public.investor_entities
  where owner_user_id = charles_user and lower(display_name) = 'johnson legacy llc'
  limit 1;
  if charles_ent is null then
    -- Not primary: Charles already has his primary "Personal" entity.
    insert into public.investor_entities (
      owner_user_id, display_name, entity_type, business_name,
      loan_agreement_title, email, is_primary
    ) values (
      charles_user, 'Johnson Legacy LLC', 'LLC', 'Johnson Legacy LLC',
      'Johnson Legacy LLC',
      (select email from public.profiles where id = charles_user), false
    )
    returning id into charles_ent;
    raise notice 'Created Johnson Legacy LLC entity %', charles_ent;
  end if;

  insert into public.participations (
    user_id, entity_id, note_id, invested_amount, status,
    funding_received, funding_deposited, funding_cleared,
    funding_type, funding_investment_amount, funding_other_type_description,
    first_payment_number
  )
  select charles_user, charles_ent, pa.note_id, pa.invested_amount, 'Active',
         true, false, true,
         'other', 23675.86,
         'Transfer from Kurtis Solberg (MVS Marine LLC), effective payment #5 (2026-04-22)',
         5
  from public.participations pa
  where pa.id = kurtis_part
  returning id into charles_part;

  update public.participation_payment_payouts pp
  set participation_id = charles_part
  from public.note_payments np
  where np.id = pp.note_payment_id
    and pp.participation_id = kurtis_part
    and np.payment_number >= 5;
  get diagnostics moved = row_count;

  update public.participations
  set last_payment_number = 4, status = 'Transferred'
  where id = kurtis_part;

  raise notice 'Charles position %, moved % payouts', charles_part, moved;
end $$;

commit;
