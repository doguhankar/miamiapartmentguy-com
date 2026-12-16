import { NextRequest, NextResponse } from 'next/server'
import { authorize, canActOnInvoice, writeAudit, parseDate } from '@/lib/collections-server'
import { createHash } from 'crypto'

export const runtime = 'nodejs'

// Collection tasks: the manual work queue. Nothing here creates tasks automatically and
// nothing here sends email — automated rules stay off until the team approves them.

// Repeated submits (double-click, client retry) collapse onto the same row rather than
// creating duplicates.
function dedupeKey(parts: (string | number | null)[]) {
  return createHash('sha256').update(parts.map(p => String(p ?? '')).join('|')).digest('hex').slice(0, 32)
}

export async function POST(request: NextRequest) {
  const auth = await authorize(request)
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const { actor, admin } = auth

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
  if (!body) return NextResponse.json({ error: 'Invalid body' }, { status: 400 })

  const invoiceId = body.invoiceId == null ? null : Number(body.invoiceId)
  const apEmail = typeof body.apEmail === 'string' ? body.apEmail.trim().toLowerCase() : null
  const action = typeof body.action === 'string' ? body.action.trim() : ''
  if (!action) return NextResponse.json({ error: 'action required' }, { status: 400 })
  if (invoiceId == null && !apEmail) {
    return NextResponse.json({ error: 'A task needs an invoice or an accounts-payable contact' }, { status: 400 })
  }
  if (!(await canActOnInvoice(admin, actor, invoiceId))) {
    return NextResponse.json({ error: 'That invoice belongs to another agent' }, { status: 403 })
  }

  // Agents may only assign work to themselves; the owner may assign to anyone.
  const requestedOwner = typeof body.ownerEmail === 'string' ? body.ownerEmail.toLowerCase() : actor.email
  if (!actor.isOwner && requestedOwner !== actor.email) {
    return NextResponse.json({ error: 'You can only assign tasks to yourself' }, { status: 403 })
  }

  const dueDate = parseDate(body.dueDate)
  const key = dedupeKey([invoiceId, apEmail, action, requestedOwner, dueDate])

  const { data: existing } = await admin.from('collection_tasks').select('*').eq('dedupe_key', key).maybeSingle()
  if (existing) return NextResponse.json({ ok: true, task: existing, deduped: true })

  const { data: created, error } = await admin
    .from('collection_tasks')
    .insert({
      invoice_id: invoiceId,
      ap_email: apEmail,
      building_id: typeof body.buildingId === 'string' ? body.buildingId : null,
      action,
      details: typeof body.details === 'string' ? body.details : null,
      owner_email: requestedOwner,
      due_date: dueDate,
      status: 'open',
      created_by: actor.email,
      dedupe_key: key,
    })
    .select('*')
    .single()

  if (error || !created) {
    // A concurrent identical insert lost the race on the unique key; return the winner.
    if (error?.code === '23505') {
      const { data: winner } = await admin.from('collection_tasks').select('*').eq('dedupe_key', key).maybeSingle()
      if (winner) return NextResponse.json({ ok: true, task: winner, deduped: true })
    }
    return NextResponse.json({ error: error?.message ?? 'Could not create the task' }, { status: 500 })
  }

  await writeAudit(admin, { entity: 'collection_task', entity_id: created.id, action: 'created', changed_by: actor.email, after_data: created })
  return NextResponse.json({ ok: true, task: created })
}

export async function PATCH(request: NextRequest) {
  const auth = await authorize(request)
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const { actor, admin } = auth

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
  const id = Number(body?.id)
  const status = typeof body?.status === 'string' ? body.status : null
  if (!Number.isInteger(id) || !status) return NextResponse.json({ error: 'id and status required' }, { status: 400 })
  if (!['open', 'done', 'dismissed'].includes(status)) {
    return NextResponse.json({ error: 'Unsupported status' }, { status: 400 })
  }

  const { data: before } = await admin.from('collection_tasks').select('*').eq('id', id).maybeSingle()
  if (!before) return NextResponse.json({ error: 'Task not found' }, { status: 404 })

  const ownsTask = before.owner_email?.toLowerCase() === actor.email
  if (!actor.isOwner && !ownsTask && !(await canActOnInvoice(admin, actor, before.invoice_id))) {
    return NextResponse.json({ error: 'That task belongs to someone else' }, { status: 403 })
  }

  const { data: after, error } = await admin
    .from('collection_tasks')
    .update({
      status,
      // Reopening clears the completion record rather than leaving a stale one behind.
      completed_at: status === 'open' ? null : new Date().toISOString(),
      completed_by: status === 'open' ? null : actor.email,
    })
    .eq('id', id)
    .select('*')
    .single()

  if (error || !after) return NextResponse.json({ error: error?.message ?? 'Update failed' }, { status: 500 })

  await writeAudit(admin, {
    entity: 'collection_task',
    entity_id: id,
    action: `status:${status}`,
    changed_by: actor.email,
    before_data: before,
    after_data: after,
  })

  return NextResponse.json({ ok: true, task: after })
}
