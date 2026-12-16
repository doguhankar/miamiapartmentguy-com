// Collections business logic. Pure functions only — no Supabase, no React, no I/O —
// so every rule below is unit-testable and shared by the page, the API routes and tests.
//
// Three rules drive everything here:
//   1. An invoice is past due only when its due date is VERIFIED against the building's
//      agreement. An unverified due date produces no aging and no past-due balance.
//   2. A payment commitment is a promise, never money. It never reduces a balance.
//   3. Every invoice belongs to exactly one account group, so account totals and the
//      portfolio total are the same number.

export type CollectionStage =
  | 'monitoring' | 'follow_up' | 'promise_to_pay' | 'needs_review' | 'disputed' | 'paused' | 'closed'

export type DueDateSource = 'building_agreement' | 'lease_start_default' | 'manual' | 'unknown'

export type CollectionInvoice = {
  id: number
  invoice_number: string
  agent_id: string
  building_id: string | null
  building_name: string
  tenant_name: string
  unit_number: string
  amount: number
  due_date: string | null
  invoice_date: string
  status: string
  ap_email: string | null
  paid_amount: number | null
  paid_at: string | null
  due_date_source?: DueDateSource | null
  due_date_verified?: boolean | null
  collection_stage?: CollectionStage | null
  collection_owner?: string | null
  sent_at?: string | null
  last_email_at?: string | null
}

export type PaymentRecord = { invoice_id: number; amount: number }

export type Commitment = {
  id: number
  invoice_id: number | null
  ap_email: string | null
  amount: number
  expected_date: string
  status: 'expected' | 'fulfilled' | 'missed' | 'revised' | 'cancelled'
}

export type CollectionTask = {
  id: number
  invoice_id: number | null
  ap_email: string | null
  action: string
  owner_email: string
  due_date: string | null
  status: 'open' | 'done' | 'dismissed'
}

// Invoice states that count toward outstanding receivables. Drafts and with_broker are
// not yet a claim on anyone; void and paid are closed. Stated once, used everywhere, so
// the summary cards, filters and tables cannot drift apart.
export const OUTSTANDING_STATUSES = ['sent', 'acknowledged', 'escalated'] as const
export const OUTSTANDING_STATUSES_LABEL =
  'Sent, acknowledged and in collections. Drafts and invoices with the broker are excluded.'

export const AGING_BUCKETS = ['current', '1-30', '31-60', '61-90', '90+', 'unverified'] as const
export type AgingBucket = (typeof AGING_BUCKETS)[number]

export const AGING_LABEL: Record<AgingBucket, string> = {
  current: 'Current',
  '1-30': '1–30 days',
  '31-60': '31–60 days',
  '61-90': '61–90 days',
  '90+': '90+ days',
  unverified: 'Due date unverified',
}

// ── money ────────────────────────────────────────────────────────────────────
// Sum in integer cents so repeated addition cannot drift (0.1 + 0.2 problems).
export const cents = (n: number) => Math.round(n * 100)
export const fromCents = (c: number) => c / 100
export function sumMoney(values: number[]): number {
  return fromCents(values.reduce((acc, v) => acc + cents(v), 0))
}

// ── dates ────────────────────────────────────────────────────────────────────
export function todayEastern(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date())
}

export function daysBetween(fromIso: string, toIso: string): number {
  const a = Date.UTC(+fromIso.slice(0, 4), +fromIso.slice(5, 7) - 1, +fromIso.slice(8, 10))
  const b = Date.UTC(+toIso.slice(0, 4), +toIso.slice(5, 7) - 1, +toIso.slice(8, 10))
  return Math.round((b - a) / 86400000)
}

// ── due date trust ───────────────────────────────────────────────────────────
// Only 'building_agreement' and an explicit 'manual' confirmation are trustworthy.
// 'lease_start_default' means the invoices_due_date trigger produced the date from
// lease_start + 30 with no agreement behind it, so it is treated as unverified.
export function isDueDateVerified(inv: CollectionInvoice): boolean {
  if (!inv.due_date) return false
  if (inv.due_date_verified === true) return true
  return false
}

export function dueDateNote(inv: CollectionInvoice): string | null {
  if (!inv.due_date) return 'No due date on file'
  if (isDueDateVerified(inv)) return null
  if (inv.due_date_source === 'lease_start_default') return 'Derived from lease start, not an agreement'
  return 'Not confirmed against the building agreement'
}

// ── balances ─────────────────────────────────────────────────────────────────
export function isOutstanding(inv: CollectionInvoice): boolean {
  return (OUTSTANDING_STATUSES as readonly string[]).includes(inv.status) && !inv.paid_at
}

// Invoice total minus everything actually received against it. Never negative: an
// overpayment shows as a zero balance here and is handled as a credit elsewhere.
export function outstandingBalance(inv: CollectionInvoice, payments: PaymentRecord[] = []): number {
  const applied = payments.filter(p => p.invoice_id === inv.id).reduce((acc, p) => acc + cents(p.amount), 0)
  const legacy = inv.paid_amount != null && payments.length === 0 ? cents(inv.paid_amount) : 0
  const balance = cents(inv.amount) - applied - legacy
  return fromCents(Math.max(0, balance))
}

// Past due requires BOTH a verified due date and that date being in the past.
export function isPastDue(inv: CollectionInvoice, today: string): boolean {
  if (!isOutstanding(inv)) return false
  if (!isDueDateVerified(inv) || !inv.due_date) return false
  return daysBetween(inv.due_date, today) > 0
}

export function daysPastDue(inv: CollectionInvoice, today: string): number | null {
  if (!isPastDue(inv, today) || !inv.due_date) return null
  return daysBetween(inv.due_date, today)
}

export function agingBucket(inv: CollectionInvoice, today: string): AgingBucket {
  if (!isDueDateVerified(inv) || !inv.due_date) return 'unverified'
  const days = daysBetween(inv.due_date, today)
  if (days <= 0) return 'current'
  if (days <= 30) return '1-30'
  if (days <= 60) return '31-60'
  if (days <= 90) return '61-90'
  return '90+'
}

// ── portfolio summary ────────────────────────────────────────────────────────
export type CollectionSummary = {
  outstandingTotal: number
  outstandingCount: number
  pastDueTotal: number
  pastDueCount: number
  unverifiedTotal: number
  unverifiedCount: number
  committedTotal: number
  committedCount: number
  openTaskCount: number
  overdueTaskCount: number
  aging: Record<AgingBucket, { total: number; count: number }>
}

export function summarize(
  invoices: CollectionInvoice[],
  opts: { today: string; payments?: PaymentRecord[]; commitments?: Commitment[]; tasks?: CollectionTask[] },
): CollectionSummary {
  const { today, payments = [], commitments = [], tasks = [] } = opts
  const live = invoices.filter(isOutstanding)

  const aging = Object.fromEntries(
    AGING_BUCKETS.map(b => [b, { total: 0, count: 0 }]),
  ) as Record<AgingBucket, { total: number; count: number }>

  let outstandingCents = 0
  let pastDueCents = 0
  let pastDueCount = 0
  let unverifiedCents = 0
  let unverifiedCount = 0

  for (const inv of live) {
    const bal = cents(outstandingBalance(inv, payments))
    outstandingCents += bal
    const bucket = agingBucket(inv, today)
    aging[bucket].total += bal
    aging[bucket].count += 1
    if (isPastDue(inv, today)) {
      pastDueCents += bal
      pastDueCount += 1
    }
    if (bucket === 'unverified') {
      unverifiedCents += bal
      unverifiedCount += 1
    }
  }

  for (const b of AGING_BUCKETS) aging[b].total = fromCents(aging[b].total)

  // Commitments are counted on their own, never netted against a balance.
  const liveIds = new Set(live.map(i => i.id))
  const openCommitments = commitments.filter(
    c => c.status === 'expected' && (c.invoice_id == null || liveIds.has(c.invoice_id)),
  )
  const openTasks = tasks.filter(t => t.status === 'open')

  return {
    outstandingTotal: fromCents(outstandingCents),
    outstandingCount: live.length,
    pastDueTotal: fromCents(pastDueCents),
    pastDueCount,
    unverifiedTotal: fromCents(unverifiedCents),
    unverifiedCount,
    committedTotal: sumMoney(openCommitments.map(c => c.amount)),
    committedCount: openCommitments.length,
    openTaskCount: openTasks.length,
    overdueTaskCount: openTasks.filter(t => t.due_date != null && daysBetween(t.due_date, today) > 0).length,
    aging,
  }
}

// ── account grouping ─────────────────────────────────────────────────────────
// Invoices are grouped ONLY on evidence present in the data: an identical accounts-payable
// email. A shared AP mailbox is evidence of a shared billing contact — it is NOT proof of a
// shared legal debtor, and that distinction is carried on every group as `relationship`.
// Two buildings under the same brand with different AP addresses are NOT merged.
export type AccountGroup = {
  key: string
  label: string
  apEmail: string | null
  relationship: 'shared_ap_contact' | 'single_building' | 'no_ap_contact'
  relationshipNote: string
  invoiceIds: number[]
  buildingNames: string[]
  outstandingTotal: number
  pastDueTotal: number
  invoiceCount: number
  oldestDaysPastDue: number | null
  hasUnverifiedDueDate: boolean
}

const normalizeEmail = (e: string | null | undefined) => (e ?? '').trim().toLowerCase()

export function groupByAccount(
  invoices: CollectionInvoice[],
  opts: { today: string; payments?: PaymentRecord[] },
): AccountGroup[] {
  const { today, payments = [] } = opts
  const live = invoices.filter(isOutstanding)
  const groups = new Map<string, AccountGroup>()

  for (const inv of live) {
    const ap = normalizeEmail(inv.ap_email)
    // No AP contact: the invoice stands alone and is flagged, never folded into another group.
    const key = ap ? `ap:${ap}` : `invoice:${inv.id}`

    let g = groups.get(key)
    if (!g) {
      g = {
        key,
        label: inv.building_name,
        apEmail: ap || null,
        relationship: ap ? 'single_building' : 'no_ap_contact',
        relationshipNote: ap
          ? 'One building on this accounts-payable contact'
          : 'No accounts-payable contact on file — cannot be grouped',
        invoiceIds: [],
        buildingNames: [],
        outstandingTotal: 0,
        pastDueTotal: 0,
        invoiceCount: 0,
        oldestDaysPastDue: null,
        hasUnverifiedDueDate: false,
      }
      groups.set(key, g)
    }

    const bal = outstandingBalance(inv, payments)
    g.invoiceIds.push(inv.id)
    g.invoiceCount += 1
    g.outstandingTotal = sumMoney([g.outstandingTotal, bal])
    if (!g.buildingNames.includes(inv.building_name)) g.buildingNames.push(inv.building_name)
    if (isPastDue(inv, today)) {
      g.pastDueTotal = sumMoney([g.pastDueTotal, bal])
      const d = daysPastDue(inv, today)
      if (d != null && (g.oldestDaysPastDue == null || d > g.oldestDaysPastDue)) g.oldestDaysPastDue = d
    }
    if (!isDueDateVerified(inv)) g.hasUnverifiedDueDate = true
  }

  for (const g of groups.values()) {
    if (g.buildingNames.length > 1) {
      g.relationship = 'shared_ap_contact'
      g.label = g.buildingNames.join(' · ')
      g.relationshipNote =
        `${g.buildingNames.length} buildings share this accounts-payable address. ` +
        'Shared billing contact only — the legal debtor is not confirmed and needs review before a combined claim.'
    }
  }

  return [...groups.values()].sort((a, b) => b.outstandingTotal - a.outstandingTotal)
}

// ── commitments ──────────────────────────────────────────────────────────────
export type CommitmentState = 'fulfilled' | 'missed' | 'due_today' | 'expected' | 'revised' | 'cancelled'

export function commitmentState(c: Commitment, today: string): CommitmentState {
  if (c.status === 'fulfilled') return 'fulfilled'
  if (c.status === 'cancelled') return 'cancelled'
  if (c.status === 'revised') return 'revised'
  if (c.status === 'missed') return 'missed'
  const delta = daysBetween(c.expected_date, today)
  if (delta > 0) return 'missed'
  if (delta === 0) return 'due_today'
  return 'expected'
}

// A commitment is a promise. This exists so the rule is stated in code, not only in prose:
// recording one never changes what an invoice owes.
export function balanceAfterCommitment(
  inv: CollectionInvoice,
  payments: PaymentRecord[],
  _commitment: Commitment,
): number {
  return outstandingBalance(inv, payments)
}
