-- Two-way sync between a closed deal in the CRM (leads) and its invoice.
-- Edit tenant, building, unit, lease start, term, or commission on either side and the
-- other side follows. Voided invoices are left alone. The pg_trigger_depth guard stops
-- the two triggers from bouncing off each other.

alter table public.invoices add column if not exists pdf_stale boolean not null default false;

create or replace function public.sync_lead_to_invoices() returns trigger
language plpgsql set search_path = public as $$
begin
  if pg_trigger_depth() > 1 then return new; end if;
  update public.invoices i set
    tenant_name       = coalesce(nullif(trim(new.name), ''), i.tenant_name),
    building_name     = coalesce(nullif(trim(new.building_name), ''), i.building_name),
    building_id       = coalesce(new.building_id, i.building_id),
    unit_number       = coalesce(nullif(trim(new.unit), ''), i.unit_number),
    lease_start       = coalesce(new.lease_start, i.lease_start),
    lease_term_months = coalesce(new.lease_term_months, i.lease_term_months),
    amount            = case when new.commission_actual > 0 then new.commission_actual else i.amount end,
    pdf_stale         = true,
    updated_at        = now()
  where i.lead_id = new.id
    and i.status <> 'void'
    and (
      i.tenant_name       is distinct from coalesce(nullif(trim(new.name), ''), i.tenant_name) or
      i.building_name     is distinct from coalesce(nullif(trim(new.building_name), ''), i.building_name) or
      i.building_id       is distinct from coalesce(new.building_id, i.building_id) or
      i.unit_number       is distinct from coalesce(nullif(trim(new.unit), ''), i.unit_number) or
      i.lease_start       is distinct from coalesce(new.lease_start, i.lease_start) or
      i.lease_term_months is distinct from coalesce(new.lease_term_months, i.lease_term_months) or
      (new.commission_actual > 0 and i.amount is distinct from new.commission_actual)
    );
  return new;
end $$;

drop trigger if exists leads_sync_invoices on public.leads;
create trigger leads_sync_invoices after update of name, building_name, building_id, unit, lease_start, lease_term_months, commission_actual
  on public.leads for each row execute function public.sync_lead_to_invoices();

create or replace function public.sync_invoice_to_lead() returns trigger
language plpgsql set search_path = public as $$
begin
  if pg_trigger_depth() > 1 or new.lead_id is null or new.status = 'void' then return new; end if;
  update public.leads l set
    name              = new.tenant_name,
    building_name     = new.building_name,
    building_id       = coalesce(new.building_id, l.building_id),
    unit              = new.unit_number,
    lease_start       = new.lease_start,
    lease_term_months = new.lease_term_months,
    commission_actual = new.amount
  where l.id = new.lead_id
    and (
      l.name              is distinct from new.tenant_name or
      l.building_name     is distinct from new.building_name or
      l.building_id       is distinct from coalesce(new.building_id, l.building_id) or
      l.unit              is distinct from new.unit_number or
      l.lease_start       is distinct from new.lease_start or
      l.lease_term_months is distinct from new.lease_term_months or
      l.commission_actual is distinct from new.amount
    );
  -- Content changed after the PDF was made: flag it so the page asks for a regenerate.
  if (old.tenant_name, old.building_name, old.unit_number, old.lease_start, old.lease_term_months, old.amount)
     is distinct from (new.tenant_name, new.building_name, new.unit_number, new.lease_start, new.lease_term_months, new.amount) then
    update public.invoices set pdf_stale = true where id = new.id;
  end if;
  return new;
end $$;

drop trigger if exists invoices_sync_lead on public.invoices;
create trigger invoices_sync_lead after update of tenant_name, building_name, building_id, unit_number, lease_start, lease_term_months, amount
  on public.invoices for each row execute function public.sync_invoice_to_lead();
