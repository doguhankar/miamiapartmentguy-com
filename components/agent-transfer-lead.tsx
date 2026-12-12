'use client'

import { useState } from 'react'
import { createClient } from '@/lib/supabase/client'

type Agent = { email: string; display_name: string }

type TransferResult = {
  ok: boolean
  lead_id: number
  from_agent: string | null
  to_agent: string
  invoices_moved: number
  invoice_ids: number[]
  unchanged: boolean
}

export type LeadTransferDone = {
  leadId: string | number
  toAgent: string
  toName: string
  invoicesMoved: number
  pdfFailures: number
}

const OWNER = 'doguhankar1@gmail.com'

export default function AgentTransferLead({
  leadId,
  leadName,
  currentAgentId,
  viewerEmail,
  onDone,
  onError,
}: {
  leadId: string | number
  leadName: string
  currentAgentId: string | null
  viewerEmail: string | null | undefined
  onDone: (done: LeadTransferDone) => void
  onError: (message: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [agents, setAgents] = useState<Agent[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [target, setTarget] = useState('')
  const [note, setNote] = useState('')
  const [submitting, setSubmitting] = useState(false)

  if ((viewerEmail ?? '').toLowerCase() !== OWNER) return null

  const current = (currentAgentId ?? '').toLowerCase()

  const openPanel = async () => {
    setOpen(true)
    setTarget('')
    setNote('')
    setLoadError(null)
    setLoading(true)
    try {
      const sb = createClient()
      const { data, error } = await sb.rpc('list_transfer_agents')
      if (error) throw error
      const list = ((data ?? []) as Agent[]).filter(a => (a.email ?? '').toLowerCase() !== current)
      setAgents(list)
      if (list.length === 0) setLoadError('No other agents to transfer to')
    } catch {
      setAgents([])
      setLoadError("Couldn't load agents")
    } finally {
      setLoading(false)
    }
  }

  const close = () => {
    if (submitting) return
    setOpen(false)
  }

  const submit = async () => {
    if (!target || submitting) return
    const toName = agents?.find(a => a.email === target)?.display_name ?? target
    if (!window.confirm(`Transfer ${leadName} to ${toName}? Any invoices on this lead move too.`)) return
    const leadIdNum = Number(leadId)
    if (!Number.isInteger(leadIdNum)) { onError('Invalid lead id'); return }
    setSubmitting(true)
    try {
      const sb = createClient()
      const { data, error } = await sb.rpc('transfer_lead', {
        p_lead_id: leadIdNum,
        p_to_agent: target,
        p_note: note.trim() || null,
      })
      if (error) throw error
      const result = data as TransferResult | null
      if (!result?.ok) throw new Error('Transfer failed')
      if (result.unchanged) {
        setOpen(false)
        onError(`${leadName} is already assigned to ${toName}`)
        return
      }

      // Invoice PDFs are stored under the agent's folder, so rebuild each moved invoice's PDF.
      // A PDF failure never undoes the transfer — it's reported so it can be regenerated from /agent/invoices.
      let pdfFailures = 0
      const ids = Array.isArray(result.invoice_ids) ? result.invoice_ids : []
      if (ids.length > 0) {
        const { data: sess } = await sb.auth.getSession()
        const token = sess.session?.access_token ?? ''
        for (const invoiceId of ids) {
          try {
            const res = await fetch('/api/invoices/regenerate-pdf', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
              body: JSON.stringify({ invoiceId }),
            })
            if (!res.ok) pdfFailures++
          } catch {
            pdfFailures++
          }
        }
      }

      setOpen(false)
      onDone({ leadId, toAgent: result.to_agent, toName, invoicesMoved: result.invoices_moved ?? 0, pdfFailures })
    } catch (err) {
      const msg = err instanceof Error ? err.message : typeof err === 'object' && err && 'message' in err ? String((err as { message: unknown }).message) : 'Transfer failed'
      onError(msg.includes('not_authorized') ? 'Only Don can transfer leads' : msg.includes('agent_not_approved') ? 'That agent is not approved' : msg.includes('lead_not_found') ? 'Lead not found' : `Transfer failed: ${msg}`)
    } finally {
      setSubmitting(false)
    }
  }

  const pill = { border: 0, borderRadius: 999, padding: '8px 14px', fontSize: 12.5, fontWeight: 600, cursor: 'pointer' } as const

  return (
    <>
      <button onClick={openPanel} style={{ ...pill, background: '#EEF2FF', color: '#3B4CCA' }}>
        ⇄ Transfer
      </button>

      {open && (
        <div
          onClick={close}
          style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.35)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}
        >
          <div
            onClick={e => e.stopPropagation()}
            style={{ background: '#fff', borderRadius: 16, padding: 20, width: '100%', maxWidth: 360, boxShadow: '0 12px 40px rgba(0,0,0,0.2)' }}
          >
            <div style={{ fontSize: 15, fontWeight: 700, marginBottom: 4 }}>Transfer lead</div>
            <div style={{ fontSize: 12.5, color: '#717171', marginBottom: 14 }}>{leadName}</div>

            {loading ? (
              <div style={{ fontSize: 13, color: '#717171', padding: '10px 0' }}>Loading agents…</div>
            ) : loadError ? (
              <div style={{ fontSize: 13, color: '#D9534F', padding: '10px 0' }}>{loadError}</div>
            ) : (
              <>
                <select
                  value={target}
                  onChange={e => setTarget(e.target.value)}
                  disabled={submitting}
                  style={{ width: '100%', padding: '9px 10px', borderRadius: 10, border: '1px solid #EBEBEB', fontSize: 13.5, marginBottom: 10 }}
                >
                  <option value="">Choose an agent…</option>
                  {(agents ?? []).map(a => (
                    <option key={a.email} value={a.email}>{a.display_name}</option>
                  ))}
                </select>
                <input
                  value={note}
                  onChange={e => setNote(e.target.value)}
                  disabled={submitting}
                  placeholder="Note (optional)"
                  style={{ width: '100%', padding: '9px 10px', borderRadius: 10, border: '1px solid #EBEBEB', fontSize: 13.5, marginBottom: 14, boxSizing: 'border-box' }}
                />
              </>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button onClick={close} disabled={submitting} style={{ ...pill, background: 'transparent', color: '#717171', border: '1px solid #EBEBEB' }}>
                Cancel
              </button>
              <button
                onClick={submit}
                disabled={!target || submitting || loading || !!loadError}
                style={{ ...pill, background: '#E0447B', color: '#fff', opacity: !target || submitting || loading || loadError ? 0.5 : 1, cursor: submitting ? 'wait' : 'pointer' }}
              >
                {submitting ? 'Transferring…' : 'Transfer'}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
