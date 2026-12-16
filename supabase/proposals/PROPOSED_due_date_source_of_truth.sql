-- ╔════════════════════════════════════════════════════════════════════════════╗
-- ║  PROPOSAL — NOT A MIGRATION. Deliberately outside supabase/migrations/ so  ║
-- ║  it cannot run with `supabase db push`. Requires Don's approval and a      ║
-- ║  confirmed set of building payment terms before any of it is applied.      ║
-- ╚════════════════════════════════════════════════════════════════════════════╝
--
-- THE CONFLICT
--
-- Live in production right now (verified against pg_trigger, enabled):
--
--     CREATE TRIGGER invoices_due_date
--       BEFORE INSERT OR UPDATE OF lease_start ON public.invoices
--       FOR EACH ROW EXECUTE FUNCTION set_invoice_due_date()
--
-- set_invoice_due_date() sets due_date := lease_start + 30 unconditionally, for every
-- building, with no reference to any agreement. The collections requirement is the
-- opposite: a due date must come from an established agreement, and a deadline must
-- never be invented from a lease date or other proxy.
--
-- IMPACT
--
--   * Every due_date on all 29 invoices was produced this way. None is agreement-backed.
--   * Past-due aging computed from these dates is an assumption, not a contractual fact.
--   * Editing lease_start on a closed deal silently moves the due date, including on
--     invoices already sent to a building under a different date.
--   * The CRM sync trigger writes lease_start, so a CRM edit can move a due date too.
--
-- INTERIM HANDLING (already live, no approval needed)
--
--   The 20261216000000 migration adds due_date_source / due_date_verified and labels
--   every existing row 'lease_start_default' / false. The collections workspace keeps
--   unverified invoices out of past-due aging and shows them under "Due date unverified".
--   That makes the problem visible without touching a single historical due date.
--
-- ── Step 1. Make the trigger seed-only instead of authoritative ──────────────
-- Only fills a due date when there isn't one, and never overwrites a verified date.
-- Run only after Don confirms that lease_start + 30 is the right default for buildings
-- whose terms have not yet been collected.

create or replace function public.set_invoice_due_date()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  -- Never touch a due date a person has verified against the building agreement.
  if coalesce(new.due_date_verified, false) then
    return new;
  end if;

  -- Seed a default only when there is nothing there. Do not overwrite on later edits.
  if new.due_date is null and new.lease_start is not null then
    new.due_date := new.lease_start + 30;
    new.due_date_source := 'lease_start_default';
    new.due_date_verified := false;
  end if;

  return new;
end;
$$;

-- ── Step 2. Allow a due date to be genuinely unknown ─────────────────────────
-- Requires due_date to be nullable. An invoice with a null due date is outstanding but
-- never past due, which is the defensible position when no agreement is on file.
--
--   alter table public.invoices alter column due_date drop not null;
--
-- Left commented: it relaxes a constraint and should be applied deliberately.

-- ── Step 3. Per-building terms (future) ──────────────────────────────────────
-- Once a building_commission_rules table exists, the seed above reads term length and
-- clock trigger (lease signing / move-in / invoice acceptance) from the rule for that
-- building instead of the hardcoded 30 days, and marks due_date_source
-- 'building_agreement' with due_date_verified true.

-- ── Step 4. Data repair, invoice by invoice, by a person ─────────────────────
-- No bulk UPDATE is proposed. Each invoice's due date gets confirmed against its
-- building's agreement in the workspace, which writes due_date_source,
-- due_date_verified, due_date_verified_by and due_date_verified_at and records the
-- change in collection_audit. Nothing is rewritten in bulk and nothing is guessed.
