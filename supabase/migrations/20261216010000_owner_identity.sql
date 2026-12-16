-- Owner identity moves from a hardcoded email address to a flag on agent_allowlist, and
-- don@miamiapartmentguy.com becomes an owner login.
--
-- Today 'doguhankar1@gmail.com' is written literally into three RLS policies on invoices
-- (migration 20261207010000), into is_collections_owner() and into the agent pages. Adding
-- a third agent, or changing which address Don signs in with, means editing all of them.
--
-- NOBODY LOSES ACCESS. doguhankar1@gmail.com keeps owner rights here; don@ gains them.
-- Demoting the gmail address is a one-line update once don@ has signed in successfully:
--   update public.agent_allowlist set is_owner = false where lower(email) = 'doguhankar1@gmail.com';

-- ── 1. The flag ──────────────────────────────────────────────────────────────
alter table public.agent_allowlist add column if not exists is_owner boolean not null default false;

comment on column public.agent_allowlist.is_owner is
  'Owner sees and acts on every agent''s invoices. Replaces the hardcoded owner email in RLS policies and app code.';

-- ── 2. Seed the owners ───────────────────────────────────────────────────────
-- don@ may not have a row yet; it is the address invoices are already sent FROM and the
-- mailbox the invoice conversations live in.
insert into public.agent_allowlist (email, approved, display_name, is_owner)
select 'don@miamiapartmentguy.com', true, 'Don', true
where not exists (
  select 1 from public.agent_allowlist where lower(email) = 'don@miamiapartmentguy.com'
);

update public.agent_allowlist
   set approved = true, is_owner = true
 where lower(email) in ('don@miamiapartmentguy.com', 'doguhankar1@gmail.com');

-- ── 3. One definition of "owner" ─────────────────────────────────────────────
-- SECURITY DEFINER so an RLS policy on invoices can consult the allowlist without the
-- caller needing read access to it, and without the two tables' policies recursing.
create or replace function public.is_collections_owner() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.agent_allowlist a
     where lower(a.email) = lower(coalesce(auth.jwt() ->> 'email', ''))
       and a.approved is true
       and a.is_owner is true
  )
$$;

-- ── 4. Point the existing invoice policies at the flag ───────────────────────
-- Same access as before for doguhankar1@gmail.com, plus don@. Replacing each policy in
-- one transaction means there is no window where invoices are unprotected.
drop policy if exists invoices_owner_select_all on public.invoices;
create policy invoices_owner_select_all on public.invoices for select
  using (public.is_collections_owner());

drop policy if exists invoices_owner_update_all on public.invoices;
create policy invoices_owner_update_all on public.invoices for update
  using (public.is_collections_owner())
  with check (public.is_collections_owner());

drop policy if exists invoice_attachments_owner_all on public.invoice_attachments;
create policy invoice_attachments_owner_all on public.invoice_attachments for all
  using (public.is_collections_owner())
  with check (public.is_collections_owner());

drop policy if exists invoice_emails_owner_select on public.invoice_emails;
create policy invoice_emails_owner_select on public.invoice_emails for select
  using (public.is_collections_owner());

-- ── 5. Owners can read the allowlist ─────────────────────────────────────────
-- The app resolves who is an owner from this table, so an owner must be able to see it.
drop policy if exists agent_allowlist_owner_read on public.agent_allowlist;
create policy agent_allowlist_owner_read on public.agent_allowlist for select
  using (public.is_collections_owner() or lower(email) = lower(coalesce(auth.jwt() ->> 'email', '')));
