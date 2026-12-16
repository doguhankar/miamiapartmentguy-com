import { describe, it, expect } from 'vitest'
import { AUTOMATION_ENABLED, CADENCE_DECIDED, ESCALATION_LADDER, followupState } from './collections-followup'
import type { CollectionInvoice } from './collections'

const TODAY = '2026-12-15'

function inv(over: Partial<CollectionInvoice> = {}): CollectionInvoice {
  return {
    id: 1, invoice_number: 'MAG-TEST-001', agent_id: 'a@b.com', building_id: 'b1',
    building_name: 'Test Building', tenant_name: 'Tenant', unit_number: '1',
    amount: 1000, due_date: '2026-12-01', invoice_date: '2026-11-01', status: 'sent',
    ap_email: 'ap@example.com', paid_amount: null, paid_at: null,
    due_date_source: 'building_agreement', due_date_verified: true,
    ...over,
  }
}

describe('safety guards', () => {
  it('automation is off', () => {
    expect(AUTOMATION_ENABLED).toBe(false)
  })

  it('the cadence is still an open decision', () => {
    expect(CADENCE_DECIDED).toBe(false)
  })

  it('only the demand letter rung requires approval', () => {
    const needing = ESCALATION_LADDER.filter(r => r.requiresApproval)
    expect(needing).toHaveLength(1)
    expect(needing[0].dayOffset).toBe(14)
  })

  it('the ladder is ordered and starts on the due date', () => {
    expect(ESCALATION_LADDER[0].dayOffset).toBe(0)
    const offsets = ESCALATION_LADDER.map(r => r.dayOffset)
    expect([...offsets].sort((a, b) => a - b)).toEqual(offsets)
  })
})

describe('when follow-up does not apply', () => {
  it('stops once paid', () => {
    const s = followupState(inv({ paid_at: '2026-12-10', status: 'paid' }), TODAY)
    expect(s.applicable).toBe(false)
    expect(s.reason).toMatch(/paid/i)
  })

  it('never chases a draft', () => {
    expect(followupState(inv({ status: 'draft' }), TODAY).applicable).toBe(false)
  })

  it('never chases an invoice sitting with the broker', () => {
    expect(followupState(inv({ status: 'with_broker' }), TODAY).applicable).toBe(false)
  })

  it('refuses to start a clock on an unverified due date, however old', () => {
    const s = followupState(inv({ due_date: '2026-01-01', due_date_verified: false, due_date_source: 'lease_start_default' }), TODAY)
    expect(s.applicable).toBe(false)
    expect(s.reason).toMatch(/not confirmed/i)
    expect(s.wouldSendToday).toBe(false)
  })
})

describe('the escalation ladder', () => {
  it('points at the due date before it arrives', () => {
    const s = followupState(inv({ due_date: '2026-12-20' }), TODAY)
    expect(s.applicable).toBe(true)
    expect(s.currentStage).toBeNull()
    expect(s.nextDate).toBe('2026-12-20')
    expect(s.wouldSendToday).toBe(false)
  })

  it('sits on the due-today rung on the due date', () => {
    const s = followupState(inv({ due_date: TODAY }), TODAY)
    expect(s.daysOverdue).toBe(0)
    expect(s.currentStage?.dayOffset).toBe(0)
    expect(s.wouldSendToday).toBe(true)
  })

  it('adds corporate accounts payable at 2 days', () => {
    const s = followupState(inv({ due_date: '2026-12-13' }), TODAY)
    expect(s.daysOverdue).toBe(2)
    expect(s.currentStage?.addsRecipients).toMatch(/corporate/i)
  })

  it('adds the regional manager at 4 days', () => {
    const s = followupState(inv({ due_date: '2026-12-11' }), TODAY)
    expect(s.currentStage?.addsRecipients).toMatch(/regional/i)
  })

  it('brings in ownership at 9 days', () => {
    const s = followupState(inv({ due_date: '2026-12-06' }), TODAY)
    expect(s.currentStage?.dayOffset).toBe(9)
    expect(s.currentStage?.addsRecipients).toMatch(/ownership/i)
  })

  it('reaches the demand letter at 14 days and flags approval', () => {
    const s = followupState(inv({ due_date: '2026-12-01' }), TODAY)
    expect(s.daysOverdue).toBe(14)
    expect(s.currentStage?.requiresApproval).toBe(true)
    expect(s.nextStage).toBeNull()
  })

  it('holds at the last rung past 14 days without inventing a new one', () => {
    const s = followupState(inv({ due_date: '2026-10-01' }), TODAY)
    expect(s.currentStage?.dayOffset).toBe(14)
    expect(s.nextStage).toBeNull()
    expect(s.wouldSendToday).toBe(false)
  })

  it('only fires on a rung day under ladder cadence', () => {
    expect(followupState(inv({ due_date: '2026-12-12' }), TODAY).wouldSendToday).toBe(false) // 3 days
    expect(followupState(inv({ due_date: '2026-12-11' }), TODAY).wouldSendToday).toBe(true)  // 4 days
  })

  it('names the next rung and its date', () => {
    const s = followupState(inv({ due_date: '2026-12-13' }), TODAY)
    expect(s.nextStage?.dayOffset).toBe(4)
    expect(s.nextDate).toBe('2026-12-17')
  })
})
