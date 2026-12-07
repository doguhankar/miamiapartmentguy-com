-- Invoice due date is always 30 days after the tenant's lease start (move-in), never
-- 30 days after the invoice was drafted. Enforce it with a trigger so it can't drift
-- again (CRM edits, manual fixes, future sync), and backfill existing rows.

create or replace function public.set_invoice_due_date()
returns trigger
language plpgsql
as $$
begin
  if new.lease_start is not null then
    new.due_date := new.lease_start + 30;
  end if;
  return new;
end;
$$;

drop trigger if exists invoices_due_date on public.invoices;
create trigger invoices_due_date
before insert or update of lease_start on public.invoices
for each row execute function public.set_invoice_due_date();

update public.invoices
set due_date = lease_start + 30
where lease_start is not null and due_date is distinct from (lease_start + 30);

-- Data fix: Serena Montana's unit was entered as n/a; it's actually 307.
update public.invoices set unit_number = '307' where tenant_name = 'Serena Montana' and unit_number = 'n/a';
