-- Invoice tracker: hand-off to broker (Jose), owner view of every agent's invoices, data cleanup.

-- 1. New stage between draft and sent: handed to the broker, who emails the building.
alter table public.invoices drop constraint if exists invoices_status_check;
alter table public.invoices add constraint invoices_status_check
  check (status = any (array['draft','with_broker','sent','acknowledged','paid','escalated','void']));
alter table public.invoices add column if not exists broker_sent_at timestamptz;

-- 2. Owner (Don) can see and work every agent's invoices.
create policy invoices_owner_select_all on public.invoices for select
  using (lower(coalesce(auth.jwt() ->> 'email', '')) = 'doguhankar1@gmail.com');
create policy invoices_owner_update_all on public.invoices for update
  using (lower(coalesce(auth.jwt() ->> 'email', '')) = 'doguhankar1@gmail.com')
  with check (lower(coalesce(auth.jwt() ->> 'email', '')) = 'doguhankar1@gmail.com');
create policy invoice_attachments_owner_all on public.invoice_attachments for all
  using (lower(coalesce(auth.jwt() ->> 'email', '')) = 'doguhankar1@gmail.com')
  with check (lower(coalesce(auth.jwt() ->> 'email', '')) = 'doguhankar1@gmail.com');
create policy invoice_emails_owner_select on public.invoice_emails for select
  using (lower(coalesce(auth.jwt() ->> 'email', '')) = 'doguhankar1@gmail.com');

-- 3. Cleanup.
-- Seb's invoices and lead were split across two logins; seb@ is the approved one.
update public.invoices set agent_id = 'seb@miamiapartmentguy.com' where lower(agent_id) = 'sebastian@miamiapartmentguy.com';
update public.leads    set agent_id = 'seb@miamiapartmentguy.com' where lower(agent_id) = 'sebastian@miamiapartmentguy.com';
-- Link invoices to their building so saved AP contacts fill in automatically.
update public.invoices i set building_id = b.id
  from public.buildings b
  where i.building_id is null and lower(trim(b.name)) = lower(trim(i.building_name));
-- Our own address is not a building's AP inbox.
update public.invoices set ap_email = null
  where status = 'draft' and lower(ap_email) in ('don@miamiapartmentguy.com', 'doguhankar1@gmail.com');
-- Fill AP email/CC from the building's saved AP contact where the invoice has none.
update public.invoices i set ap_email = c.ap_email, ap_cc_emails = coalesce(c.ap_cc_emails, '{}')
  from public.building_ap_contacts c
  where i.status = 'draft' and i.ap_email is null and c.building_id = i.building_id;

-- 4. Agent splits. Company lead: agent 60 / company 40. Personal lead: agent 80 / company 20.
alter table public.invoices add column if not exists lead_type text not null default 'company'
  check (lead_type in ('company', 'personal'));
-- Seb's four current deals are all his personal leads.
update public.invoices set lead_type = 'personal' where lower(agent_id) = 'seb@miamiapartmentguy.com';
