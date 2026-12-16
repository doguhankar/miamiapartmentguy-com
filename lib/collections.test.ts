import { describe, it, expect } from 'vitest'
import {
  agingBucket, commitmentState, daysPastDue, groupByAccount, isDueDateVerified,
  isPastDue, outstandingBalance, summarize, sumMoney, balanceAfterCommitment,
  type CollectionInvoice, type Commitment, type PaymentRecord,
} from './collections'

const TODAY = '2026-12-15'

function inv(over: Partial<CollectionInvoice> = {}): CollectionInvoice {
  return {
    id: 1,
    invoice_number: 'MAG-TEST-001',
    agent_id: 'agent@example.com',
    building_id: 'b1',
    building_name: 'Test Building',
    tenant_name: 'Test Tenant',
    unit_number: '101',
    amount: 1000,
    due_date: '2026-12-01',
    invoice_date: '2026-11-01',
    status: 'sent',
    ap_email: 'ap@example.com',
    paid_amount: null,
    paid_at: null,
    due_date_source: 'building_agreement',
    due_date_verified: true,
    ...over,
  }
}

describe('money', () => {
  it('sums without floating point drift', () => {
    expect(sumMoney([0.1, 0.2])).toBe(0.3)
    expect(sumMoney([2847, 4120, 2939.45, 4350])).toBe(14256.45)
  })
})

describe('due date trust', () => {
  it('trusts a verified agreement-backed date', () => {
    expect(isDueDateVerified(inv())).toBe(true)
  })

  it('does not trust a date derived from lease start', () => {
    expect(isDueDateVerified(inv({ due_date_source: 'lease_start_default', due_date_verified: false }))).toBe(false)
  })

  it('does not trust a missing date', () => {
    expect(isDueDateVerified(inv({ due_date: null, due_date_verified: true }))).toBe(false)
  })

  it('treats a legacy row with no provenance columns as unverified', () => {
    const legacy = inv({ due_date_source: undefined, due_date_verified: undefined })
    expect(isDueDateVerified(legacy)).toBe(false)
  })
})

describe('past due', () => {
  it('is past due when the date is verified and in the past', () => {
    expect(isPastDue(inv({ due_date: '2026-12-01' }), TODAY)).toBe(true)
    expect(daysPastDue(inv({ due_date: '2026-12-01' }), TODAY)).toBe(14)
  })

  it('is never past due when the due date is unverified, however old', () => {
    const old = inv({ due_date: '2026-01-01', due_date_verified: false, due_date_source: 'lease_start_default' })
    expect(isPastDue(old, TODAY)).toBe(false)
    expect(daysPastDue(old, TODAY)).toBeNull()
  })

  it('is not past due on the due date itself', () => {
    expect(isPastDue(inv({ due_date: TODAY }), TODAY)).toBe(false)
  })

  it('is not past due once paid', () => {
    expect(isPastDue(inv({ paid_at: '2026-12-10', status: 'paid' }), TODAY)).toBe(false)
  })

  it('ignores drafts and invoices sitting with the broker', () => {
    expect(isPastDue(inv({ status: 'draft' }), TODAY)).toBe(false)
    expect(isPastDue(inv({ status: 'with_broker' }), TODAY)).toBe(false)
  })
})

describe('aging buckets', () => {
  it('buckets verified dates by age', () => {
    expect(agingBucket(inv({ due_date: '2026-12-28' }), TODAY)).toBe('current')
    expect(agingBucket(inv({ due_date: '2026-12-01' }), TODAY)).toBe('1-30')
    expect(agingBucket(inv({ due_date: '2026-11-03' }), TODAY)).toBe('31-60')
    expect(agingBucket(inv({ due_date: '2026-10-09' }), TODAY)).toBe('61-90')
    expect(agingBucket(inv({ due_date: '2026-08-01' }), TODAY)).toBe('90+')
  })

  it('puts unverified dates in their own bucket, never in an age band', () => {
    const u = inv({ due_date: '2026-08-01', due_date_verified: false, due_date_source: 'lease_start_default' })
    expect(agingBucket(u, TODAY)).toBe('unverified')
  })

  it('bucket boundaries are inclusive at 30, 60 and 90 days', () => {
    expect(agingBucket(inv({ due_date: '2026-11-15' }), TODAY)).toBe('1-30')
    expect(agingBucket(inv({ due_date: '2026-10-16' }), TODAY)).toBe('31-60')
    expect(agingBucket(inv({ due_date: '2026-09-16' }), TODAY)).toBe('61-90')
  })
})

describe('outstanding balance', () => {
  it('is the full amount when nothing is paid', () => {
    expect(outstandingBalance(inv({ amount: 2847 }))).toBe(2847)
  })

  it('subtracts a partial payment', () => {
    const payments: PaymentRecord[] = [{ invoice_id: 1, amount: 1000 }]
    expect(outstandingBalance(inv({ amount: 2847 }), payments)).toBe(1847)
  })

  it('subtracts several partial payments', () => {
    const payments: PaymentRecord[] = [
      { invoice_id: 1, amount: 1000 },
      { invoice_id: 1, amount: 500.45 },
    ]
    expect(outstandingBalance(inv({ amount: 2847 }), payments)).toBe(1346.55)
  })

  it('ignores payments belonging to another invoice', () => {
    const payments: PaymentRecord[] = [{ invoice_id: 99, amount: 1000 }]
    expect(outstandingBalance(inv({ amount: 2847 }), payments)).toBe(2847)
  })

  it('never goes negative on an overpayment', () => {
    const payments: PaymentRecord[] = [{ invoice_id: 1, amount: 5000 }]
    expect(outstandingBalance(inv({ amount: 2847 }), payments)).toBe(0)
  })

  it('falls back to the legacy paid_amount only when no payment records exist', () => {
    expect(outstandingBalance(inv({ amount: 2847, paid_amount: 847 }))).toBe(2000)
    // Once real payment rows exist they are the source of truth, so the legacy field
    // is not subtracted a second time.
    expect(outstandingBalance(inv({ amount: 2847, paid_amount: 847 }), [{ invoice_id: 1, amount: 847 }])).toBe(2000)
  })
})

describe('summary', () => {
  const portfolio = [
    inv({ id: 1, amount: 2847, due_date: '2026-12-01', due_date_verified: true }),
    inv({ id: 2, amount: 4120, due_date: '2026-12-02', due_date_verified: false, due_date_source: 'lease_start_default' }),
    inv({ id: 3, amount: 2939.45, due_date: '2026-12-03', due_date_verified: true }),
    inv({ id: 4, amount: 4350, due_date: '2026-12-12', due_date_verified: true }),
    inv({ id: 5, amount: 9999, status: 'draft' }),
    inv({ id: 6, amount: 8888, status: 'void' }),
    inv({ id: 7, amount: 7777, status: 'paid', paid_at: '2026-12-01' }),
  ]

  it('counts only outstanding invoice states', () => {
    const s = summarize(portfolio, { today: TODAY })
    expect(s.outstandingCount).toBe(4)
    expect(s.outstandingTotal).toBe(14256.45)
  })

  it('keeps unverified due dates out of past due', () => {
    const s = summarize(portfolio, { today: TODAY })
    expect(s.pastDueCount).toBe(3)
    expect(s.pastDueTotal).toBe(10136.45)
    expect(s.unverifiedCount).toBe(1)
    expect(s.unverifiedTotal).toBe(4120)
  })

  it('aging buckets sum to the outstanding total exactly once', () => {
    const s = summarize(portfolio, { today: TODAY })
    const bucketTotal = sumMoney(Object.values(s.aging).map(b => b.total))
    const bucketCount = Object.values(s.aging).reduce((a, b) => a + b.count, 0)
    expect(bucketTotal).toBe(s.outstandingTotal)
    expect(bucketCount).toBe(s.outstandingCount)
  })

  it('reflects partial payments in the outstanding total', () => {
    const s = summarize(portfolio, { today: TODAY, payments: [{ invoice_id: 1, amount: 847 }] })
    expect(s.outstandingTotal).toBe(13409.45)
  })

  it('counts commitments separately and never nets them against balances', () => {
    const commitments: Commitment[] = [
      { id: 1, invoice_id: 1, ap_email: null, amount: 2000, expected_date: '2026-12-21', status: 'expected' },
      { id: 2, invoice_id: 3, ap_email: null, amount: 2250, expected_date: '2026-12-18', status: 'expected' },
      { id: 3, invoice_id: 4, ap_email: null, amount: 500, expected_date: '2026-12-01', status: 'cancelled' },
    ]
    const s = summarize(portfolio, { today: TODAY, commitments })
    expect(s.committedTotal).toBe(4250)
    expect(s.committedCount).toBe(2)
    // The headline balance is untouched by promises.
    expect(s.outstandingTotal).toBe(14256.45)
  })

  it('counts open and overdue tasks', () => {
    const s = summarize(portfolio, {
      today: TODAY,
      tasks: [
        { id: 1, invoice_id: 1, ap_email: null, action: 'Call AP', owner_email: 'a@b.com', due_date: '2026-12-10', status: 'open' },
        { id: 2, invoice_id: 1, ap_email: null, action: 'Email AP', owner_email: 'a@b.com', due_date: '2026-12-20', status: 'open' },
        { id: 3, invoice_id: 1, ap_email: null, action: 'Done one', owner_email: 'a@b.com', due_date: '2026-12-01', status: 'done' },
      ],
    })
    expect(s.openTaskCount).toBe(2)
    expect(s.overdueTaskCount).toBe(1)
  })
})

describe('account grouping', () => {
  it('groups two buildings that genuinely share an AP address', () => {
    const groups = groupByAccount(
      [
        inv({ id: 1, building_name: 'Tower A', amount: 1000, ap_email: 'ap@mgmt.com' }),
        inv({ id: 2, building_name: 'Tower B', amount: 2000, ap_email: 'AP@Mgmt.com' }),
      ],
      { today: TODAY },
    )
    expect(groups).toHaveLength(1)
    expect(groups[0].relationship).toBe('shared_ap_contact')
    expect(groups[0].outstandingTotal).toBe(3000)
    expect(groups[0].relationshipNote).toContain('legal debtor is not confirmed')
  })

  it('does NOT merge same-brand buildings with different AP addresses', () => {
    const groups = groupByAccount(
      [
        inv({ id: 1, building_name: 'Flow Brickell', amount: 4350, ap_email: 'leasingbrickell@flow.life' }),
        inv({ id: 2, building_name: 'Flow Wynwood', amount: 2939.45, ap_email: 'propertyap@flow.life' }),
      ],
      { today: TODAY },
    )
    expect(groups).toHaveLength(2)
    expect(groups.every(g => g.relationship === 'single_building')).toBe(true)
  })

  it('never folds an invoice with no AP contact into another group', () => {
    const groups = groupByAccount(
      [
        inv({ id: 1, building_name: 'Tower A', amount: 1000, ap_email: null }),
        inv({ id: 2, building_name: 'Tower B', amount: 2000, ap_email: null }),
      ],
      { today: TODAY },
    )
    expect(groups).toHaveLength(2)
    expect(groups.every(g => g.relationship === 'no_ap_contact')).toBe(true)
  })

  it('assigns every invoice to exactly one group, so totals cannot double count', () => {
    const portfolio = [
      inv({ id: 1, building_name: 'A', amount: 1000, ap_email: 'shared@x.com' }),
      inv({ id: 2, building_name: 'B', amount: 2000, ap_email: 'shared@x.com' }),
      inv({ id: 3, building_name: 'C', amount: 3000, ap_email: 'other@x.com' }),
      inv({ id: 4, building_name: 'D', amount: 4000, ap_email: null }),
    ]
    const groups = groupByAccount(portfolio, { today: TODAY })
    const allIds = groups.flatMap(g => g.invoiceIds)
    expect(allIds).toHaveLength(4)
    expect(new Set(allIds).size).toBe(4)
    expect(sumMoney(groups.map(g => g.outstandingTotal)))
      .toBe(summarize(portfolio, { today: TODAY }).outstandingTotal)
  })

  it('reports the oldest past-due age and flags unverified dates in the group', () => {
    const groups = groupByAccount(
      [
        inv({ id: 1, building_name: 'A', amount: 1000, ap_email: 's@x.com', due_date: '2026-11-15', due_date_verified: true }),
        inv({ id: 2, building_name: 'B', amount: 2000, ap_email: 's@x.com', due_date: '2026-12-01', due_date_verified: false, due_date_source: 'lease_start_default' }),
      ],
      { today: TODAY },
    )
    expect(groups[0].oldestDaysPastDue).toBe(30)
    expect(groups[0].hasUnverifiedDueDate).toBe(true)
    // Only the verified invoice contributes to past due.
    expect(groups[0].pastDueTotal).toBe(1000)
    expect(groups[0].outstandingTotal).toBe(3000)
  })
})

describe('commitments are not payments', () => {
  const c: Commitment = { id: 1, invoice_id: 1, ap_email: null, amount: 2000, expected_date: '2026-12-21', status: 'expected' }

  it('leaves the invoice balance untouched', () => {
    const i = inv({ amount: 2847 })
    expect(balanceAfterCommitment(i, [], c)).toBe(2847)
    expect(outstandingBalance(i, [])).toBe(2847)
  })

  it('a commitment covering the full amount still leaves the invoice outstanding', () => {
    const i = inv({ amount: 2000 })
    const full: Commitment = { ...c, amount: 2000 }
    expect(balanceAfterCommitment(i, [], full)).toBe(2000)
    expect(isPastDue(i, TODAY)).toBe(true)
  })

  it('reads an expected date in the future as expected', () => {
    expect(commitmentState({ ...c, expected_date: '2026-12-21' }, TODAY)).toBe('expected')
  })

  it('reads the expected date itself as due today', () => {
    expect(commitmentState({ ...c, expected_date: TODAY }, TODAY)).toBe('due_today')
  })

  it('reads a passed expected date as missed', () => {
    expect(commitmentState({ ...c, expected_date: '2026-12-01' }, TODAY)).toBe('missed')
  })

  it('respects an explicitly recorded status over the date', () => {
    expect(commitmentState({ ...c, expected_date: '2026-12-01', status: 'fulfilled' }, TODAY)).toBe('fulfilled')
    expect(commitmentState({ ...c, expected_date: '2026-12-21', status: 'cancelled' }, TODAY)).toBe('cancelled')
    expect(commitmentState({ ...c, expected_date: '2026-12-21', status: 'revised' }, TODAY)).toBe('revised')
  })
})
