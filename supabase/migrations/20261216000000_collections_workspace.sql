-- Collections workspace: payment commitments, collection tasks, due-date provenance, audit trail.
-- Additive only. No existing row's business data is rewritten; the only backfill writes the new
-- provenance columns, which record how each existing due_date was produced.
--
-- Sending and automated follow-up are NOT enabled by this migration. Nothing here emails anyone.

-- ── 1. Due-date provenance ───────────────────────────────────────────────────
-- A due date is only trustworthy when it came from the building's agreement. Today every
-- due date is produced by the invoices_due_date trigger as lease_start + 30, regardless of
-- what any building actually agreed to. These columns let the workspace tell the difference
-- and keep unverified invoices out of past-due aging.
alter table public.invoices add column if not exists due_date_source text
  not null default 'lease_start_default'
  check (due_date_source in ('building_agreement','lease_start_default','manual','unknown'));
alter table public.invoices add column if not exists due_date_verified boolean not null default false;
alter table public.invoices add column if not exists due_date_verified_by text;
alter table public.invoices add column if not exists due_date_verified_at timestamptz;

-- Collection ownership and stage, separate from the invoice's own status.
alter table public.invoices add column if not exists collection_owner text;
alter table public.invoices add column if not exists collection_stage text
  not null default 'monitoring'
  check (collection_stage in ('monitoring','follow_up','promise_to_pay','needs_review','disputed','paused','closed'));

comment on column public.invoices.due_date_source is
  'Where due_date came from. lease_start_default means the invoices_due_date trigger produced it from lease_start + 30, not from an agreement.';
comment on column public.invoices.due_date_verified is
  'True only when a person confirmed the due date against the building agreement. Past-due aging counts verified due dates only.';

-- Existing rows need no UPDATE: ADD COLUMN ... NOT NULL DEFAULT applies the default to
-- every existing row, so all 29 invoices read 'lease_start_default' / false already. Writing
-- them explicitly would fire invoices_touch and bump updated_at across the table for no gain,
-- so this migration deliberately writes to zero existing rows.

create index if not exists invoices_due_date_verified_idx on public.invoices (due_date_verified, due_date);
create index if not exists invoices_collection_stage_idx on public.invoices (collection_stage);

-- ── 2. Payment commitments ───────────────────────────────────────────────────
-- A promise to pay. Explicitly NOT a payment: nothing here touches paid_at or paid_amount.
create table if not exists public.payment_commitments (
  id                bigint generated always as identity primary key,
  invoice_id        bigint references public.invoices(id) on delete cascade,
  ap_email          text,                       -- account-level commitment when invoice_id is null
  building_id       text,
  amount            numeric(12,2) not null check (amount > 0),
  expected_date     date not null,
  status            text not null default 'expected'
                    check (status in ('expected','fulfilled','missed','revised','cancelled')),
  supersedes_id     bigint references public.payment_commitments(id) on delete set null,
  promised_by_name  text,
  promised_by_email text,
  promised_by_title text,
  source_channel    text check (source_channel in ('email','phone','portal','in_person','other')),
  source_reference  text,                       -- gmail message id, call note id, etc.
  notes             text,
  created_by        text not null,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  resolved_at       timestamptz,
  -- A commitment must attach to something we can chase.
  constraint payment_commitments_target check (invoice_id is not null or ap_email is not null)
);

create index if not exists payment_commitments_invoice_idx on public.payment_commitments (invoice_id);
create index if not exists payment_commitments_open_idx on public.payment_commitments (status, expected_date);
create index if not exists payment_commitments_ap_idx on public.payment_commitments (lower(ap_email));

comment on table public.payment_commitments is
  'Promises to pay. A commitment is never a payment: recording one must not mark an invoice paid or reduce its balance.';

-- ── 3. Collection tasks ──────────────────────────────────────────────────────
-- Manual work only. Nothing in this release creates tasks automatically.
create table if not exists public.collection_tasks (
  id            bigint generated always as identity primary key,
  invoice_id    bigint references public.invoices(id) on delete cascade,
  ap_email      text,
  building_id   text,
  action        text not null,
  details       text,
  owner_email   text not null,
  due_date      date,
  status        text not null default 'open' check (status in ('open','done','dismissed')),
  completed_at  timestamptz,
  completed_by  text,
  created_by    text not null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  -- Stops a double-click or a retried request creating the same task twice.
  dedupe_key    text unique,
  constraint collection_tasks_target check (invoice_id is not null or ap_email is not null)
);

create index if not exists collection_tasks_queue_idx on public.collection_tasks (status, due_date);
create index if not exists collection_tasks_owner_idx on public.collection_tasks (lower(owner_email), status);
create index if not exists collection_tasks_invoice_idx on public.collection_tasks (invoice_id);

-- ── 4. Audit trail ───────────────────────────────────────────────────────────
create table if not exists public.collection_audit (
  id          bigint generated always as identity primary key,
  entity      text not null check (entity in ('invoice','payment_commitment','collection_task')),
  entity_id   bigint not null,
  action      text not null,
  changed_by  text not null,
  before_data jsonb,
  after_data  jsonb,
  created_at  timestamptz not null default now()
);
create index if not exists collection_audit_entity_idx on public.collection_audit (entity, entity_id, created_at desc);

-- ── 5. updated_at ────────────────────────────────────────────────────────────
drop trigger if exists payment_commitments_touch on public.payment_commitments;
create trigger payment_commitments_touch before update on public.payment_commitments
  for each row execute function public.touch_updated_at();

drop trigger if exists collection_tasks_touch on public.collection_tasks;
create trigger collection_tasks_touch before update on public.collection_tasks
  for each row execute function public.touch_updated_at();

-- ── 6. Row level security ────────────────────────────────────────────────────
-- Same shape as invoices: an agent reaches rows attached to their own invoices; the owner
-- reaches everything. Enforced in the database, not only in the UI.
alter table public.payment_commitments enable row level security;
alter table public.collection_tasks    enable row level security;
alter table public.collection_audit    enable row level security;

create or replace function public.is_collections_owner() returns boolean
language sql stable set search_path = public as $$
  select lower(coalesce(auth.jwt() ->> 'email','')) = 'doguhankar1@gmail.com'
$$;

create or replace function public.owns_invoice(p_invoice_id bigint) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.invoices i
     where i.id = p_invoice_id
       and lower(i.agent_id) = lower(coalesce(auth.jwt() ->> 'email',''))
  )
$$;

drop policy if exists payment_commitments_rw on public.payment_commitments;
create policy payment_commitments_rw on public.payment_commitments for all
  using (public.is_collections_owner() or (invoice_id is not null and public.owns_invoice(invoice_id)))
  with check (public.is_collections_owner() or (invoice_id is not null and public.owns_invoice(invoice_id)));

drop policy if exists collection_tasks_rw on public.collection_tasks;
create policy collection_tasks_rw on public.collection_tasks for all
  using (
    public.is_collections_owner()
    or lower(owner_email) = lower(coalesce(auth.jwt() ->> 'email',''))
    or (invoice_id is not null and public.owns_invoice(invoice_id))
  )
  with check (
    public.is_collections_owner()
    or lower(owner_email) = lower(coalesce(auth.jwt() ->> 'email',''))
    or (invoice_id is not null and public.owns_invoice(invoice_id))
  );

-- Audit is append-only to clients: readable by the owner, never updatable or deletable.
drop policy if exists collection_audit_read on public.collection_audit;
create policy collection_audit_read on public.collection_audit for select
  using (public.is_collections_owner());
