import { NextRequest, NextResponse } from 'next/server'
import { authorize, canActOnInvoice, writeAudit, parseAmount, parseDate } from '@/lib/collections-server'

export const runtime = 'nodejs'

// Payment commitments: a building's promise to pay on a date.
//
// This route NEVER marks an invoice paid and never touches paid_at, paid_amount or any
// balance. A promise is not money. It also sends no email: recording a commitment is an
// internal note, and all external communication stays disabled in this release.

export async function POST(request: NextRequest) {
  const auth = await authorize(request)
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const { actor, admin } = auth

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
  if (!body) return NextResponse.json({ error: 'Invalid body' }, { status: 400 })

  const invoiceId = body.invoiceId == null ? null : Number(body.invoiceId)
  const apEmail = typeof body.apEmail === 'string' ? body.apEmail.trim().toLowerCase() : null
  if (invoiceId == null && !apEmail) {
    return NextResponse.json({ error: 'A commitment needs an invoice or an accounts-payable contact' }, { status: 400 })
  }
  if (invoiceId != null && !Number.isInteger(invoiceId)) {
    return NextResponse.json({ error: 'invoiceId must be an integer' }, { status: 400 })
  }

  const amount = parseAmount(body.amount)
  if (amount == null) return NextResponse.json({ error: 'Amount must be a positive number' }, { status: 400 })

  const expectedDate = parseDate(body.expectedDate)
  if (!expectedDate) return NextResponse.json({ error: 'expectedDate must be YYYY-MM-DD' }, { status: 400 })

  if (!(await canActOnInvoice(admin, actor, invoiceId))) {
    return NextResponse.json({ error: 'That invoice belongs to another agent' }, { status: 403 })
  }

  // A commitment must not exceed what is actually owed, or the committed total would
  // overstate what can arrive.
  if (invoiceId != null) {
    const { data: inv } = await admin
      .from('invoices')
      .select('amount,paid_amount,status')
      .eq('id', invoiceId)
      .maybeSingle()
    if (!inv) return NextResponse.json({ error: 'Invoice not found' }, { status: 404 })
    const owed = Math.round((Number(inv.amount) - Number(inv.paid_amount ?? 0)) * 100) / 100
    if (amount > owed) {
      return NextResponse.json({ error: `Commitment of ${amount} exceeds the ${owed} outstanding` }, { status: 409 })
    }
  }

  // Supersede rather than overwrite: an earlier promise stays in the record so a broken
  // one can still be cited later.
  const supersedesId = body.supersedesId == null ? null : Number(body.supersedesId)
  if (supersedesId != null) {
    await admin.from('payment_commitments').update({ status: 'revised', resolved_at: new Date().toISOString() }).eq('id', supersedesId)
  }

  const { data: created, error } = await admin
    .from('payment_commitments')
    .insert({
      invoice_id: invoiceId,
      ap_email: apEmail,
      building_id: typeof body.buildingId === 'string' ? body.buildingId : null,
      amount,
      expected_date: expectedDate,
      status: 'expected',
      supersedes_id: supersedesId,
      promised_by_name: typeof body.promisedByName === 'string' ? body.promisedByName : null,
      promised_by_email: typeof body.promisedByEmail === 'string' ? body.promisedByEmail.toLowerCase() : null,
      promised_by_title: typeof body.promisedByTitle === 'string' ? body.promisedByTitle : null,
      source_channel: typeof body.sourceChannel === 'string' ? body.sourceChannel : null,
      source_reference: typeof body.sourceReference === 'string' ? body.sourceReference : null,
      notes: typeof body.notes === 'string' ? body.notes : null,
      created_by: actor.email,
    })
    .select('*')
    .single()

  if (error || !created) {
    return NextResponse.json({ error: error?.message ?? 'Could not record the commitment' }, { status: 500 })
  }

  await writeAudit(admin, {
    entity: 'payment_commitment',
    entity_id: created.id,
    action: 'created',
    changed_by: actor.email,
    after_data: created,
  })

  return NextResponse.json({ ok: true, commitment: created, invoiceMarkedPaid: false })
}

export async function PATCH(request: NextRequest) {
  const auth = await authorize(request)
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const { actor, admin } = auth

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
  const id = Number(body?.id)
  const status = typeof body?.status === 'string' ? body.status : null
  if (!Number.isInteger(id) || !status) return NextResponse.json({ error: 'id and status required' }, { status: 400 })
  if (!['expected', 'fulfilled', 'missed', 'cancelled'].includes(status)) {
    return NextResponse.json({ error: 'Unsupported status' }, { status: 400 })
  }

  const { data: before } = await admin.from('payment_commitments').select('*').eq('id', id).maybeSingle()
  if (!before) return NextResponse.json({ error: 'Commitment not found' }, { status: 404 })
  if (!(await canActOnInvoice(admin, actor, before.invoice_id))) {
    return NextResponse.json({ error: 'That commitment belongs to another agent' }, { status: 403 })
  }

  // Marking a commitment fulfilled records that the promise was kept. It does NOT record
  // a payment: the invoice balance only moves when a payment is reconciled separately.
  const { data: after, error } = await admin
    .from('payment_commitments')
    .update({
      status,
      resolved_at: status === 'expected' ? null : new Date().toISOString(),
      notes: typeof body?.notes === 'string' ? body.notes : before.notes,
    })
    .eq('id', id)
    .select('*')
    .single()

  if (error || !after) return NextResponse.json({ error: error?.message ?? 'Update failed' }, { status: 500 })

  await writeAudit(admin, {
    entity: 'payment_commitment',
    entity_id: id,
    action: `status:${status}`,
    changed_by: actor.email,
    before_data: before,
    after_data: after,
  })

  return NextResponse.json({ ok: true, commitment: after, invoiceMarkedPaid: false })
}
