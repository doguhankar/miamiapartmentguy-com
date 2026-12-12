"use client"

import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { computeCommission } from '@/lib/lead-commission'

export type DossierLead = {
  id: string
  first: string
  last: string
  phone: string
  email: string
  notes: string
  budget: string
  beds: string
  move: string
  area: string
  lastContacted: Date
  deal: { building: string; unit: string; tour: string; leaseStart: string; leaseTerm: string; marketRent: string; invoiceEst: string; commissionOverride: string }
  guestCard: { status: 'idle' | 'sending' | 'sent' | 'error'; sentAt: string | null; error: string | null }
}

type Building = { id: string; name: string; neighborhood: string | null; contact_emails: string[] | null; commission: string | null }

type Deal = DossierLead['deal']
type DealKey = 'building' | 'unit' | 'tour' | 'leaseStart' | 'leaseTerm' | 'marketRent' | 'commissionOverride'
type FieldKey = Exclude<DealKey, 'commissionOverride'>

const DEAL_FIELDS: { key: FieldKey; label: string; column: string; type: 'text' | 'date' | 'number'; placeholder?: string; required?: boolean }[] = [
  { key: 'building', label: 'Building', column: 'building_name', type: 'text', placeholder: 'Building name', required: true },
  { key: 'unit', label: 'Unit', column: 'unit', type: 'text', placeholder: 'e.g. 1204' },
  { key: 'tour', label: 'First Tour', column: 'first_tour', type: 'date' },
  { key: 'leaseStart', label: 'Lease Start', column: 'lease_start', type: 'date' },
  { key: 'leaseTerm', label: 'Term (months)', column: 'lease_term_months', type: 'number', placeholder: '12' },
  { key: 'marketRent', label: 'Market Rent', column: 'market_rent', type: 'text', placeholder: '$2,500', required: true },
]

const DEAL_COLUMNS: Record<DealKey, { column: string; label: string }> = {
  ...Object.fromEntries(DEAL_FIELDS.map(f => [f.key, { column: f.column, label: f.label }])) as Record<FieldKey, { column: string; label: string }>,
  commissionOverride: { column: 'commission_override', label: 'Commission' },
}
const DEAL_KEYS = Object.keys(DEAL_COLUMNS) as DealKey[]
const AUTOSAVE_MS = 700

function parseDealField(key: DealKey, raw: string): { value: string | number | null; error: string | null } {
  const text = raw.trim()
  if (key === 'building' || key === 'unit') return { value: text || null, error: null }
  if (key === 'tour' || key === 'leaseStart') {
    if (!text) return { value: null, error: null }
    return /^\d{4}-\d{2}-\d{2}$/.test(text) ? { value: text, error: null } : { value: null, error: 'Enter a valid date' }
  }
  if (key === 'leaseTerm') {
    if (!text) return { value: null, error: null }
    const months = Number(text)
    return Number.isInteger(months) && months >= 1 && months <= 120 ? { value: months, error: null } : { value: null, error: 'Enter whole months, 1 to 120' }
  }
  if (!text) return { value: null, error: null }
  if (key === 'commissionOverride') {
    const amount = Number(text.replace(/[$,\s]/g, ''))
    return Number.isFinite(amount) && amount >= 0 ? { value: amount, error: null } : { value: null, error: 'Enter a dollar amount' }
  }
  const rent = Number(text.replace(/[$,\s]/g, ''))
  return Number.isFinite(rent) && rent > 0 ? { value: rent, error: null } : { value: null, error: 'Enter a rent above $0' }
}

// Slack posts and the invoice PDF run server-side after the lead is saved. A failure here is
// logged and never blocks or reverts the close.
async function notifyClosed(leadId: string) {
  try {
    const { data } = await createClient().auth.getSession()
    const response = await fetch('/api/leads/close-notify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${data.session?.access_token ?? ''}` },
      body: JSON.stringify({ leadId }),
    })
    const result = await response.json().catch(() => null)
    if (!response.ok || result?.closes?.ok === false || result?.invoice?.ok === false) {
      console.error('[close-notify] post-close automation reported a problem:', response.status, result)
    }
  } catch (error) {
    console.error('[close-notify] post-close automation failed:', error)
  }
}

const ARCHIVE_REASONS = [
  'Ghosted / stopped responding',
  'Went with another agent/competitor',
  'Budget mismatch',
  'Bad credit / income',
  'Not serious / tire-kicker',
  'Found a place already',
  'Duplicate/test lead',
]

function initials(lead: DossierLead) { return `${lead.first[0] ?? ''}${lead.last[0] ?? ''}`.toUpperCase() }
function formatPhone(value: string) {
  const digits = value.replace(/\D/g, '').replace(/^1/, '').slice(0, 10)
  if (digits.length < 4) return value
  if (digits.length < 7) return `+1 (${digits.slice(0, 3)}) ${digits.slice(3)}`
  return `+1 (${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`
}
function smsHref(value: string) {
  const digits = value.replace(/\D/g, '')
  if (digits.length < 10) return null
  return `sms:${digits.length === 10 ? '+1' : '+'}${digits}`
}
function ordinal(day: number) { const mod = day % 100; return `${day}${mod >= 11 && mod <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[day % 10] ?? 'th'}` }
function formatMove(value: string) { const date = new Date(value); return Number.isNaN(date.getTime()) ? value || 'Not specified' : `${date.toLocaleString('en-US', { month: 'short' })} ${ordinal(date.getDate())}, ${date.getFullYear()}` }
function ago(date: Date) { const days = Math.floor((Date.now() - date.getTime()) / 86400000); return days <= 0 ? 'today' : `${days}d ago` }

export default function AgentLeadDossier({
  lead,
  onClose,
  onUpdate,
  onMarkContacted,
  spokeWithLoading,
  spokeWithError,
  archiveOpen,
  onOpenArchive,
  archiveReason,
  onArchiveReasonChange,
  archiveNotes,
  onArchiveNotesChange,
  onArchiveCancel,
  onArchiveConfirm,
  onDealChange,
  onLeadClosed,
  onGenerateInvoice,
  extraActions,
}: {
  lead: DossierLead
  onClose: () => void
  onUpdate: (updates: Partial<DossierLead>) => void
  onMarkContacted: () => void
  spokeWithLoading?: boolean
  spokeWithError?: string
  archiveOpen: boolean
  onOpenArchive: () => void
  archiveReason: string
  onArchiveReasonChange: (value: string) => void
  archiveNotes: string
  onArchiveNotesChange: (value: string) => void
  onArchiveCancel: () => void
  onArchiveConfirm: () => void
  onDealChange: (patch: Partial<Deal>) => void
  onLeadClosed: (deal: Deal, closed: { commission_actual: number | null; closed_at: string }) => void
  onGenerateInvoice: () => void
  extraActions?: ReactNode
}) {
  const [buildings, setBuildings] = useState<Building[]>([])
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<string[]>([])
  const [statuses, setStatuses] = useState<Record<string, 'sent' | 'missing' | 'error'>>({})
  const [sentAtByBuilding, setSentAtByBuilding] = useState<Record<string, string>>({})
  const [sending, setSending] = useState(false)
  const [deal, setDeal] = useState<Deal>(lead.deal)
  const [dealErrors, setDealErrors] = useState<Partial<Record<DealKey, string>>>({})
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved'>('idle')
  const [closeNotice, setCloseNotice] = useState<string | null>(null)
  const [closing, setClosing] = useState(false)
  const [notes, setNotes] = useState(lead.notes ?? '')
  useEffect(() => { setNotes(lead.notes ?? '') }, [lead.id])

  // Deal autosave. Values live in refs so a save never reads a stale render, and anything
  // still pending is flushed when the panel closes, the lead switches, or the tab is hidden
  // (closing the panel on mobile unmounts the input without ever firing blur).
  const dealRef = useRef<Deal>(lead.deal)
  const savedRef = useRef<Deal>(lead.deal)
  const dirtyRef = useRef<Set<DealKey>>(new Set())
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)
  const onDealChangeRef = useRef(onDealChange)
  onDealChangeRef.current = onDealChange
  useEffect(() => () => { mountedRef.current = false }, [])

  const flushDeal = useCallback(async (leadId: string, keys?: DealKey[]) => {
    if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null }
    const pending = (keys ?? [...dirtyRef.current]).filter(k => dirtyRef.current.has(k))
    if (!pending.length) return
    const current = dealRef.current
    const patch: Record<string, string | number | null> = {}
    const errors: Partial<Record<DealKey, string>> = {}
    const toSave: DealKey[] = []
    for (const key of pending) {
      const { value, error } = parseDealField(key, current[key])
      if (error) { errors[key] = error; continue }
      dirtyRef.current.delete(key)
      if (current[key] === savedRef.current[key]) continue
      patch[DEAL_COLUMNS[key].column] = value
      toSave.push(key)
    }
    if (mountedRef.current) setDealErrors(prev => ({ ...prev, ...Object.fromEntries(pending.map(k => [k, errors[k]])) }))
    if (!toSave.length) return
    if (mountedRef.current) { setSaveError(null); setSaveState('saving') }
    const { data, error } = await createClient().from('leads').update(patch).eq('id', Number(leadId)).select('id')
    if (error || !data?.length) {
      toSave.forEach(k => dirtyRef.current.add(k))
      const label = toSave.map(k => DEAL_COLUMNS[k].label).join(', ')
      if (mountedRef.current) {
        setSaveState('idle')
        setSaveError(error ? `Couldn't save ${label}: ${error.message}` : `Couldn't save ${label}: no rows were updated (check permissions).`)
      }
      return
    }
    const saved = Object.fromEntries(toSave.map(k => [k, current[k]])) as Partial<Deal>
    savedRef.current = { ...savedRef.current, ...saved }
    onDealChangeRef.current(saved)
    if (mountedRef.current) setSaveState(dirtyRef.current.size ? 'idle' : 'saved')
  }, [])

  useEffect(() => {
    const leadId = lead.id
    dealRef.current = lead.deal
    savedRef.current = lead.deal
    dirtyRef.current = new Set()
    setDeal(lead.deal)
    setDealErrors({})
    setSaveError(null)
    setSaveState('idle')
    setCloseNotice(null)
    const onHide = () => { if (document.visibilityState === 'hidden') void flushDeal(leadId) }
    const onPageHide = () => { void flushDeal(leadId) }
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', onPageHide)
    return () => {
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', onPageHide)
      void flushDeal(leadId)
    }
  }, [lead.id, flushDeal])

  const editDeal = (key: DealKey, value: string) => {
    dealRef.current = { ...dealRef.current, [key]: value }
    dirtyRef.current.add(key)
    setDeal(dealRef.current)
    setSaveState('idle')
    if (timerRef.current) clearTimeout(timerRef.current)
    const leadId = lead.id
    timerRef.current = setTimeout(() => { void flushDeal(leadId) }, AUTOSAVE_MS)
  }

  const saveDealField = (key: DealKey) => flushDeal(lead.id, [key])

  const closeLead = async () => {
    if (closing) return
    if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null }
    setSaveError(null)
    setCloseNotice(null)
    const errors: Partial<Record<DealKey, string>> = {}
    const values = {} as Record<FieldKey, string | number | null>
    const overrideParsed = parseDealField('commissionOverride', deal.commissionOverride)
    if (overrideParsed.error) errors.commissionOverride = overrideParsed.error
    for (const field of DEAL_FIELDS) {
      const result = parseDealField(field.key, deal[field.key])
      values[field.key] = result.value
      if (result.error) errors[field.key] = result.error
      else if (field.required && result.value == null) errors[field.key] = 'Required to close'
    }
    setDealErrors(errors)
    if (Object.keys(errors).length) return

    const rent = values.marketRent as number
    const term = values.leaseTerm as number | null
    const buildingName = values.building as string
    const match = buildings.find(b => b.name.trim().toLowerCase() === buildingName.toLowerCase())

    // If Don entered a manual commission override, use it. Otherwise auto-compute.
    const overrideNum = overrideParsed.value as number | null
    const commission = overrideNum != null
      ? { amount: overrideNum, reason: null }
      : match
        ? computeCommission(match.commission, rent, term)
        : { amount: null, reason: `"${buildingName}" isn't in the buildings list, so commission wasn't calculated` }

    setClosing(true)
    const closedAt = new Date().toISOString()
    const { data, error } = await createClient().from('leads').update({
      building_name: values.building,
      unit: values.unit,
      first_tour: values.tour,
      lease_start: values.leaseStart,
      lease_term_months: term,
      market_rent: rent,
      commission_override: overrideNum,
      stage: 'Closed Won',
      closed_at: closedAt,
      lease_rent: rent,
      commission_actual: commission.amount,
    }).eq('id', Number(lead.id)).select('id')
    setClosing(false)

    if (error || !data?.length) {
      setSaveError(error ? `Couldn't close lead: ${error.message}` : "Couldn't close lead: no rows were updated (check permissions).")
      return
    }
    dirtyRef.current = new Set()
    savedRef.current = { ...deal }
    setSaveState('saved')
    if (commission.reason) setCloseNotice(`Lead closed. ${commission.reason}; commission_actual was left empty.`)
    onLeadClosed(deal, { commission_actual: commission.amount, closed_at: closedAt })
    onGenerateInvoice()
    void notifyClosed(lead.id)
  }

  useEffect(() => {
    let cancelled = false
    createClient().from('buildings').select('id,name,neighborhood,contact_emails,commission,is_archived').eq('is_archived', false).order('name').then(({ data }) => {
      if (!cancelled) setBuildings((data ?? []) as Building[])
    })
    fetch(`/api/guest-card/send?leadId=${lead.id}`).then(response => response.json()).then(payload => {
      if (cancelled) return
      const sentStatuses: Record<string, 'sent' | 'missing' | 'error'> = {}
      const timestamps: Record<string, string> = {}
      for (const send of payload.sends ?? []) {
        if (send.status === 'sent') {
          sentStatuses[send.building_id] = 'sent'
          if (send.sent_at) timestamps[send.building_id] = send.sent_at
        }
      }
      setStatuses(current => ({ ...current, ...sentStatuses }))
      setSentAtByBuilding(timestamps)
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [lead.id])

  const formatSentDate = (value: string) => new Date(value).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
  const groups = useMemo(() => buildings.filter(b => b.name.toLowerCase().includes(query.toLowerCase()) || (b.neighborhood ?? '').toLowerCase().includes(query.toLowerCase())).reduce<Record<string, Building[]>>((all, b) => { const key = b.neighborhood || 'Other'; (all[key] ||= []).push(b); return all }, {}), [buildings, query])
  const sendCards = async () => {
    if (!selected.length) return
    setSending(true)
    const next = { ...statuses }
    try {
      const response = await fetch('/api/guest-card/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ leadId: lead.id, buildingIds: selected }) })
      const result = await response.json()
      for (const item of result.results ?? []) {
        next[item.buildingId] = item.sent ? 'sent' : item.skipped ? 'missing' : 'error'
        if (item.sent && item.sentAt) setSentAtByBuilding(current => ({ ...current, [item.buildingId]: item.sentAt }))
      }
    } catch { selected.forEach(id => { next[id] = 'error' }) }
    setStatuses(next)
    setSelected(current => current.filter(id => next[id] !== 'sent'))
    setSending(false)
  }

  const field = (label: string, icon: string, value: string, placeholder: string, editable?: 'phone' | 'email') => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <span style={{ color: '#717171', fontSize: 12, display: 'flex', alignItems: 'center', gap: 6 }}>
        <span aria-hidden>{icon}</span> {label}
        {label === 'Phone' && smsHref(lead.phone) && (
          <a
            href={smsHref(lead.phone)!}
            style={{ marginLeft: 'auto', textDecoration: 'none', borderRadius: 999, padding: '3px 10px', background: '#E7F7F1', color: '#0F6E56', fontSize: 11.5, fontWeight: 700 }}
          >
            💬 Text
          </a>
        )}
      </span>
      {editable ? (
        <input
          aria-label={label}
          value={value}
          placeholder={placeholder}
          onChange={e => onUpdate({ [editable]: e.target.value } as Partial<DossierLead>)}
          onBlur={e => onUpdate({ [editable]: e.target.value } as Partial<DossierLead>)}
          style={{ border: 0, borderBottom: '1px dashed #DDDDDD', background: 'transparent', padding: '0 0 3px', color: '#222222', fontSize: 14.5, fontWeight: 500, outline: 'none' }}
        />
      ) : (
        <span style={{ color: value ? '#222222' : '#B0B0B0', fontStyle: value ? 'normal' : 'italic', fontWeight: value ? 500 : 400, fontSize: 14.5 }}>{value || placeholder}</span>
      )}
    </div>
  )

  return (
    <div style={{ position: 'fixed', inset: 0, zIndex: 100, background: 'rgba(247,247,245,0.6)', backdropFilter: 'blur(8px)', WebkitBackdropFilter: 'blur(8px)', display: 'flex', justifyContent: 'center', alignItems: 'flex-start', padding: '48px 16px', overflowY: 'auto' }}>
      <div style={{ width: '100%', maxWidth: 520, position: 'relative' }}>
        <button
          onClick={onClose}
          aria-label="Close lead"
          style={{ position: 'absolute', top: 14, right: 14, width: 32, height: 32, borderRadius: '50%', background: '#F7F7F5', border: 0, color: '#717171', fontSize: 16, cursor: 'pointer', zIndex: 2, display: 'flex', alignItems: 'center', justifyContent: 'center' }}
        >
          ×
        </button>

        {/* HEADER + DETAILS */}
        <section style={{ background: '#fff', borderRadius: 20, padding: '24px', boxShadow: '0 2px 12px rgba(0,0,0,0.06)', marginBottom: 20 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, alignItems: 'flex-start', paddingRight: 44 }}>
            <div style={{ display: 'flex', gap: 14, alignItems: 'center', paddingRight: 28 }}>
              <div style={{ width: 52, height: 52, flexShrink: 0, borderRadius: '50%', background: '#FFF0F4', color: '#E0447B', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 700, fontSize: 16 }}>
                {initials(lead)}
              </div>
              <div>
                <h2 style={{ margin: 0, fontSize: 20, fontWeight: 700, color: '#111111', letterSpacing: '-0.01em' }}>{lead.first} {lead.last}</h2>
                <div style={{ color: '#717171', fontSize: 13, marginTop: 4 }}>Contacted {ago(lead.lastContacted)}</div>
                {spokeWithError && <div style={{ color: '#D9534F', fontSize: 12, marginTop: 4 }}>{spokeWithError}</div>}
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
              {extraActions}
              <button
                onClick={onMarkContacted}
                disabled={spokeWithLoading}
                style={{ border: 0, borderRadius: 999, padding: '8px 14px', background: '#E7F7F1', color: '#0F6E56', cursor: spokeWithLoading ? 'wait' : 'pointer', fontSize: 12.5, fontWeight: 600, opacity: spokeWithLoading ? 0.6 : 1 }}
              >
                → Spoke with
              </button>
              <button
                onClick={onOpenArchive}
                style={{ border: 0, borderRadius: 999, padding: '8px 14px', background: '#FDECEC', color: '#D9534F', cursor: 'pointer', fontSize: 12.5, fontWeight: 600 }}
              >
                Archive
              </button>
            </div>
          </div>

          {archiveOpen && (
            <div style={{ background: '#FBFBFA', borderRadius: 14, padding: 16, marginTop: 20 }}>
              <p style={{ margin: '0 0 12px', fontSize: 13, fontWeight: 700, color: '#222222' }}>Why are you archiving this lead?</p>
              <select
                value={archiveReason}
                onChange={e => onArchiveReasonChange(e.target.value)}
                style={{ width: '100%', padding: '10px 12px', marginBottom: 10, background: '#fff', border: '1px solid #EBEBEB', borderRadius: 10, fontSize: 12.5, color: '#222222', outline: 'none', cursor: 'pointer' }}
              >
                <option value="">Select a reason...</option>
                {ARCHIVE_REASONS.map(reason => <option key={reason} value={reason}>{reason}</option>)}
              </select>
              <textarea
                value={archiveNotes}
                onChange={e => onArchiveNotesChange(e.target.value)}
                placeholder="Any context for later..."
                style={{ width: '100%', boxSizing: 'border-box', padding: '10px 12px', marginBottom: 10, background: '#fff', border: '1px solid #EBEBEB', borderRadius: 10, fontSize: 12.5, color: '#222222', outline: 'none', resize: 'none', height: 50 }}
              />
              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                <button onClick={onArchiveCancel} style={{ padding: '7px 14px', fontSize: 12.5, color: '#717171', background: 'transparent', border: '1px solid #EBEBEB', borderRadius: 999, cursor: 'pointer' }}>Cancel</button>
                <button
                  onClick={onArchiveConfirm}
                  disabled={!archiveReason}
                  style={{ padding: '7px 14px', fontSize: 12.5, fontWeight: 700, color: '#fff', background: archiveReason ? '#D9534F' : '#DDDDDD', border: 0, borderRadius: 999, cursor: archiveReason ? 'pointer' : 'not-allowed' }}
                >
                  Archive lead
                </button>
              </div>
            </div>
          )}

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '20px 24px', marginTop: 28 }}>
            {field('Phone', '📞', formatPhone(lead.phone), 'Not specified', 'phone')}
            {field('Email', '📧', lead.email, 'Add email...', 'email')}
            {field('Budget', '💰', lead.budget === 'You tell me' ? 'Flexible' : lead.budget, 'Not specified')}
            {field('Move-in', '🗓️', formatMove(lead.move), 'Not specified')}
            {field('Area', '📍', lead.area, 'Not specified')}
            {field('Beds', '🛏️', lead.beds, 'Not specified')}
          </div>

          <div style={{ marginTop: 24, display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span style={{ color: '#717171', fontSize: 12, display: 'flex', alignItems: 'center', gap: 6 }}>
              <span aria-hidden>📝</span> Notes
            </span>
            <textarea
              aria-label="Notes"
              value={notes}
              onChange={e => setNotes(e.target.value)}
              onBlur={() => { if (notes !== (lead.notes ?? '')) onUpdate({ notes }) }}
              placeholder="Add notes..."
              style={{ width: '100%', boxSizing: 'border-box', minHeight: 84, padding: '10px 12px', background: '#FBFBFA', border: '1px solid #EBEBEB', borderRadius: 12, fontSize: 14, color: '#222222', outline: 'none', resize: 'vertical', fontFamily: 'inherit' }}
            />
          </div>
        </section>

        {/* GUEST CARD */}
        <section style={{ background: '#fff', borderRadius: 20, padding: '24px', boxShadow: '0 2px 12px rgba(0,0,0,0.06)', marginBottom: 20 }}>
          <h3 style={{ margin: 0, fontSize: 15, fontWeight: 700, color: '#222222', display: 'flex', alignItems: 'center', gap: 8 }}>💌 Guest Card</h3>
          <p style={{ margin: '6px 0 16px', color: '#717171', fontSize: 12 }}>Search any building and send an individual guest card.</p>
          <input
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="Search buildings by name or neighborhood..."
            style={{ width: '100%', boxSizing: 'border-box', background: '#F7F7F5', border: '1px solid #EBEBEB', borderRadius: 12, padding: '12px 16px', outline: 'none', fontSize: 14, color: '#222222' }}
          />
          <div style={{ background: '#FBFBFA', borderRadius: 14, padding: '4px 16px', marginTop: 12 }}>
            <div style={{ maxHeight: 220, overflowY: 'auto' }}>
              {Object.entries(groups).map(([neighborhood, items]) => (
                <div key={neighborhood}>
                  <div style={{ color: '#B0B0B0', fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em', padding: '10px 4px 4px' }}>{neighborhood}</div>
                  {items.map(b => {
                    const isSent = statuses[b.id] === 'sent'
                    const isSelected = selected.includes(b.id)
                    return (
                      <label
                        key={b.id}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 12,
                          padding: '11px 4px',
                          borderBottom: '1px solid #F5F5F5',
                          fontSize: 14,
                          color: isSent ? '#A6A6A6' : '#222222',
                          cursor: isSent ? 'not-allowed' : 'pointer',
                          opacity: isSent ? 0.72 : 1,
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={isSelected}
                          disabled={isSent}
                          onChange={() => setSelected(s => s.includes(b.id) ? s.filter(id => id !== b.id) : [...s, b.id])}
                          style={{ width: 17, height: 17, accentColor: '#E0447B', cursor: isSent ? 'not-allowed' : 'pointer' }}
                        />
                        <span style={{ flex: 1 }}>{b.name}</span>
                        {isSent && sentAtByBuilding[b.id] && (
                          <span style={{ color: '#8D8D8D', fontSize: 11.5, fontWeight: 600, whiteSpace: 'nowrap' }}>
                            ✓ Sent {formatSentDate(sentAtByBuilding[b.id])}
                          </span>
                        )}
                      </label>
                    )
                  })}
                </div>
              ))}
            </div>
          </div>
          <button
            onClick={sendCards}
            disabled={sending || !selected.length}
            style={{ width: '100%', marginTop: 16, padding: 15, border: 0, borderRadius: 14, background: '#E0447B', color: '#fff', fontWeight: 700, fontSize: 14.5, cursor: sending ? 'wait' : 'pointer', boxShadow: '0 4px 12px rgba(224,68,123,0.25)', opacity: sending || !selected.length ? 0.55 : 1 }}
          >
            {sending ? 'Sending…' : `Send guest cards (${selected.length} selected)`}
          </button>
          {selected.length > 0 && (
            <p style={{ margin: '8px 2px 0', color: '#8A8A8A', fontSize: 11.5, lineHeight: 1.4 }}>
              Selected: {selected.map(id => buildings.find(b => b.id === id)?.name).filter(Boolean).join(', ')}
            </p>
          )}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 7, marginTop: 14 }}>
            {selected.map(id => {
              const b = buildings.find(x => x.id === id)
              const status = statuses[id]
              if (!status) return null
              return (
                <span
                  key={id}
                  style={{
                    borderRadius: 999,
                    padding: '6px 10px',
                    fontSize: 11.5,
                    fontWeight: 600,
                    background: status === 'sent' ? '#E7F7F1' : status === 'missing' ? '#FDF3E3' : '#FDECEC',
                    color: status === 'sent' ? '#0F6E56' : status === 'missing' ? '#B8790A' : '#D9534F',
                  }}
                >
                  {status === 'sent' ? `✓ ${b?.name}` : status === 'missing' ? `! ${b?.name} — no email on file` : `✕ ${b?.name} — failed`}
                </span>
              )
            })}
          </div>
        </section>

        {/* DEAL INFO */}
        <section style={{ background: '#fff', borderRadius: 20, padding: '24px', boxShadow: '0 2px 12px rgba(0,0,0,0.06)' }}>
          <h3 style={{ margin: 0, fontSize: 15, fontWeight: 700, color: '#222222', display: 'flex', alignItems: 'center', gap: 8 }}>🤝 Deal Info
            <span aria-live="polite" style={{ marginLeft: 'auto', fontSize: 12, fontWeight: 600, color: saveState === 'saved' ? '#2E9E6A' : '#717171' }}>
              {saveState === 'saving' ? 'Saving…' : saveState === 'saved' ? 'Saved ✓' : ''}
            </span>
          </h3>
          <datalist id="deal-building-options">
            {buildings.map(b => <option key={b.id} value={b.name} />)}
          </datalist>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, marginTop: 16 }}>
            {DEAL_FIELDS.map(field => {
              const error = dealErrors[field.key]
              const inputId = `deal-${field.key}`
              return (
                <div key={field.key} style={{ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 0 }}>
                  <label htmlFor={inputId} style={{ color: '#717171', fontSize: 12, fontWeight: 600 }}>
                    {field.label}{field.required && <span aria-hidden style={{ color: '#E0447B' }}> *</span>}
                  </label>
                  <input
                    id={inputId}
                    type={field.type}
                    inputMode={field.key === 'marketRent' ? 'decimal' : undefined}
                    min={field.type === 'number' ? 1 : undefined}
                    max={field.type === 'number' ? 120 : undefined}
                    list={field.key === 'building' ? 'deal-building-options' : undefined}
                    value={deal[field.key]}
                    placeholder={field.placeholder}
                    aria-invalid={Boolean(error)}
                    aria-describedby={error ? `${inputId}-error` : undefined}
                    onChange={e => editDeal(field.key, e.target.value)}
                    onBlur={() => { void saveDealField(field.key) }}
                    style={{ width: '100%', boxSizing: 'border-box', background: '#F7F7F5', border: `1px solid ${error ? '#D9534F' : '#EBEBEB'}`, borderRadius: 10, padding: '10px 12px', fontSize: 14, color: '#222222', outline: 'none' }}
                  />
                  {error && <span id={`${inputId}-error`} role="alert" style={{ color: '#D9534F', fontSize: 12 }}>{error}</span>}
                </div>
              )
            })}
            {/* Commission $ — manual override; auto-computed if left blank */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 0 }}>
              <label htmlFor="deal-commission" style={{ color: '#717171', fontSize: 12, fontWeight: 600 }}>
                Commission $
                <span style={{ fontWeight: 400, marginLeft: 4 }}>(override)</span>
              </label>
              <input
                id="deal-commission"
                type="text"
                inputMode="decimal"
                placeholder="Auto from rule"
                value={deal.commissionOverride}
                aria-invalid={Boolean(dealErrors.commissionOverride)}
                onChange={e => editDeal('commissionOverride', e.target.value)}
                onBlur={() => { void saveDealField('commissionOverride') }}
                style={{ width: '100%', boxSizing: 'border-box', background: '#F7F7F5', border: `1px solid ${dealErrors.commissionOverride ? '#D9534F' : '#EBEBEB'}`, borderRadius: 10, padding: '10px 12px', fontSize: 14, color: '#222222', outline: 'none' }}
              />
              {dealErrors.commissionOverride
                ? <span role="alert" style={{ color: '#D9534F', fontSize: 12 }}>{dealErrors.commissionOverride}</span>
                : <span style={{ color: '#717171', fontSize: 11 }}>Leave blank to auto-compute from building rule</span>}
            </div>
          </div>
          {saveError && (
            <div role="alert" style={{ marginTop: 14, borderRadius: 10, padding: '10px 12px', background: '#FDECEC', color: '#D9534F', fontSize: 12.5, fontWeight: 600 }}>{saveError}</div>
          )}
          {closeNotice && (
            <div role="status" style={{ marginTop: 14, borderRadius: 10, padding: '10px 12px', background: '#FDF3E3', color: '#B8790A', fontSize: 12.5, fontWeight: 600 }}>{closeNotice}</div>
          )}
          <button
            onClick={closeLead}
            disabled={closing}
            style={{ width: '100%', marginTop: 18, border: 0, borderRadius: 12, padding: 13, background: '#211c1e', color: '#fff', fontWeight: 800, cursor: closing ? 'wait' : 'pointer', fontSize: 14, opacity: closing ? 0.6 : 1 }}
          >
            {closing ? 'Closing…' : 'Close Lead & Generate Invoice'}
          </button>
        </section>
      </div>
    </div>
  )
}
