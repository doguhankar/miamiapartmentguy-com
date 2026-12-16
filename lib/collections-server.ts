import type { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'

// Server-side auth for the collections routes. Mirrors app/api/invoices/send/route.ts:
// a bearer token identifies the user, the allowlist decides whether they may act at all,
// and row-level security in the database decides which rows they may touch. The UI never
// decides authorization on its own.

export const OWNER_EMAIL = 'doguhankar1@gmail.com'

export type Actor = { email: string; isOwner: boolean }

export async function authorize(
  request: NextRequest,
): Promise<{ actor: Actor; admin: ReturnType<typeof createAdminClient> } | { error: string; status: number }> {
  const admin = createAdminClient()
  const accessToken = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '')
  if (!accessToken) return { error: 'Unauthorized', status: 401 }

  const { data: userData, error: userError } = await admin.auth.getUser(accessToken)
  const email = userData.user?.email?.toLowerCase()
  if (userError || !email) return { error: 'Unauthorized', status: 401 }

  const { data: allowed } = await admin
    .from('agent_allowlist')
    .select('email')
    .ilike('email', email)
    .eq('approved', true)
    .limit(1)
  if (!allowed?.length) return { error: 'Forbidden', status: 403 }

  return { actor: { email, isOwner: email === OWNER_EMAIL }, admin }
}

// An agent may act on an invoice they own; the owner may act on any. Checked on the server
// as well as by RLS, so a missing policy cannot silently widen access.
export async function canActOnInvoice(
  admin: ReturnType<typeof createAdminClient>,
  actor: Actor,
  invoiceId: number | null,
): Promise<boolean> {
  if (actor.isOwner) return true
  if (invoiceId == null) return false
  const { data } = await admin.from('invoices').select('agent_id').eq('id', invoiceId).maybeSingle()
  return (data?.agent_id ?? '').toLowerCase() === actor.email
}

export async function writeAudit(
  admin: ReturnType<typeof createAdminClient>,
  entry: {
    entity: 'invoice' | 'payment_commitment' | 'collection_task'
    entity_id: number
    action: string
    changed_by: string
    before_data?: unknown
    after_data?: unknown
  },
) {
  // Audit failures must never swallow the operation they describe, but they are logged.
  const { error } = await admin.from('collection_audit').insert({
    entity: entry.entity,
    entity_id: entry.entity_id,
    action: entry.action,
    changed_by: entry.changed_by,
    before_data: entry.before_data ?? null,
    after_data: entry.after_data ?? null,
  })
  if (error) console.error('[collections] audit write failed', error.message)
}

// Money arriving from a client is untrusted. Accept a positive amount with at most two
// decimal places and nothing else.
export function parseAmount(raw: unknown): number | null {
  const n = typeof raw === 'string' ? Number(raw.replace(/[$,\s]/g, '')) : Number(raw)
  if (!Number.isFinite(n) || n <= 0) return null
  return Math.round(n * 100) / 100
}

export function parseDate(raw: unknown): string | null {
  return typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : null
}
