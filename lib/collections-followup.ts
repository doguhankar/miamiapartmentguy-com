import { daysBetween, isDueDateVerified, type CollectionInvoice } from '@/lib/collections'

// What drives a follow-up email on an overdue invoice.
//
// NOTHING IN HERE SENDS. This module answers "what would happen, and when" so the
// workspace can show the rule next to each invoice. No cron reads it, no route calls it
// to send, and AUTOMATION_ENABLED stays false until the rules are approved.
//
// The ladder below is not invented: it is the sequence Don actually ran by hand on
// Flow Wynwood MAG-11252026-004 between 10 and 15 December 2026 — chase the AP mailbox,
// then add corporate AP, then the regional manager, then senior leadership, each step
// naming the number of days overdue.

export const AUTOMATION_ENABLED = false

export type LadderRung = {
  stage: number
  dayOffset: number          // days after the due date
  label: string
  addsRecipients: string     // who joins the thread at this rung
  intent: string             // what the message says
  requiresApproval: boolean
}

// WHO gets added as an invoice ages. This part is settled — it mirrors observed practice.
export const ESCALATION_LADDER: LadderRung[] = [
  { stage: 0, dayOffset: 0,  label: 'Due today',        addsRecipients: 'Accounts payable contact', intent: 'Invoice is due today. Confirm receipt and give a payment date.', requiresApproval: false },
  { stage: 1, dayOffset: 2,  label: '2 days late',      addsRecipients: 'Corporate accounts payable', intent: 'State the days late. Ask for confirmation of receipt and a processing date.', requiresApproval: false },
  { stage: 2, dayOffset: 4,  label: '4 days overdue',   addsRecipients: 'Regional manager', intent: 'State the days overdue. Ask the regional manager to confirm where it sits.', requiresApproval: false },
  { stage: 3, dayOffset: 6,  label: '6 days overdue',   addsRecipients: 'No one new', intent: 'Ask directly for confirmation of receipt from the people already on the thread.', requiresApproval: false },
  { stage: 4, dayOffset: 9,  label: '9 days overdue',   addsRecipients: 'Senior leadership / ownership', intent: 'Bring ownership in and ask them to push it through.', requiresApproval: false },
  { stage: 5, dayOffset: 14, label: '14 days overdue',  addsRecipients: 'Broker sends, ownership copied', intent: 'Formal demand letter from the brokerage.', requiresApproval: true },
]

// HOW OFTEN messages go out between rungs is NOT settled. Don asked for one every business
// day; the written brief schedules them further apart. Both are offered here so the choice
// is explicit and visible rather than buried in a cron expression.
export type Cadence = 'daily_business_days' | 'ladder_only'

export const CADENCE_OPTIONS: Record<Cadence, { label: string; description: string }> = {
  daily_business_days: {
    label: 'Every business day',
    description: 'A message each business day once the invoice is past due, consolidated per account so one accounts-payable contact gets one email covering all their invoices, not one per invoice.',
  },
  ladder_only: {
    label: 'On the ladder only',
    description: 'A message only on the days in the escalation ladder: due date, then 2, 4, 6, 9 and 14 days overdue.',
  },
}

export const CADENCE_DEFAULT: Cadence = 'ladder_only'
export const CADENCE_DECIDED = false   // flips to true once Don picks one

export type FollowupState = {
  applicable: boolean
  reason: string
  daysOverdue: number | null
  currentStage: LadderRung | null
  nextStage: LadderRung | null
  nextDate: string | null
  wouldSendToday: boolean
}

function addDays(iso: string, n: number): string {
  const d = new Date(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10) + n))
  return d.toISOString().slice(0, 10)
}

// What the engine WOULD do for this invoice today, if it were switched on.
export function followupState(inv: CollectionInvoice, today: string): FollowupState {
  const none = (reason: string): FollowupState => ({
    applicable: false, reason, daysOverdue: null, currentStage: null, nextStage: null, nextDate: null, wouldSendToday: false,
  })

  if (inv.paid_at) return none('Paid — follow-up stops')
  if (!['sent', 'acknowledged', 'escalated'].includes(inv.status)) return none(`Not chased while status is "${inv.status}"`)

  // The rule that matters most: an unverified due date cannot start a clock. Chasing a
  // building over a deadline nobody agreed to is how a good relationship gets burned.
  if (!isDueDateVerified(inv) || !inv.due_date) {
    return none('Due date not confirmed against the building agreement — no follow-up until it is')
  }

  const daysOverdue = daysBetween(inv.due_date, today)
  if (daysOverdue < 0) {
    const first = ESCALATION_LADDER[0]
    return {
      applicable: true,
      reason: `Not yet due. First contact on ${inv.due_date}.`,
      daysOverdue,
      currentStage: null,
      nextStage: first,
      nextDate: inv.due_date,
      wouldSendToday: false,
    }
  }

  const reached = ESCALATION_LADDER.filter(r => r.dayOffset <= daysOverdue)
  const current = reached.length ? reached[reached.length - 1] : null
  const next = ESCALATION_LADDER.find(r => r.dayOffset > daysOverdue) ?? null

  return {
    applicable: true,
    reason: current
      ? `${daysOverdue} days overdue — at "${current.label}"`
      : `${daysOverdue} days overdue`,
    daysOverdue,
    currentStage: current,
    nextStage: next,
    nextDate: next ? addDays(inv.due_date, next.dayOffset) : null,
    // On the ladder, a send only lands on a rung day. Daily cadence would send every
    // business day once overdue.
    wouldSendToday: ESCALATION_LADDER.some(r => r.dayOffset === daysOverdue),
  }
}
