-- Lease start (when the lease begins/was signed) and move-in date are not the same thing,
-- and neither is the tour date (not tracked on invoices). The due-date-from-lease-start
-- trigger and the move-in pill were both keyed off lease_start, which was wrong whenever a
-- tenant's real move-in differs from their lease start. Give move-in its own column and
-- re-point everything that cares about "did they move in yet" at it instead.

alter table public.invoices add column if not exists move_in_date date;

-- Backfill: lease_start is the best signal we have for existing rows; agents can correct
-- individual invoices (like Lonie's) where the real move-in date differs.
update public.invoices
set move_in_date = lease_start
where move_in_date is null and lease_start is not null;

-- Due date is 30 days after move-in, not 30 days after lease start.
create or replace function public.set_invoice_due_date()
returns trigger
language plpgsql
as $$
begin
  if new.move_in_date is not null then
    new.due_date := new.move_in_date + 30;
  end if;
  return new;
end;
$$;

drop trigger if exists invoices_due_date on public.invoices;
create trigger invoices_due_date
before insert or update of move_in_date on public.invoices
for each row execute function public.set_invoice_due_date();

-- Data fix: Lonie's lease_start (11/21) was the tour/lease-signing date, not move-in.
-- Her actual move-in date is 12/17 — correcting it here fires the trigger above and
-- moves her due date to 1/16/2027 automatically.
update public.invoices set move_in_date = '2026-12-17' where tenant_name = 'Lonie';
