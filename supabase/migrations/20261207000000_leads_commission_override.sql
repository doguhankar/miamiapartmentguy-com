-- Persist the Deal Info "Commission $ (override)" field so it survives reloads.
alter table public.leads add column if not exists commission_override numeric;
