import { NextRequest, NextResponse } from 'next/server'
import { authorize, canActOnInvoice } from '@/lib/collections-server'
import { fetchInvoiceThread, GmailReadError, GMAIL_READ_SCOPE } from '@/lib/gmail-read'
import { INVOICE_AGENTS } from '@/lib/invoice-agents'

export const runtime = 'nodejs'
export const maxDuration = 30

// GET /api/collections/thread?invoiceId=123
// Returns the full Gmail conversation for an invoice: what we sent AND what the building
// replied. Read-only — this route cannot send, reply to or modify anything.

const TEAM_LEAD_MAILBOX = 'don@miamiapartmentguy.com'

export async function GET(request: NextRequest) {
  const auth = await authorize(request)
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const { actor, admin } = auth

  const invoiceId = Number(request.nextUrl.searchParams.get('invoiceId'))
  if (!Number.isInteger(invoiceId)) return NextResponse.json({ error: 'invoiceId required' }, { status: 400 })

  if (!(await canActOnInvoice(admin, actor, invoiceId))) {
    return NextResponse.json({ error: 'That invoice belongs to another agent' }, { status: 403 })
  }

  const { data: inv } = await admin
    .from('invoices')
    .select('id,invoice_number,agent_id,gmail_thread_id,status')
    .eq('id', invoiceId)
    .maybeSingle()
  if (!inv) return NextResponse.json({ error: 'Invoice not found' }, { status: 404 })

  if (!inv.gmail_thread_id) {
    return NextResponse.json({
      code: 'NO_THREAD',
      invoiceNumber: inv.invoice_number,
      message: inv.status === 'sent'
        ? 'This invoice is marked sent but carries no Gmail thread, so either it was sent outside CasaOS or it was never sent. Worth confirming before chasing payment.'
        : 'No invoice email has been sent for this invoice yet.',
    })
  }

  // The thread lives in the mailbox that sent it. Invoices are usually sent by the team
  // lead even on another agent's deal, so try the deal owner's mailbox then fall back.
  const agentMailbox = INVOICE_AGENTS[(inv.agent_id ?? '').toLowerCase()]?.email?.toLowerCase()
  const candidates = [...new Set([agentMailbox, TEAM_LEAD_MAILBOX].filter(Boolean))] as string[]

  let lastError: GmailReadError | null = null
  for (const mailbox of candidates) {
    try {
      const thread = await fetchInvoiceThread(inv.gmail_thread_id, mailbox)
      return NextResponse.json({ code: 'OK', invoiceNumber: inv.invoice_number, mailbox, ...thread })
    } catch (err) {
      if (!(err instanceof GmailReadError)) throw err
      lastError = err
      // Only a missing thread is worth retrying in another mailbox; a scope or config
      // problem will fail identically everywhere.
      if (err.code !== 'THREAD_NOT_FOUND') break
    }
  }

  if (lastError?.code === 'GMAIL_SCOPE_MISSING') {
    return NextResponse.json({
      code: 'GMAIL_SCOPE_MISSING',
      invoiceNumber: inv.invoice_number,
      message:
        'Reading conversations needs the Gmail read-only scope on the service account. ' +
        `Add ${GMAIL_READ_SCOPE} to the domain-wide delegation for this service account in Google Workspace admin ` +
        '(Security → Access and data control → API controls → Domain-wide delegation), then reload. ' +
        'Sending already works; only reading is blocked.',
    }, { status: 200 })
  }

  return NextResponse.json({
    code: lastError?.code ?? 'GMAIL_ERROR',
    invoiceNumber: inv.invoice_number,
    message: lastError?.message ?? 'Could not read the conversation',
  }, { status: 200 })
}
