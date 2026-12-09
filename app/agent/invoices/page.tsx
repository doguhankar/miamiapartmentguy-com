'use client'

export const dynamic = 'force-dynamic'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { addDays } from '@/lib/ar-invoices'
import { buildInvoiceEmail } from '@/lib/invoice-email'
import { INVOICE_AGENTS } from '@/lib/invoice-agents'

// ── /agent/invoices — Accounts Receivable ─────────────────────────────────────
// Every agent sees only their own invoices (enforced by Supabase RLS on agent_id).
// The owner (Don) also sees every agent's invoices and can filter by agent.
// Flow: Draft → With Jose (broker emails the building) → Sent → Paid.
// Nothing on this page emails a building yet. The Mon/Fri follow-up sequence is
// switched on separately once Don approves it.

type Status = 'draft' | 'with_broker' | 'sent' | 'acknowledged' | 'paid' | 'escalated' | 'void'

type Invoice = {
  id: number
  invoice_number: string
  agent_id: string
  lead_id: number | null
  building_id: string | null
  building_name: string
  building_address: string | null
  tenant_name: string
  unit_number: string
  lease_start: string
  lease_term_months: number
  amount: number
  invoice_date: string
  due_date: string
  ap_email: string | null
  ap_cc_emails: string[] | null
  broker_reg_required: boolean
  status: Status
  sequence_step: number
  sequence_paused: boolean
  sent_at: string | null
  broker_sent_at: string | null
  lead_type: 'company' | 'personal'
  pdf_stale: boolean
  last_email_at: string | null
  acknowledged_at: string | null
  payment_eta: string | null
  paid_at: string | null
  paid_amount: number | null
  notes: string | null
}

type Attachment = { id: number; invoice_id: number; kind: 'invoice_pdf' | 'broker_reg' | 'other'; storage_path: string; file_name: string; created_at: string }
type EmailLog = { id: number; invoice_id: number; step: number; subject: string; to_emails: string[]; status: string; sent_at: string }
type ApContact = { building_id: string; ap_name: string | null; ap_email: string; ap_cc_emails: string[] | null; ap_phone: string | null; notes: string | null }
type ClosedDeal = { id: number; name: string; building_name: string | null; unit: string | null; commission_actual: number | null; closed_at: string | null }

type AuthStatus = 'loading' | 'idle' | 'denied' | 'approved'
type Filter = 'all' | 'needs' | 'ready' | 'jose' | 'open' | 'overdue' | 'paid'
type AgentView = 'mine' | 'seb' | 'owner'

// Agent split on agent-closed deals. Don's own deals aren't split.
const AGENT_PCT = { company: 0.6, personal: 0.8 } as const

const OWNER_EMAIL = 'doguhankar1@gmail.com'
const BROKER_NAME = 'Jose'
const AGENT_LABEL: Record<string, string> = {
  'doguhankar1@gmail.com': 'Don',
  'seb@miamiapartmentguy.com': 'Seb',
}
const agentLabel = (email: string) => AGENT_LABEL[email.toLowerCase()] ?? email.split('@')[0]
const isDonDeal = (inv: { agent_id: string }) => inv.agent_id.toLowerCase() === OWNER_EMAIL
function splitOf(inv: { agent_id: string; amount: number; lead_type: 'company' | 'personal' }) {
  if (isDonDeal(inv)) return { agent: inv.amount, company: 0 }
  const agent = Math.round(inv.amount * AGENT_PCT[inv.lead_type ?? 'company'] * 100) / 100
  return { agent, company: Math.round((inv.amount - agent) * 100) / 100 }
}

const BUCKET = 'invoices'
const W9_PATH = '_shared/w9.pdf'

const C = {
  bg: '#F7F7F5',
  surface: '#FFFFFF',
  border: '#EBEBEB',
  ink: '#111111',
  text: '#222222',
  muted: '#717171',
  faint: '#B0B0B0',
  pink: '#E0447B',
  pinkSoft: '#FDEEF3',
  green: '#0F6E56',
  greenSoft: '#E7F7F1',
  amber: '#B45309',
  amberSoft: '#FEF3E2',
  red: '#C0262D',
  redSoft: '#FDECEC',
  indigo: '#4F46E5',
  indigoSoft: '#EEF0FE',
}

const usd = (n: number) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' })
const usdWhole = (n: number) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })
const usdShort =(n: number) => (n >= 1000 ? '$' + (n / 1000).toFixed(n % 1000 === 0 ? 0 : 1) + 'k' : usd(n))

function todayEastern() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date())
}
function daysBetween(fromIso: string, toIso: string) {
  const a = Date.UTC(+fromIso.slice(0, 4), +fromIso.slice(5, 7) - 1, +fromIso.slice(8, 10))
  const b = Date.UTC(+toIso.slice(0, 4), +toIso.slice(5, 7) - 1, +toIso.slice(8, 10))
  return Math.round((b - a) / 86400000)
}
function shortDate(iso: string | null) {
  if (!iso) return '—'
  const d = new Date(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)))
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
}
function toEasternDate(ts: string | null) {
  if (!ts) return null
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(ts))
}
// Card-friendly date, no year: "Dec 1".
function friendlyDate(iso: string | null) {
  if (!iso) return '—'
  const d = new Date(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)))
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
}
const missingOf = (checks: { label: string; ok: boolean; na?: boolean }[]) =>
  checks.filter(c => !c.ok && !c.na).map(c => c.label.replace(/\s*\(.*\)/, ''))

// Initials + a soft tint, standing in for a photo on cards and in the drawer.
const AVATAR_PALETTE = [
  { bg: '#FDEEF3', fg: '#E0447B' },
  { bg: '#E7F7F1', fg: '#0F6E56' },
  { bg: '#EAF1FB', fg: '#2A5FA5' },
  { bg: '#FBF3E7', fg: '#9A5B13' },
  { bg: '#F2EAFB', fg: '#6B3FA0' },
]
function initials(name: string) {
  const parts = name.trim().split(/\s+/)
  return ((parts[0]?.[0] ?? '') + (parts[1]?.[0] ?? '')).toUpperCase()
}
function avatarStyle(name: string): { background: string; color: string } {
  let h = 0
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0
  const c = AVATAR_PALETTE[h % AVATAR_PALETTE.length]
  return { background: c.bg, color: c.fg }
}

// Hot-pink "not moved in yet" until the lease-start date arrives, then green "moved in".
function MoveInPill({ leaseStart, today }: { leaseStart: string | null; today: string }) {
  if (!leaseStart) return null
  const movedIn = today >= leaseStart
  return (
    <span className="movein-pill" style={{ background: movedIn ? C.greenSoft : C.pinkSoft, color: movedIn ? C.green : C.pink }}>
      {movedIn ? 'moved in' : 'not moved in yet'}
    </span>
  )
}

// Age counts from when the building actually got it; drafts count from invoice date.
function ageOf(inv: Invoice, today: string) {
  const start = toEasternDate(inv.sent_at) ?? inv.invoice_date
  return Math.max(0, daysBetween(start, today))
}
function isOverdue(inv: Invoice, today: string) {
  return (inv.status === 'sent' || inv.status === 'acknowledged' || inv.status === 'escalated') && today > inv.due_date
}
function agingTone(inv: Invoice, today: string): 'green' | 'amber' | 'red' | 'gray' {
  if (inv.status === 'paid' || inv.status === 'void' || inv.status === 'draft') return 'gray'
  if (isOverdue(inv, today)) return 'red'
  const age = ageOf(inv, today)
  if (age <= 7) return 'green'
  if (age <= 14) return 'amber'
  return 'red'
}

const STATUS_LABEL: Record<Status, string> = {
  draft: 'Draft',
  with_broker: `With ${BROKER_NAME}`,
  sent: 'Sent',
  acknowledged: 'Acknowledged',
  paid: 'Paid',
  escalated: 'Collections',
  void: 'Void',
}
const STATUS_TONE: Record<Status, [string, string]> = {
  draft: ['#F1F1EF', C.muted],
  with_broker: [C.pinkSoft, C.pink],
  sent: [C.indigoSoft, C.indigo],
  acknowledged: [C.amberSoft, C.amber],
  paid: [C.greenSoft, C.green],
  escalated: [C.redSoft, C.red],
  void: ['#F1F1EF', C.faint],
}
const TONE: Record<'green' | 'amber' | 'red' | 'gray', [string, string]> = {
  green: [C.greenSoft, C.green],
  amber: [C.amberSoft, C.amber],
  red: [C.redSoft, C.red],
  gray: ['#F1F1EF', C.faint],
}

export default function InvoicesPage() {
  const [authStatus, setAuthStatus] = useState<AuthStatus>('loading')
  const [user, setUser] = useState<{ email: string; name: string } | null>(null)
  const [invoices, setInvoices] = useState<Invoice[]>([])
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [emails, setEmails] = useState<EmailLog[]>([])
  const [apContacts, setApContacts] = useState<Record<string, ApContact>>({})
  const [w9OnFile, setW9OnFile] = useState(false)
  const [filter, setFilter] = useState<Filter>('all')
  const [agentView, setAgentView] = useState<AgentView>('owner')
  const [query, setQuery] = useState('')
  const [openId, setOpenId] = useState<number | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [newOpen, setNewOpen] = useState(false)
  const [closedDeals, setClosedDeals] = useState<ClosedDeal[]>([])

  const sbRef = useRef<ReturnType<typeof createClient> | null>(null)
  const today = todayEastern()

  const showToast = (msg: string) => {
    setToast(msg)
    setTimeout(() => setToast(null), 3200)
  }

  const load = useCallback(async () => {
    const sb = sbRef.current
    if (!sb) return
    const { data: inv, error } = await sb.from('invoices').select('*').order('invoice_date', { ascending: false }).order('id', { ascending: false })
    if (error) {
      showToast(`Could not load invoices: ${error.message}`)
      return
    }
    const list = (inv ?? []).map(r => ({ ...r, amount: Number(r.amount), paid_amount: r.paid_amount != null ? Number(r.paid_amount) : null })) as Invoice[]
    setInvoices(list)
    const ids = list.map(i => i.id)
    const buildingIds = Array.from(new Set(list.map(i => i.building_id).filter(Boolean))) as string[]
    const [att, em, ap, w9] = await Promise.all([
      ids.length ? sb.from('invoice_attachments').select('*').in('invoice_id', ids) : Promise.resolve({ data: [] }),
      ids.length ? sb.from('invoice_emails').select('id,invoice_id,step,subject,to_emails,status,sent_at').in('invoice_id', ids).order('sent_at') : Promise.resolve({ data: [] }),
      buildingIds.length ? sb.from('building_ap_contacts').select('*').in('building_id', buildingIds) : Promise.resolve({ data: [] }),
      sb.storage.from(BUCKET).list('_shared', { search: 'w9.pdf' }),
    ])
    setAttachments((att.data ?? []) as Attachment[])
    setEmails((em.data ?? []) as EmailLog[])
    setApContacts(Object.fromEntries(((ap.data ?? []) as ApContact[]).map(c => [c.building_id, c])))
    setW9OnFile(!!w9.data?.some(f => f.name === 'w9.pdf'))
  }, [])

  useEffect(() => {
    if (!sbRef.current) sbRef.current = createClient()
    const sb = sbRef.current
    const { data: { subscription } } = sb.auth.onAuthStateChange((event, session) => {
      if ((event === 'SIGNED_IN' || event === 'INITIAL_SESSION') && session?.user) {
        const email = (session.user.email ?? '').toLowerCase()
        const name = session.user.user_metadata?.full_name || email.split('@')[0] || 'Agent'
        setTimeout(async () => {
          setUser({ email, name })
          const { data } = await sb.from('agent_allowlist').select('approved').ilike('email', email).eq('approved', true).maybeSingle()
          if (!data) {
            setAuthStatus('denied')
            return
          }
          setAuthStatus('approved')
          load()
        }, 0)
      } else if (event === 'INITIAL_SESSION' && !session?.user) {
        setAuthStatus('idle')
      } else if (event === 'SIGNED_OUT') {
        setUser(null)
        setAuthStatus('idle')
      }
    })
    // CRM edits sync into invoices in the database; pick them up when you come back to this tab.
    const onFocus = () => { if (document.visibilityState === 'visible') load() }
    document.addEventListener('visibilitychange', onFocus)
    window.addEventListener('focus', onFocus)
    return () => {
      subscription?.unsubscribe()
      document.removeEventListener('visibilitychange', onFocus)
      window.removeEventListener('focus', onFocus)
    }
  }, [load])

  // ── derived ────────────────────────────────────────────────────────────────
  const isOwner = user?.email === OWNER_EMAIL
  const scoped = useMemo(() => invoices.filter(i => {
    if (!isOwner || agentView === 'owner') return true
    return agentView === 'mine' ? isDonDeal(i) : !isDonDeal(i)
  }), [invoices, isOwner, agentView])
  const live = scoped.filter(i => i.status !== 'void')
  const billed = live.filter(i => i.status !== 'draft' && i.status !== 'with_broker')
  const paid = live.filter(i => i.status === 'paid')
  const open = live.filter(i => i.status === 'sent' || i.status === 'acknowledged' || i.status === 'escalated')
  const overdue = open.filter(i => isOverdue(i, today))
  const totalBilled = billed.reduce((s, i) => s + i.amount, 0)
  const collected = paid.reduce((s, i) => s + (i.paid_amount ?? i.amount), 0)
  const outstanding = open.reduce((s, i) => s + i.amount, 0)
  const drafts = live.filter(i => i.status === 'draft')
  const withJose = live.filter(i => i.status === 'with_broker')
  const monthKey = today.slice(0, 7)
  const collectedThisMonth = paid.filter(i => (toEasternDate(i.paid_at) ?? '').startsWith(monthKey))
  const gciThisMonth = collectedThisMonth.reduce((s, i) => s + (i.paid_amount ?? i.amount), 0)
  const collectionRate = totalBilled > 0 ? Math.round((collected / totalBilled) * 100) : 0

  const readyIds = useMemo(() => {
    const ids = new Set<number>()
    for (const inv of scoped) {
      const atts = attachments.filter(a => a.invoice_id === inv.id)
      const ok = !!inv.ap_email && atts.some(a => a.kind === 'invoice_pdf') && !inv.pdf_stale && w9OnFile
        && (!inv.broker_reg_required || atts.some(a => a.kind === 'broker_reg'))
      if (ok) ids.add(inv.id)
    }
    return ids
  }, [scoped, attachments, w9OnFile])
  const showSplits = isOwner ? agentView !== 'mine' : live.some(i => !isDonDeal(i))
  const needsInfo = drafts.filter(i => !readyIds.has(i.id))
  const readyForJose = drafts.filter(i => readyIds.has(i.id))
  const sum = (list: Invoice[]) => list.reduce((s, i) => s + i.amount, 0)
  const pipeline: { key: Filter; label: string; list: Invoice[]; color: string }[] = [
    { key: 'needs', label: 'Needs info', list: needsInfo, color: C.red },
    { key: 'ready', label: `Ready for ${BROKER_NAME}`, list: readyForJose, color: C.green },
    { key: 'jose', label: `With ${BROKER_NAME}`, list: withJose, color: C.pink },
    { key: 'open', label: 'At building', list: open, color: C.indigo },
    { key: 'paid', label: 'Paid', list: paid, color: C.green },
  ]

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase()
    return scoped
      .filter(i => {
        if (filter === 'needs') return i.status === 'draft' && !readyIds.has(i.id)
        if (filter === 'ready') return i.status === 'draft' && readyIds.has(i.id)
        if (filter === 'jose') return i.status === 'with_broker'
        if (filter === 'open') return i.status === 'sent' || i.status === 'acknowledged' || i.status === 'escalated'
        if (filter === 'overdue') return isOverdue(i, today)
        if (filter === 'paid') return i.status === 'paid'
        return i.status !== 'void'
      })
      .filter(i => !q || [i.invoice_number, i.tenant_name, i.building_name, i.unit_number, agentLabel(i.agent_id)].some(v => v?.toLowerCase().includes(q)))
      .sort((a, b) => {
        // unpaid first, oldest first within unpaid; paid at the bottom newest first
        const rank = (i: Invoice) => (i.status === 'paid' ? 2 : i.status === 'draft' || i.status === 'with_broker' ? 0 : 1)
        if (rank(a) !== rank(b)) return rank(a) - rank(b)
        if (a.status === 'paid') return (b.paid_at ?? '').localeCompare(a.paid_at ?? '')
        return a.invoice_date.localeCompare(b.invoice_date)
      })
  }, [scoped, filter, query, today, readyIds])

  const readiness = (inv: Invoice) => {
    const atts = attachments.filter(a => a.invoice_id === inv.id)
    const checks = [
      { label: 'AP email', ok: !!inv.ap_email },
      { label: inv.pdf_stale ? 'Invoice PDF (out of date, regenerate)' : 'Invoice PDF', ok: atts.some(a => a.kind === 'invoice_pdf') && !inv.pdf_stale },
      { label: 'W-9', ok: w9OnFile },
      { label: 'Broker registration', ok: !inv.broker_reg_required || atts.some(a => a.kind === 'broker_reg'), na: !inv.broker_reg_required },
    ]
    return { checks, ready: checks.every(c => c.ok) }
  }

  // ── actions (all RLS-scoped to the signed-in agent) ────────────────────────
  const patchInvoice = async (id: number, patch: Partial<Invoice>): Promise<string | null> => {
    const sb = sbRef.current
    if (!sb) return 'Not signed in. Refresh and try again.'
    setBusy(`inv-${id}`)
    const { error } = await sb.from('invoices').update(patch).eq('id', id)
    setBusy(null)
    if (error) return `Not saved: ${error.message}`
    setInvoices(prev => prev.map(i => (i.id === id ? { ...i, ...patch } : i)))
    return null
  }

  // The drawer's one Save: typed invoice fields + AP contact in a single write.
  // Returns an error message for the drawer to show inline, or null on success.
  const saveDetail = async (inv: Invoice, patch: Partial<Invoice>, form: { name: string; email: string; cc: string; phone: string; saveToBuilding: boolean } | null): Promise<string | null> => {
    const sb = sbRef.current
    if (!sb) return 'Not signed in. Refresh and try again.'
    const full: Partial<Invoice> = { ...patch }
    let email = ''
    let cc: string[] = []
    if (form) {
      email = form.email.trim().toLowerCase()
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return 'AP email doesn’t look right.'
      cc = form.cc.split(/[,\s]+/).map(c => c.trim().toLowerCase()).filter(Boolean)
      const bad = cc.find(c => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c))
      if (bad) return `CC email looks wrong: ${bad}`
      full.ap_email = email || null
      full.ap_cc_emails = cc
    }
    setBusy(`inv-${inv.id}`)
    if (Object.keys(full).length > 0) {
      const { error } = await sb.from('invoices').update(full).eq('id', inv.id)
      if (error) { setBusy(null); return `Not saved: ${error.message}` }
    }
    if (form && email && form.saveToBuilding && inv.building_id) {
      const { error: apErr } = await sb.from('building_ap_contacts').upsert(
        { building_id: inv.building_id, ap_name: form.name || null, ap_email: email, ap_cc_emails: cc, ap_phone: form.phone || null, verified_by: user?.email, verified_at: new Date().toISOString() },
        { onConflict: 'building_id' },
      )
      if (apErr) { setBusy(null); await load(); return `Saved on this invoice, but not as ${inv.building_name}’s AP contact: ${apErr.message}` }
    }
    setBusy(null)
    await load()
    const PDF_FIELDS: (keyof Invoice)[] = ['tenant_name', 'unit_number', 'lease_start', 'lease_term_months', 'building_name', 'building_address', 'amount', 'invoice_date', 'due_date']
    if (PDF_FIELDS.some(f => f in patch)) await regenPdf(inv)
    return null
  }

  // Unsaved edits in the drawer block closing it without a confirm.
  const drawerDirty = useRef(false)
  const onDirtyChange = useCallback((d: boolean) => { drawerDirty.current = d }, [])
  const closeDrawer = () => {
    if (drawerDirty.current && !confirm('Discard unsaved changes?')) return
    drawerDirty.current = false
    setOpenId(null)
  }
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (drawerDirty.current) { e.preventDefault(); e.returnValue = '' } }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [])

  const upload = async (inv: Invoice, file: File, kind: 'broker_reg' | 'other') => {
    const sb = sbRef.current
    if (!sb) return
    if (file.size > 15 * 1024 * 1024) return showToast('File is over 15 MB')
    const ext = (file.name.split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '')
    const base = kind === 'broker_reg' ? 'broker-registration' : file.name.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9-_]/g, '-').slice(0, 40) || 'attachment'
    const path = `${inv.agent_id}/${inv.invoice_number}/${base}-${Date.now()}.${ext}`
    setBusy(`up-${inv.id}`)
    const { error } = await sb.storage.from(BUCKET).upload(path, file, { contentType: file.type || undefined })
    if (error) {
      setBusy(null)
      return showToast(`Upload failed: ${error.message}`)
    }
    const { error: rowErr } = await sb.from('invoice_attachments').insert({ invoice_id: inv.id, kind, storage_path: path, file_name: `${base}.${ext}` })
    setBusy(null)
    if (rowErr) return showToast(`Uploaded, but not linked: ${rowErr.message}`)
    await load()
  }

  const uploadW9 = async (file: File) => {
    const sb = sbRef.current
    if (!sb) return
    if (!/pdf$/i.test(file.type) && !/\.pdf$/i.test(file.name)) return showToast('W-9 must be a PDF')
    setBusy('w9')
    const { error } = await sb.storage.from(BUCKET).upload(W9_PATH, file, { contentType: 'application/pdf', upsert: true })
    setBusy(null)
    if (error) return showToast(`W-9 upload failed: ${error.message}`)
    setW9OnFile(true)
  }

  const openFile = async (path: string) => {
    const sb = sbRef.current
    if (!sb) return
    const { data, error } = await sb.storage.from(BUCKET).createSignedUrl(path, 300)
    if (error || !data) return showToast('Could not open file')
    window.open(data.signedUrl, '_blank', 'noopener')
  }

  const removeAttachment = async (att: Attachment) => {
    const sb = sbRef.current
    if (!sb) return
    const { error } = await sb.from('invoice_attachments').delete().eq('id', att.id)
    if (error) return showToast(`Not removed: ${error.message}`)
    await sb.storage.from(BUCKET).remove([att.storage_path])
    setAttachments(prev => prev.filter(a => a.id !== att.id))
  }

  // Sends the invoice from the agent's own Gmail with invoice PDF, W-9 and broker registration attached.
  const sendInvoice = async (inv: Invoice): Promise<string | null> => {
    const sb = sbRef.current
    if (!sb) return 'Not ready yet'
    const { data: { session } } = await sb.auth.getSession()
    if (!session?.access_token) return 'Not signed in'
    try {
      const res = await fetch('/api/invoices/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify({ invoiceId: inv.id }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) return json.error ?? 'Send failed'
      await load()
      return null
    } catch (e) {
      return e instanceof Error ? e.message : 'Send failed'
    }
  }

  const regenPdf = async (inv: Invoice) => {
    const sb = sbRef.current
    if (!sb) return
    setBusy(`regen-${inv.id}`)
    const { data: { session } } = await sb.auth.getSession()
    const token = session?.access_token
    if (!token) { showToast('Not signed in'); setBusy(null); return }
    try {
      const res = await fetch('/api/invoices/regenerate-pdf', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ invoiceId: inv.id }),
      })
      const json = await res.json()
      if (!res.ok) throw new Error(json.error ?? 'Failed')
      await load()
    } catch (e) {
      showToast(`Regen failed: ${e instanceof Error ? e.message : 'unknown error'}`)
    } finally {
      setBusy(null)
    }
  }

  const openNew = async () => {
    const sb = sbRef.current
    if (!sb) return
    setNewOpen(true)
    const { data } = await sb
      .from('leads')
      .select('id,name,building_name,unit,commission_actual,closed_at')
      .eq('stage', 'Closed Won')
      .order('closed_at', { ascending: false })
    const invoicedLeadIds = new Set(invoices.filter(i => i.status !== 'void').map(i => i.lead_id))
    setClosedDeals(((data ?? []) as ClosedDeal[]).filter(d => !invoicedLeadIds.has(d.id)))
  }

  const createFromDeal = async (leadId: number) => {
    const sb = sbRef.current
    if (!sb) return
    const { data: { session } } = await sb.auth.getSession()
    if (!session) return showToast('Sign in again')
    setBusy(`new-${leadId}`)
    const res = await fetch('/api/invoices/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify({ leadId }),
    })
    const payload = await res.json().catch(() => ({}))
    setBusy(null)
    if (!res.ok) return showToast(payload.error || 'Invoice could not be created')
    setNewOpen(false)
    await load()
    setOpenId(payload.id)
  }

  // ── auth screens ───────────────────────────────────────────────────────────
  if (authStatus !== 'approved') {
    return (
      <div style={{ minHeight: '100vh', background: C.bg, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16, fontFamily: '"Inter", sans-serif' }}>
        <div style={{ background: C.surface, borderRadius: 16, boxShadow: '0 2px 8px rgba(0,0,0,0.05)', padding: 28, maxWidth: 380, width: '100%', textAlign: 'center' }}>
          <Wordmark />
          <p style={{ color: C.muted, fontSize: 14, margin: '18px 0 20px' }}>
            {authStatus === 'loading' ? 'Loading…' : authStatus === 'denied' ? 'This account does not have agent access.' : 'Sign in on the agent portal to see your invoices.'}
          </p>
          {authStatus !== 'loading' && (
            <a href="/agent" style={{ display: 'inline-block', background: C.pink, color: '#fff', padding: '11px 18px', borderRadius: 10, fontWeight: 600, fontSize: 14, textDecoration: 'none' }}>
              Go to agent portal
            </a>
          )}
        </div>
      </div>
    )
  }

  // ── page ───────────────────────────────────────────────────────────────────
  return (
    <div className="ar">
      <style>{css}</style>

      <div className="ar-top">
        <div className="ar-top-left">
          <Wordmark />
          <nav className="ar-tabs-nav">
            <a href="/agent">Pipeline</a>
            <a href="/agent/inbox">Inbox</a>
            <a href="/agent/invoices" aria-current="page">Invoices</a>
          </nav>
        </div>
        <div className="ar-user">
          <div className="ar-avatar">{user?.name.substring(0, 2).toUpperCase()}</div>
          <span>{user?.name} · Agent</span>
        </div>
      </div>

      <main className="ar-main">
        <div className="ar-head">
          <div>
            <h1>Invoices <span>· {live.length}</span></h1>
            <p>{!isOwner ? 'Your deals and your cut, from draft to paid.' : agentView === 'owner' ? `Everyone's invoices with each agent's split.` : agentView === 'seb' ? "Seb's deals and his cut." : 'Your deals.'}</p>
          </div>
          <button className="btn btn-pink" onClick={openNew}>+ New invoice</button>
        </div>

        <div className="xl-bar">
          {isOwner && (
            <div className="seg" role="group" aria-label="View">
              {([['mine', 'My invoices'], ['seb', "Seb's"], ['owner', 'Owner · splits']] as [AgentView, string][]).map(([k, label]) => (
                <button key={k} className={agentView === k ? 'on' : ''} onClick={() => setAgentView(k)}>{label}</button>
              ))}
            </div>
          )}
          <input className="ar-search" placeholder="Search client, building, invoice #…" value={query} onChange={e => setQuery(e.target.value)} />
        </div>

        <div className="hero-stats">
          <div className="stat">
            <div className="stat-value">{usd(sum(visible))}</div>
            <div className="stat-label">{visible.length} invoice{visible.length === 1 ? '' : 's'}</div>
          </div>
          {showSplits && (
            <>
              <div className="stat">
                <div className="stat-value">{usd(visible.filter(i => !isDonDeal(i)).reduce((s, i) => s + splitOf(i).agent, 0))}</div>
                <div className="stat-label">{isOwner ? "Seb's cut" : 'Your cut'}</div>
              </div>
              {isOwner && (
                <div className="stat">
                  <div className="stat-value">{usd(visible.filter(i => !isDonDeal(i)).reduce((s, i) => s + splitOf(i).company, 0))}</div>
                  <div className="stat-label">Company cut</div>
                </div>
              )}
            </>
          )}
        </div>

        <div className="filters-row" role="tablist" aria-label="Status">
          {([{ key: 'all', label: 'All', list: live }, ...pipeline, { key: 'overdue', label: 'Overdue', list: overdue }] as { key: Filter; label: string; list: Invoice[] }[]).map(t => (
            <button key={t.key} role="tab" aria-selected={filter === t.key} className={`pill ${filter === t.key ? 'active' : ''}`} onClick={() => setFilter(t.key)}>
              {t.label} <span className="count">{t.list.length}</span>
            </button>
          ))}
        </div>

        {visible.length === 0 ? (
          <div className="ar-empty">
            {invoices.length === 0
              ? <>No invoices yet. Close a deal in your pipeline and its invoice shows up here as a draft, or tap <strong>+ New invoice</strong> to make one from a deal you already closed.</>
              : 'Nothing matches this filter.'}
          </div>
        ) : (
          <div className="card-grid">
            {visible.map(inv => {
              const { checks, ready } = readiness(inv)
              const missing = missingOf(checks)
              const overdueNow = isOverdue(inv, today)
              const agentDeal = !isDonDeal(inv)
              const split = splitOf(inv)
              const [sBg, sFg] = STATUS_TONE[inv.status]
              return (
                <button key={inv.id} className="inv-card" onClick={() => setOpenId(inv.id)}>
                  <div className="card-top">
                    <div className="who">
                      <div className="avatar" style={avatarStyle(inv.tenant_name)}>{initials(inv.tenant_name)}</div>
                      <div className="who-text">
                        <div className="who-name">
                          {inv.tenant_name}
                          {isOwner && agentView === 'owner' && <span className="agent-tag">{agentLabel(inv.agent_id)}</span>}
                        </div>
                        <div className="who-building">{inv.building_name}{inv.unit_number && inv.unit_number !== 'n/a' ? ` #${inv.unit_number}` : ''}</div>
                      </div>
                    </div>
                    <div className="amount">{usd(inv.amount)}</div>
                  </div>
                  <div className="card-bottom">
                    {inv.status === 'draft' ? (
                      <span className={`chip ${ready ? 'chip-ready' : 'chip-todo'}`}>{ready ? `Ready for ${BROKER_NAME}` : `${missing.length} to do`}</span>
                    ) : (
                      <span className="badge" style={{ background: sBg, color: sFg }}>{STATUS_LABEL[inv.status]}</span>
                    )}
                    <span className={overdueNow ? 'due bad-text' : 'due'}>
                      {inv.status === 'paid'
                        ? `Paid ${friendlyDate(toEasternDate(inv.paid_at))}`
                        : `Due ${friendlyDate(inv.due_date)}${overdueNow ? ` · ${daysBetween(inv.due_date, today)}d late` : ''}`}
                    </span>
                  </div>
                  {showSplits && agentDeal && (
                    <div className="split-line">
                      {inv.lead_type === 'personal' ? '80/20' : '60/40'} split · {agentLabel(inv.agent_id)} {usd(split.agent)} · Company {usd(split.company)}
                    </div>
                  )}
                </button>
              )
            })}
          </div>
        )}

        <div className="xl-foot">
          <span className={`dot ${w9OnFile ? 'ok' : 'bad'}`} />
          {showSplits && <span>Split: 60/40 company lead · 80/20 personal lead (agent/company).</span>}
          W-9 (305 International Realty LLC) {w9OnFile ? 'on file, attaches to every invoice.' : 'not on file.'}
          {w9OnFile && <button className="linkish" onClick={() => openFile(W9_PATH)}>View</button>}
          <label className="linkish">
            {busy === 'w9' ? 'Uploading…' : w9OnFile ? 'Replace' : 'Upload W-9'}
            <input type="file" accept="application/pdf,.pdf" hidden onChange={e => { const f = e.target.files?.[0]; if (f) uploadW9(f); e.target.value = '' }} />
          </label>
        </div>
      </main>

      <div className={`scrim ${openId != null ? 'open' : ''}`} onClick={closeDrawer} />
      <aside className={`drawer ${openId != null ? 'open' : ''}`}>
        {openId != null && (() => {
          const inv = invoices.find(i => i.id === openId)
          if (!inv) return null
          const { checks, ready } = readiness(inv)
          return (
            <>
              <button className="drawer-close" onClick={closeDrawer} aria-label="Close">×</button>
              <InvoiceDetail
                key={inv.id}
                inv={inv}
                today={today}
                checks={checks}
                ready={ready}
                attachments={attachments.filter(a => a.invoice_id === inv.id)}
                emails={emails.filter(e => e.invoice_id === inv.id)}
                apContact={inv.building_id ? apContacts[inv.building_id] : undefined}
                busy={busy}
                showAgentTag={isOwner && agentView === 'owner'}
                viewerEmail={user?.email}
                onPatch={patchInvoice}
                onSaveAll={saveDetail}
                onDirtyChange={onDirtyChange}
                onUpload={upload}
                onOpenFile={openFile}
                onRemove={removeAttachment}
                onRegen={regenPdf}
                onSend={sendInvoice}
              />
            </>
          )
        })()}
      </aside>

      {newOpen && (
        <div className="modal-bg" onClick={() => setNewOpen(false)}>
          <div className="modal" onClick={e => e.stopPropagation()} role="dialog" aria-label="New invoice">
            <div className="modal-head">
              <h2>New invoice</h2>
              <button className="x" onClick={() => setNewOpen(false)} aria-label="Close">×</button>
            </div>
            <p className="muted" style={{ margin: '0 0 12px', fontSize: 13 }}>Pick a closed deal. Tenant, unit, lease start, lease term and commission come from the deal. It's saved as a draft and nothing is emailed.</p>
            {closedDeals.length === 0 && <div className="ar-empty" style={{ margin: 0 }}>Every closed deal already has an invoice.</div>}
            <div className="deal-list">
              {closedDeals.map(d => (
                <button key={d.id} className="deal" disabled={busy === `new-${d.id}` || d.commission_actual == null} onClick={() => createFromDeal(d.id)}>
                  <div>
                    <strong>{d.name}</strong>
                    <span>{d.building_name ?? 'No building'} · Unit {d.unit || '—'}</span>
                  </div>
                  <span className="deal-amt">{d.commission_actual != null ? usd(Number(d.commission_actual)) : 'Add commission on the deal first'}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {toast && <div className="toast" role="status">{toast}</div>}
    </div>
  )
}

// ── detail panel ─────────────────────────────────────────────────────────────
type ApForm = { name: string; email: string; cc: string; phone: string; saveToBuilding: boolean }

const ccList = (cc: string) => cc.split(/[,\s]+/).map(s => s.trim().toLowerCase()).filter(Boolean)

// Everything about one invoice, on one surface. Typed fields wait for a single Save;
// status buttons, uploads and toggles still act immediately because they're actions, not edits.
function InvoiceDetail(props: {
  inv: Invoice
  today: string
  checks: { label: string; ok: boolean; na?: boolean }[]
  ready: boolean
  attachments: Attachment[]
  emails: EmailLog[]
  apContact?: ApContact
  busy: string | null
  showAgentTag?: boolean
  viewerEmail?: string
  onPatch: (id: number, patch: Partial<Invoice>) => Promise<string | null>
  onSaveAll: (inv: Invoice, patch: Partial<Invoice>, ap: ApForm | null) => Promise<string | null>
  onDirtyChange: (dirty: boolean) => void
  onUpload: (inv: Invoice, file: File, kind: 'broker_reg' | 'other') => void
  onOpenFile: (path: string) => void
  onRemove: (att: Attachment) => void
  onRegen: (inv: Invoice) => void
  onSend: (inv: Invoice) => Promise<string | null>
}) {
  const { inv, today, checks, ready, attachments, emails, apContact, busy } = props

  // Baselines come from the saved invoice, so "dirty" clears itself after a save reloads it.
  const baseAp: ApForm = {
    name: apContact?.ap_name ?? '',
    email: inv.ap_email ?? apContact?.ap_email ?? '',
    // Only borrow the building's CC list when the invoice has no AP contact of its own yet.
    cc: (inv.ap_email ? inv.ap_cc_emails ?? [] : apContact?.ap_cc_emails ?? []).join(', '),
    phone: apContact?.ap_phone ?? '',
    saveToBuilding: true,
  }
  const [ap, setAp] = useState<ApForm>(baseAp)
  const [tenant, setTenant] = useState(inv.tenant_name)
  const [unit, setUnit] = useState(!inv.unit_number || inv.unit_number === 'n/a' ? '' : inv.unit_number)
  const [leaseStart, setLeaseStart] = useState(inv.lease_start ?? '')
  const [leaseTerm, setLeaseTerm] = useState(String(inv.lease_term_months))
  const [buildingName, setBuildingName] = useState(inv.building_name)
  const [buildingAddress, setBuildingAddress] = useState(inv.building_address ?? '')
  const [amount, setAmount] = useState(usd(inv.amount))
  const [invoiceDate, setInvoiceDate] = useState(inv.invoice_date ?? '')
  const [dueDate, setDueDate] = useState(inv.due_date ?? '')
  const [notes, setNotes] = useState(inv.notes ?? '')

  const [paidAmount, setPaidAmount] = useState(String(inv.amount))
  const [paidDate, setPaidDate] = useState(today)
  const [eta, setEta] = useState(inv.payment_eta ?? '')

  // Prefilled suggestions (a building's saved AP contact) enable Save, but only real typing
  // should trigger the "discard unsaved changes?" guard when closing.
  const [touched, setTouched] = useState(false)
  const [saving, setSaving] = useState(false)
  const [savedFlash, setSavedFlash] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  const pdf = attachments.find(a => a.kind === 'invoice_pdf')
  const brokerFile = attachments.find(a => a.kind === 'broker_reg')
  const otherFiles = attachments.filter(a => a.kind === 'other')
  const missing = missingOf(checks)
  // Plain-English "what's left" for the bottom bar, replacing the old checklist.
  const STEP: Record<string, string> = {
    'AP email': 'add the AP email',
    'Invoice PDF': inv.pdf_stale ? 'regenerate the invoice PDF' : 'make the invoice PDF',
    'W-9': 'upload your W-9',
    'Broker registration': 'upload the broker registration',
  }
  const todo = missing.map(m => STEP[m] ?? m.toLowerCase())
  // After "Email AP" opens Gmail, the main button turns into "Mark sent".
  const [emailed, setEmailed] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [dBg, dFg] = STATUS_TONE[inv.status]

  // What would change on Save. Invalid entries are left out here and caught in save().
  const factPatch: Partial<Invoice> = {}
  if (tenant.trim() && tenant.trim() !== inv.tenant_name) factPatch.tenant_name = tenant.trim()
  if ((unit.trim() || 'n/a') !== (inv.unit_number || 'n/a')) factPatch.unit_number = unit.trim() || 'n/a'
  if (leaseStart && leaseStart !== (inv.lease_start ?? '')) factPatch.lease_start = leaseStart
  const termN = parseInt(leaseTerm, 10)
  if (String(termN) === leaseTerm.trim() && termN !== inv.lease_term_months) factPatch.lease_term_months = termN
  if (buildingName.trim() && buildingName.trim() !== inv.building_name) factPatch.building_name = buildingName.trim()
  if (buildingAddress.trim() !== (inv.building_address ?? '')) factPatch.building_address = buildingAddress.trim() || null
  const amountN = Number(amount.replace(/[$,\s]/g, ''))
  if (amount.trim() && amountN !== inv.amount) factPatch.amount = amountN
  if (invoiceDate && invoiceDate !== (inv.invoice_date ?? '')) factPatch.invoice_date = invoiceDate
  if (dueDate && dueDate !== (inv.due_date ?? '')) factPatch.due_date = dueDate
  if (notes !== (inv.notes ?? '')) factPatch.notes = notes

  const savedCc = (inv.ap_cc_emails ?? []).join(', ')
  const contactFieldsCount = !!inv.building_id && ap.saveToBuilding
  const apDirty =
    ap.email.trim().toLowerCase() !== (inv.ap_email ?? '') ||
    ccList(ap.cc).join(', ') !== savedCc ||
    (contactFieldsCount && (ap.name !== baseAp.name || ap.phone !== baseAp.phone))
  const dirty = Object.keys(factPatch).length > 0 || apDirty

  const { onDirtyChange } = props
  useEffect(() => { onDirtyChange(dirty && touched) }, [dirty, touched, onDirtyChange])

  const save = async () => {
    setSaveError(null)
    if (!tenant.trim()) return setSaveError('Tenant name can’t be empty.')
    if (!buildingName.trim()) return setSaveError('Bill-to building can’t be empty.')
    if (!Number.isFinite(termN) || termN <= 0 || String(termN) !== leaseTerm.trim()) return setSaveError('Lease term must be a whole number of months.')
    if (!Number.isFinite(amountN) || amountN <= 0) return setSaveError('Amount must be a number above $0.')
    setSaving(true)
    const err = await props.onSaveAll(inv, factPatch, apDirty ? ap : null)
    setSaving(false)
    if (err) return setSaveError(err)
    setTouched(false)
    setSavedFlash(true)
    setTimeout(() => setSavedFlash(false), 1800)
  }

  // Immediate actions (status, toggles, void) report failures inline, never as a toast.
  const act = async (patch: Partial<Invoice>) => {
    setActionError(null)
    const err = await props.onPatch(inv.id, patch)
    if (err) setActionError(err)
  }

  const [sending, setSending] = useState(false)
  const [sendFailed, setSendFailed] = useState(false)
  const sendNow = async () => {
    const to = ap.email.trim()
    if (!confirm(`Send this invoice to ${to}? It goes from ${workEmail(props.viewerEmail ?? inv.agent_id)} with the invoice, W-9${inv.broker_reg_required ? ' and broker registration' : ''} attached.`)) return
    setActionError(null)
    setSendFailed(false)
    setSending(true)
    const err = await props.onSend(inv)
    setSending(false)
    if (err) { setSendFailed(true); setActionError(err) }
  }

  const apEmailValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(ap.email.trim())
  // Same message as auto-send, as plain text (a Gmail draft opened from a link can't carry bold).
  const tmpl = buildInvoiceEmail({
    tenantName: inv.tenant_name,
    buildingName: inv.building_name,
    invoiceNumber: inv.invoice_number,
    dueDate: inv.due_date,
    hasBrokerReg: !!brokerFile,
    // Signed by whoever is sending it; the deal's agent is already on the PDF.
    agent: INVOICE_AGENTS[(props.viewerEmail ?? '').toLowerCase()] ?? INVOICE_AGENTS[inv.agent_id.toLowerCase()] ?? { name: agentLabel(inv.agent_id), title: 'Real Estate Associate', phone: '', email: inv.agent_id },
  })
  // Keep the team in the loop: whoever opens the email, the invoice's agent and Don
  // (team lead) are CC'd unless they're the one sending it.
  const DON_WORK = 'don@miamiapartmentguy.com'
  const workEmail = (e: string) => (e.toLowerCase() === OWNER_EMAIL ? DON_WORK : e.toLowerCase())
  const viewer = workEmail(props.viewerEmail ?? '')
  const teamCc = [workEmail(inv.agent_id), DON_WORK].filter(e => e && e !== viewer)
  const allCc = [...new Set([...ccList(ap.cc), ...teamCc])]
  const mailto = `mailto:${ap.email.trim()}${allCc.length ? `?cc=${encodeURIComponent(allCc.join(','))}&` : '?'}subject=${encodeURIComponent(tmpl.subject)}&body=${encodeURIComponent(tmpl.text)}`

  return (
    <div className="drawer-body" onChangeCapture={() => setTouched(true)}>
      <div className="d-head">
        <div className="d-avatar" style={avatarStyle(inv.tenant_name)}>{initials(inv.tenant_name)}</div>
        <div className="d-head-text">
          <div className="d-name">
            {inv.tenant_name}
            {props.showAgentTag && <span className="agent-tag">{agentLabel(inv.agent_id)}</span>}
          </div>
          <div className="d-building">{inv.building_name}{inv.unit_number && inv.unit_number !== 'n/a' ? ` #${inv.unit_number}` : ''}</div>
        </div>
      </div>

      <div className="d-amount-row">
        <div className="d-amount">{usd(inv.amount)}</div>
        <div className="d-status">
          <span className="badge" style={{ background: dBg, color: dFg }}>{STATUS_LABEL[inv.status]}</span>
          {inv.status === 'with_broker' && (
            <>
              <button className="btn btn-ghost btn-sm" onClick={() => act({ status: 'sent', sent_at: new Date().toISOString(), sequence_step: 1 })}>{BROKER_NAME} sent it</button>
              <button className="linkish" onClick={() => act({ status: 'draft', broker_sent_at: null })}>Back to draft</button>
            </>
          )}
        </div>
      </div>

      {(inv.status === 'sent' || inv.status === 'acknowledged' || inv.status === 'escalated') && (
        <div className="d-followup">
          <div className="next-actions">
            <input aria-label="Payment ETA" type="date" value={eta} onChange={e => setEta(e.target.value)} className="fact-input" style={{ width: 150 }} />
            <button className="btn btn-ghost btn-sm" onClick={() => act({ status: 'acknowledged', acknowledged_at: inv.acknowledged_at ?? new Date().toISOString(), payment_eta: eta || null, sequence_paused: true })}>They responded</button>
          </div>
          <div className="next-actions">
            <input aria-label="Amount paid" inputMode="decimal" value={paidAmount} onChange={e => setPaidAmount(e.target.value)} className="fact-input" style={{ width: 100 }} placeholder="Amount" />
            <input aria-label="Date paid" type="date" value={paidDate} onChange={e => setPaidDate(e.target.value)} className="fact-input" style={{ width: 150 }} />
            <button className="btn btn-green btn-sm" onClick={() => {
              const amt = Number(paidAmount.replace(/[$,]/g, ''))
              if (!Number.isFinite(amt) || amt <= 0) return setActionError('Enter the amount paid.')
              act({ status: 'paid', paid_amount: amt, paid_at: new Date(`${paidDate}T12:00:00-05:00`).toISOString(), sequence_paused: true })
            }}>Mark paid</button>
          </div>
        </div>
      )}
      {inv.status === 'paid' && (
        <p className="d-paid">Paid {usd(inv.paid_amount ?? inv.amount)} on {shortDate(toEasternDate(inv.paid_at))}.{inv.paid_amount != null && inv.paid_amount < inv.amount ? <span className="bad-text"> Short {usd(inv.amount - inv.paid_amount)}.</span> : null}</p>
      )}
      {actionError && <p className="inline-error">{actionError}</p>}

      <div className="d-grid">
        <section>
          <h3 className="d-h">Deal</h3>
          <div className="kv"><span className="k">Tenant</span><input className="t" value={tenant} onChange={e => setTenant(e.target.value)} /></div>
          <div className="kv"><span className="k">Unit</span><input className="t" value={unit} onChange={e => setUnit(e.target.value)} placeholder="Add unit" /></div>
          <div className="kv">
            <span className="k">Lease start</span>
            <span className="v">
              <input className="t t-date" type="date" value={leaseStart} onChange={e => { const v = e.target.value; setLeaseStart(v); if (v) setDueDate(addDays(v, 30)) }} />
              <MoveInPill leaseStart={leaseStart || null} today={today} />
            </span>
          </div>
          <div className="kv">
            <span className="k">Lease term</span>
            <span className="v"><input className="t t-num" type="number" min={1} value={leaseTerm} onChange={e => setLeaseTerm(e.target.value)} /><span className="unit">months</span></span>
          </div>

          <h3 className="d-h d-h-gap">Billing</h3>
          <div className="kv"><span className="k">Bill to</span><input className="t" value={buildingName} onChange={e => setBuildingName(e.target.value)} /></div>
          <div className="kv"><span className="k">Address</span><input className="t" value={buildingAddress} onChange={e => setBuildingAddress(e.target.value)} placeholder="Add address" /></div>
          <div className="kv"><span className="k">Amount</span><input className="t" inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} /></div>
          <div className="kv"><span className="k">Invoiced</span><input className="t t-date" type="date" value={invoiceDate} onChange={e => setInvoiceDate(e.target.value)} /></div>
          <div className="kv"><span className="k">Due</span><input className="t t-date" type="date" value={dueDate} onChange={e => setDueDate(e.target.value)} /></div>

          <h3 className="d-h d-h-gap">Documents</h3>
          <div className="kv">
            <span className="k">Invoice PDF</span>
            <span className="v">
              {pdf && !inv.pdf_stale && <span className="ok-mark">✓</span>}
              {pdf && inv.pdf_stale && <span className="need">Out of date</span>}
              {!pdf && <span className="need">Not made yet</span>}
              {pdf && <button className="linkish" onClick={() => props.onOpenFile(pdf.storage_path)}>View</button>}
              <button className={`linkish ${!pdf || inv.pdf_stale ? 'pink' : 'quiet'}`} disabled={busy === `regen-${inv.id}`} onClick={() => props.onRegen(inv)}>
                {busy === `regen-${inv.id}` ? 'Rebuilding…' : pdf ? 'Regenerate' : 'Make PDF'}
              </button>
            </span>
          </div>
          {brokerFile && (
            <div className="kv">
              <span className="k">Broker reg.</span>
              <span className="v">
                <span className="ok-mark">✓</span>
                <button className="linkish" onClick={() => props.onOpenFile(brokerFile.storage_path)}>View</button>
                <button className="linkish quiet" onClick={() => props.onRemove(brokerFile)}>Remove</button>
              </span>
            </div>
          )}
          {inv.broker_reg_required && !brokerFile && (
            // Paper form: one slim line you can tap (phones offer the camera) or drop a scan on.
            <div className="kv">
              <span className="k">Broker reg.</span>
              <span className="v">
                <label
                  className={`drop ${dragOver ? 'over' : ''} ${busy === `up-${inv.id}` ? 'busy' : ''}`}
                  onDragOver={e => { e.preventDefault(); setDragOver(true) }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={e => { e.preventDefault(); setDragOver(false); const f = e.dataTransfer.files?.[0]; if (f) props.onUpload(inv, f, 'broker_reg') }}
                >
                  {busy === `up-${inv.id}` ? 'Uploading…' : '+ Add photo or file'}
                  <input type="file" accept="image/*,application/pdf,.pdf,.heic" hidden onChange={e => { const f = e.target.files?.[0]; if (f) props.onUpload(inv, f, 'broker_reg'); e.target.value = '' }} />
                </label>
                <button className="linkish quiet" onClick={() => act({ broker_reg_required: false })}>Not needed</button>
              </span>
            </div>
          )}
          {otherFiles.map(a => (
            <div className="kv" key={a.id}>
              <span className="k">File</span>
              <span className="v">
                <button className="linkish" onClick={() => props.onOpenFile(a.storage_path)}>{a.file_name}</button>
                <button className="linkish quiet" onClick={() => props.onRemove(a)}>Remove</button>
              </span>
            </div>
          ))}
        </section>

        <section>
          <h3 className="d-h">Accounts payable</h3>
          <div className="kv"><span className="k">AP email</span><input className="t" type="email" inputMode="email" autoComplete="off" value={ap.email} onChange={e => setAp({ ...ap, email: e.target.value })} placeholder="ap@building.com" /></div>
          <div className="kv"><span className="k">CC</span><input className="t" value={ap.cc} onChange={e => setAp({ ...ap, cc: e.target.value })} placeholder="Add, separated by commas" /></div>
          <div className="kv"><span className="k">Contact</span><input className="t" value={ap.name} onChange={e => setAp({ ...ap, name: e.target.value })} placeholder="Add name" /></div>
          <div className="kv"><span className="k">Phone</span><input className="t" type="tel" value={ap.phone} onChange={e => setAp({ ...ap, phone: e.target.value })} placeholder="Add phone" /></div>
          {inv.building_id && <p className="ap-note">Saved as {inv.building_name}’s AP contact for future invoices.</p>}
          {!inv.ap_email && apContact?.ap_email && <p className="ap-note">Filled in from {inv.building_name}’s saved contact. Save to use it here.</p>}
        </section>
      </div>

      <section className="d-sec">
        <h3 className="d-h">Notes</h3>
        <textarea className="notes-area" rows={3} value={notes} onChange={e => setNotes(e.target.value)} placeholder="Who you spoke with, what they said" />
      </section>

      <section className="d-sec">
        <h3 className="d-h">Email history</h3>
        {emails.length === 0
          ? <p className="hint">No emails sent yet.</p>
          : <ul className="log">{emails.map(e => <li key={e.id}><span className="mono">#{e.step}</span> {shortDate(toEasternDate(e.sent_at))} · {e.subject}{e.status !== 'sent' ? ` (${e.status})` : ''}</li>)}</ul>}
        {(inv.status === 'sent' || inv.status === 'acknowledged' || inv.status === 'escalated') && (
          <button className="btn btn-ghost btn-sm" style={{ marginTop: 10 }} onClick={() => act({ sequence_paused: !inv.sequence_paused })}>
            {inv.sequence_paused ? 'Resume follow-ups' : 'Pause follow-ups'}
          </button>
        )}
      </section>

      <div className="foot-links">
        <label className="linkish quiet">
          {busy === `up-${inv.id}` ? 'Uploading…' : '+ Attach other file'}
          <input type="file" accept="image/*,application/pdf,.pdf,.heic" hidden onChange={e => { const f = e.target.files?.[0]; if (f) props.onUpload(inv, f, 'other'); e.target.value = '' }} />
        </label>
        {!inv.broker_reg_required && !brokerFile && (
          <button className="linkish quiet" onClick={() => act({ broker_reg_required: true })}>+ Needs broker registration</button>
        )}
        {inv.status !== 'paid' && inv.status !== 'void' && (
          <button className="linkish quiet danger" onClick={() => { if (confirm('Void this invoice? It stops all follow-ups.')) act({ status: 'void', sequence_paused: true }) }}>Void invoice</button>
        )}
      </div>

      <div className="save-bar">
        {saveError ? <span className="bar-msg bad" role="alert">{saveError}</span>
          : savedFlash ? <span className="bar-msg good" role="status">Saved</span>
          : dirty ? <span className="bar-msg">Unsaved changes</span>
          : inv.status === 'draft' && !ready ? <span className="bar-msg todo">To send this, {todo.join(' and ')}.</span>
          : inv.status === 'draft' && emailed ? <span className="bar-msg">Sent it from Gmail?</span>
          : <span className="bar-msg" />}
        {(dirty || saving) && (
          <button className="btn btn-ghost btn-save" disabled={saving} onClick={save}>{saving ? 'Saving…' : 'Save'}</button>
        )}
        {inv.status === 'draft' && ready && apEmailValid && !dirty && !emailed && (
          <>
            <a className="linkish quiet" href={mailto} onClick={() => setEmailed(true)}>Write it in Gmail instead</a>
            <button className="btn btn-dark" disabled={sending} onClick={sendNow}>{sending ? 'Sending…' : 'Send to AP'}</button>
          </>
        )}
        {inv.status === 'draft' && ready && emailed && (
          <>
            <a className="linkish quiet" href={mailto}>Open Gmail again</a>
            <button className="btn btn-dark" onClick={() => act({ status: 'sent', sent_at: new Date().toISOString(), sequence_step: 1 })}>Mark sent</button>
          </>
        )}
      </div>
    </div>
  )
}

// ── small pieces ─────────────────────────────────────────────────────────────
function Wordmark() {
  return (
    <span style={{ fontFamily: '"Archivo", sans-serif', fontWeight: 900, fontSize: 17, letterSpacing: '-0.01em', whiteSpace: 'nowrap' }}>
      <span style={{ color: C.ink }}>MIAMI APARTMENT</span>
      <span style={{ color: C.pink }}>GUY</span>
    </span>
  )
}

function Tile({ label, value, sub, color = C.ink, bar }: { label: string; value: string; sub: string; color?: string; bar?: number }) {
  return (
    <div className="tile">
      <p className="lbl">{label}</p>
      <p className="val" style={{ color }}>{value}</p>
      <p className="sub">{sub}</p>
      {bar != null && <div className="bar"><div style={{ width: `${Math.min(100, Math.round(bar * 100))}%` }} /></div>}
    </div>
  )
}

function Strip({ label, value, note }: { label: string; value: string; note: string }) {
  return (
    <div className="tile">
      <p className="lbl">{label}</p>
      <p className="val">{value}</p>
      <p className="sub"><span style={{ color: C.pink }}>✓</span> {note}</p>
    </div>
  )
}

const css = `
.xl-bar { display:flex; flex-wrap:wrap; gap:10px; align-items:center; margin-bottom:10px; }
.xl-foot { display:flex; flex-wrap:wrap; gap:8px; align-items:center; margin-top:12px; font-size:12.5px; color:${C.muted}; }

/* Hero numbers — Airbnb-style big figure + small label, no card chrome. */
.hero-stats { display:flex; gap:40px; flex-wrap:wrap; padding:4px 0 20px; border-bottom:1px solid ${C.border}; margin-bottom:4px; }
.stat-value { font-size:28px; font-weight:800; letter-spacing:-0.02em; color:${C.ink}; font-variant-numeric:tabular-nums; }
.stat-label { font-size:13px; color:${C.muted}; margin-top:2px; }

/* Status filter pills. */
.filters-row { display:flex; flex-wrap:wrap; gap:8px; }
.pill { border:1px solid ${C.border}; background:#fff; color:${C.text}; padding:8px 14px; border-radius:999px; font:600 13px "Inter",sans-serif; cursor:pointer; white-space:nowrap; transition:background .15s ease, color .15s ease, border-color .15s ease; }
.pill:hover { border-color:#D0D0D0; }
.pill .count { color:${C.muted}; font-weight:500; }
.pill.active { background:${C.ink}; border-color:${C.ink}; color:#fff; }
.pill.active .count { color:rgba(255,255,255,.7); }

/* Card grid — one invoice, one card. Everything else lives in the drawer. */
.card-grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(280px, 1fr)); gap:14px; }
.inv-card { display:block; width:100%; text-align:left; font:inherit; color:inherit; background:#fff; border:1px solid ${C.border}; border-radius:16px; padding:18px; cursor:pointer; transition:box-shadow .15s ease, transform .15s ease, border-color .15s ease; }
.inv-card:hover { box-shadow:0 6px 20px rgba(0,0,0,.08); transform:translateY(-2px); border-color:transparent; }
.card-top { display:flex; align-items:flex-start; justify-content:space-between; gap:10px; }
.who { display:flex; align-items:center; gap:12px; min-width:0; }
.avatar { flex:none; width:38px; height:38px; border-radius:50%; display:flex; align-items:center; justify-content:center; font-weight:700; font-size:13px; }
.who-text { min-width:0; }
.who-name { font-size:15px; font-weight:700; color:${C.ink}; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.who-building { font-size:12.5px; color:${C.muted}; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.amount { font-size:15px; font-weight:700; color:${C.ink}; white-space:nowrap; font-variant-numeric:tabular-nums; }
.card-bottom { display:flex; align-items:center; justify-content:space-between; gap:10px; margin-top:14px; }
.due { font-size:12.5px; color:${C.muted}; white-space:nowrap; }
.split-line { font-size:11.5px; color:${C.muted}; margin-top:10px; padding-top:10px; border-top:1px solid ${C.border}; }

/* Slide-over drawer, replaces the inline expand row. */
.scrim { position:fixed; inset:0; background:rgba(17,17,17,.35); opacity:0; pointer-events:none; transition:opacity .2s ease; z-index:40; }
.scrim.open { opacity:1; pointer-events:auto; }
.drawer { position:fixed; top:0; right:0; bottom:0; width:min(680px, 100vw); background:#fff; box-shadow:-12px 0 32px rgba(0,0,0,.14); transform:translateX(100%); transition:transform .25s ease; z-index:50; overflow-y:auto; }
.drawer.open { transform:translateX(0); }
.drawer-close { position:fixed; top:20px; right:calc(min(680px, 100vw) - 56px); width:36px; height:36px; border-radius:50%; border:1px solid ${C.border}; background:#fff; display:flex; align-items:center; justify-content:center; font-size:20px; line-height:1; cursor:pointer; color:${C.ink}; z-index:51; }
.drawer-close:hover { background:${C.bg}; }
.drawer-body { padding:76px 32px 0; }
.d-head { display:flex; align-items:center; gap:14px; }
.d-avatar { flex:none; width:48px; height:48px; border-radius:50%; display:flex; align-items:center; justify-content:center; font-weight:700; font-size:16px; }
.d-name { font-size:18px; font-weight:800; letter-spacing:-0.01em; color:${C.ink}; }
.d-building { font-size:13px; color:${C.muted}; margin-top:2px; }
.d-amount-row { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; margin:18px 0 14px; }
.d-status { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
.btn-sm { padding:7px 14px; font-size:12.5px; }
.d-followup { display:flex; flex-direction:column; gap:8px; margin-bottom:12px; }
.d-paid { font-size:13px; margin:0 0 12px; }
.inline-error { color:${C.red}; font-size:12.5px; font-weight:600; margin:0 0 8px; }
.d-grid { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr); gap:28px; margin-top:22px; padding-top:22px; border-top:1px solid ${C.border}; }
.d-sec { margin-top:22px; padding-top:20px; border-top:1px solid ${C.border}; }
.d-h { font-size:11px; font-weight:700; letter-spacing:.06em; text-transform:uppercase; color:${C.faint}; margin:0 0 12px; display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.d-h .chip { text-transform:none; letter-spacing:0; }
.checks.checks-row { flex-direction:row; flex-wrap:wrap; gap:8px 20px; }
.notes-area { width:100%; font:13px "Inter",sans-serif; padding:10px 12px; border:1px solid ${C.border}; border-radius:10px; resize:vertical; color:${C.text}; }
.notes-area:focus { outline:none; border-color:${C.pink}; }
.save-bar { position:sticky; bottom:0; display:flex; align-items:center; justify-content:flex-end; gap:10px; flex-wrap:wrap; margin:26px -32px 0; padding:14px 32px calc(14px + env(safe-area-inset-bottom,0px)); background:#fff; border-top:1px solid ${C.border}; }
.bar-msg { margin-right:auto; font-size:13px; font-weight:600; color:${C.muted}; }
.bar-msg.todo { color:${C.pink}; } .bar-msg.good { color:${C.green}; } .bar-msg.bad { color:${C.red}; }
.docs { display:flex; flex-direction:column; gap:10px; margin-top:16px; font-size:13px; }
.doc { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
.doc-lbl { width:110px; flex:none; color:${C.muted}; }
/* Drawer fields read like text: a border shows on hover, pink on focus. One click edits. */
.kv { display:grid; grid-template-columns:84px minmax(0,1fr); align-items:center; gap:10px; min-height:36px; }
.kv .k { font-size:12.5px; color:${C.muted}; }
.kv .v { display:flex; align-items:center; gap:8px; flex-wrap:nowrap; min-width:0; font-size:13.5px; }
.t { font:500 14px "Inter",sans-serif; color:${C.ink}; padding:6px 8px; margin-left:-9px; border:1px solid transparent; border-radius:8px; background:transparent; width:100%; min-width:0; }
.t:hover { border-color:${C.border}; background:#FAFAF9; }
.t:focus { outline:none; border-color:${C.pink}; background:#fff; }
.t::placeholder { color:${C.faint}; font-weight:400; }
.t-date { width:138px; flex:none; } .t-num { width:3.2em; flex:none; }
.unit { font-size:14px; font-weight:500; color:${C.ink}; margin-left:-10px; }
.d-h-gap { margin-top:22px; }
.ap-note { font-size:12px; color:${C.muted}; margin:10px 0 0; line-height:1.45; }
.drop { display:inline-flex; align-items:center; padding:6px 12px; border:1px dashed ${C.pink}; border-radius:999px; color:${C.pink}; font-size:12.5px; font-weight:600; cursor:pointer; transition:background .15s ease; }
.drop:hover, .drop.over { background:${C.pinkSoft}; border-style:solid; }
.drop.busy { opacity:.6; pointer-events:none; }
.ok-mark { color:${C.green}; font-weight:700; }
.need { color:${C.pink}; font-weight:600; }
.linkish.pink { color:${C.pink}; font-weight:600; }
.linkish.quiet { color:${C.muted}; font-size:12.5px; }
.linkish.quiet.danger { color:${C.red}; }
label.linkish { display:inline; }
.foot-links { display:flex; flex-wrap:wrap; gap:18px; margin-top:24px; padding-top:18px; border-top:1px solid ${C.border}; }
.saved-note { font-size:12.5px; font-weight:600; color:${C.green}; opacity:0; transition:opacity .2s ease; }
.saved-note.show { opacity:1; }
.btn-save { min-width:96px; }
.btn-save:disabled { opacity:.35; cursor:default; filter:none; }
@media (max-width:720px){ .d-grid { grid-template-columns:1fr; gap:22px; } .drawer-body { padding:76px 20px 0; } .save-bar { margin:26px -20px 0; padding-left:20px; padding-right:20px; } }
.d-amount { font-size:24px; font-weight:800; letter-spacing:-0.02em; color:${C.ink}; }
@media (prefers-reduced-motion: reduce){ .scrim, .drawer, .inv-card { transition:none; } }
.ar-split { display:flex; flex-wrap:wrap; gap:16px; align-items:baseline; background:#fff; border:1px solid ${C.border}; border-radius:12px; padding:10px 14px; margin-bottom:12px; font-size:13px; color:${C.text}; }
.ar-split strong { font-size:16px; margin-left:4px; }
.tbl-wrap { overflow-x:auto; background:#fff; border:1px solid ${C.border}; border-radius:14px; }
.tbl { width:100%; min-width:760px; border-collapse:collapse; font-size:13px; }
.tbl th { text-align:left; font-weight:700; font-size:11.5px; color:${C.muted}; padding:10px 12px; border-bottom:1px solid ${C.border}; white-space:nowrap; background:#FAFAF8; }
.tbl td { padding:10px 12px; border-bottom:1px solid ${C.border}; vertical-align:top; color:${C.text}; }
.tbl th + th, .tbl td + td { border-left:1px solid ${C.border}; }
.tbl .tr { cursor:pointer; } .tbl .tr:hover { background:#FAFAF8; } .tbl .tr.open { background:#F7F7F5; }
.tbl .tr.tone-red td:first-child { box-shadow:inset 3px 0 0 ${C.red}; }
.tbl .muted { font-size:11.5px; }
.tbl .tr-detail > td { padding:0; background:${C.bg}; }
.ok-text { color:${C.green}; font-weight:600; }
.split-sel { font:600 12px "Inter",sans-serif; border:1px solid ${C.border}; border-radius:8px; padding:4px 6px; background:#fff; color:${C.text}; }
.ar-pipe { display:grid; grid-template-columns:repeat(5,minmax(0,1fr)); gap:8px; margin-bottom:12px; }
@media (max-width:860px){ .ar-pipe { grid-template-columns:repeat(2,minmax(0,1fr)); } }
.pipe { display:flex; flex-direction:column; gap:2px; text-align:left; background:#fff; border:1px solid ${C.border}; border-radius:12px; padding:10px 12px; cursor:pointer; font:500 12px "Inter",sans-serif; color:${C.muted}; }
.pipe strong { font-size:20px; color:${C.ink}; }
.pipe.on { border-color:${C.ink}; box-shadow:0 0 0 1px ${C.ink}; }
.pipe-label { display:flex; align-items:center; gap:6px; font-weight:600; }
.pipe .dot { width:7px; height:7px; border-radius:50%; display:inline-block; }
.agent-tag { margin-left:6px; padding:1px 7px; border-radius:999px; background:#F1F1EF; color:${C.muted}; font-size:10.5px; font-weight:700; vertical-align:2px; }
.movein-pill { display:inline-flex; margin-left:6px; padding:2px 7px; border-radius:999px; font-size:10.5px; font-weight:700; white-space:nowrap; vertical-align:1px; }
.fact-input { font:13px "Inter",sans-serif; color:${C.ink}; background:#fff; border:1px solid ${C.border}; border-radius:6px; padding:3px 7px; width:100%; outline:none; }
.fact-input:focus { border-color:${C.pink}; }
.facts dd { display:flex; align-items:center; gap:0; flex-wrap:wrap; }
.facts .bill-to { display:flex; flex-direction:column; gap:4px; width:100%; }
.ar { background:${C.bg}; color:${C.text}; font-family:"Inter",sans-serif; min-height:100vh; }
.ar *, .ar *::before, .ar *::after { box-sizing:border-box; }
body { margin:0; }
.ar .muted { color:${C.muted}; }
.ar .mono { font-family: ui-monospace, "SF Mono", Menlo, monospace; font-size:12px; color:${C.muted}; }
.ar-top { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:16px max(16px, env(safe-area-inset-right,0px)) 16px max(16px, env(safe-area-inset-left,0px)); border-bottom:1px solid ${C.border}; background:#fff; position:sticky; top:0; z-index:20; }
@media (min-width:768px){ .ar-top { padding-left:32px; padding-right:32px; } }
.ar-top-left { display:flex; align-items:center; gap:18px; min-width:0; }
.ar-tabs-nav { display:flex; gap:4px; }
.ar-tabs-nav a { font-size:11px; font-weight:700; letter-spacing:.06em; text-transform:uppercase; color:${C.faint}; text-decoration:none; padding:6px 10px; border-radius:8px; }
.ar-tabs-nav a[aria-current="page"] { color:${C.pink}; background:${C.pinkSoft}; }
.ar-tabs-nav a:hover { color:${C.ink}; }
.ar-user { display:flex; align-items:center; gap:8px; padding:6px 12px 6px 6px; border-radius:100px; background:${C.bg}; border:1px solid ${C.border}; font-size:13.5px; font-weight:600; }
.ar-avatar { width:30px; height:30px; border-radius:50%; background:${C.greenSoft}; color:${C.green}; display:flex; align-items:center; justify-content:center; font-size:12px; font-weight:700; }
@media (max-width:640px){
  .ar-user span { display:none; } .ar-user { padding:4px; }
  .ar-top-left { flex-direction:column; align-items:flex-start; gap:6px; }
  .ar-tabs-nav a { padding:4px 8px; }
  .ar .tile { padding:.85rem 1rem; } .ar .tile .val { font-size:22px; }
}

.ar-main { max-width:1480px; margin:0 auto; padding:20px max(16px, env(safe-area-inset-right,0px)) 40px max(16px, env(safe-area-inset-left,0px)); display:flex; flex-direction:column; gap:14px; }
@media (min-width:768px){ .ar-main { padding-left:24px; padding-right:24px; } }
.ar-head { display:flex; align-items:flex-end; justify-content:space-between; gap:12px; flex-wrap:wrap; }
.ar-head h1 { font-family:"Archivo",sans-serif; font-size:22px; font-weight:800; letter-spacing:-.01em; margin:0; color:${C.ink}; }
.ar-head h1 span { color:${C.faint}; font-size:16px; font-weight:500; margin-left:4px; }
.ar-head p { margin:4px 0 0; font-size:13px; color:${C.muted}; }
.ar-banner { background:${C.indigoSoft}; color:#3730A3; border-radius:12px; padding:10px 14px; font-size:13px; line-height:1.5; }

.btn { display:inline-flex; align-items:center; justify-content:center; gap:6px; border:none; border-radius:999px; padding:10px 18px; font:600 13px "Inter",sans-serif; cursor:pointer; transition:filter .12s, background .12s; text-decoration:none; white-space:nowrap; }
.btn:disabled { opacity:.5; cursor:default; }
.btn:focus-visible, .ar button:focus-visible, .ar input:focus-visible, .ar textarea:focus-visible { outline:2px solid ${C.pink}; outline-offset:2px; }
.btn-pink { background:${C.pink}; color:#fff; } .btn-pink:hover { filter:brightness(.95); }
.btn-dark { background:${C.ink}; color:#fff; } .btn-dark:hover { filter:brightness(1.2); }
.btn-green { background:${C.green}; color:#fff; } .btn-green:hover { filter:brightness(1.1); }
.btn-ghost { background:#fff; color:${C.text}; border:1px solid ${C.border}; } .btn-ghost:hover { border-color:${C.pink}; }
.linkish { background:none; border:none; padding:0; font:500 13px "Inter",sans-serif; color:${C.text}; text-decoration:underline; text-underline-offset:2px; cursor:pointer; }
.linkish.danger, .bad-text { color:${C.red}; }
.row-gap { display:flex; gap:8px; flex-wrap:wrap; }

.ar-tiles { display:grid; grid-template-columns:repeat(4,1fr); gap:12px; }
@media (max-width:860px){ .ar-tiles { grid-template-columns:repeat(2,1fr); } }
.tile { background:#fff; border-radius:16px; box-shadow:0 2px 8px rgba(0,0,0,.05); padding:1rem 1.25rem; min-width:0; }
.tile .lbl { font-size:11px; font-weight:600; color:${C.faint}; letter-spacing:.05em; text-transform:uppercase; margin:0 0 8px; }
.tile .val { font-size:26px; font-weight:700; color:${C.ink}; margin:0; font-variant-numeric:tabular-nums; overflow:hidden; text-overflow:ellipsis; }
.tile .sub { font-size:12px; color:${C.muted}; margin:6px 0 0; }
.tile .bar { height:4px; background:${C.border}; border-radius:4px; margin-top:10px; overflow:hidden; }
.tile .bar div { height:100%; background:${C.green}; border-radius:4px; }

.ar-w9 { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; background:#fff; border-radius:12px; box-shadow:0 2px 8px rgba(0,0,0,.05); padding:12px 14px; font-size:13px; }
.dot { display:inline-block; width:8px; height:8px; border-radius:50%; margin-right:8px; vertical-align:middle; }
.dot.ok { background:${C.green}; } .dot.bad { background:${C.red}; }

.ar-filters { display:flex; gap:10px; flex-wrap:wrap; align-items:center; }
.ar-search { flex:1 1 240px; min-width:0; background:#fff; border:1px solid ${C.border}; border-radius:999px; padding:9px 16px; font:13.5px "Inter",sans-serif; color:${C.text}; outline:none; }
.ar-search:focus { border-color:${C.pink}; }
.seg { display:flex; background:#fff; border:1px solid ${C.border}; border-radius:999px; overflow:hidden; max-width:100%; }
.seg button { background:none; border:none; padding:8px 14px; font:600 12.5px "Inter",sans-serif; color:${C.muted}; cursor:pointer; white-space:nowrap; }
.seg button span { color:${C.faint}; font-weight:500; margin-left:2px; }
.seg button.on { background:${C.ink}; color:#fff; } .seg button.on span { color:#bbb; }

.ar-list { display:flex; flex-direction:column; gap:8px; }
.ar-empty { background:#fff; border-radius:16px; padding:28px 20px; text-align:center; color:${C.muted}; font-size:14px; line-height:1.6; box-shadow:0 2px 8px rgba(0,0,0,.05); }
.inv { background:#fff; border-radius:14px; box-shadow:0 2px 8px rgba(0,0,0,.05); border-left:4px solid ${C.border}; overflow:hidden; }
.inv.tone-green { border-left-color:${C.green}; } .inv.tone-amber { border-left-color:#E0A23A; } .inv.tone-red { border-left-color:${C.red}; }
.inv.open { box-shadow:0 4px 18px rgba(0,0,0,.08); }
.inv-row { width:100%; display:grid; grid-template-columns:minmax(150px,1.1fr) minmax(0,1.6fr) 110px minmax(120px,1fr) 150px; gap:14px; align-items:center; padding:14px 16px; background:none; border:none; text-align:left; font:inherit; color:inherit; cursor:pointer; }
.inv-row:hover { background:#FCFCFB; }
.inv-row > div { min-width:0; display:flex; flex-direction:column; gap:4px; }
.c-who strong { font-size:14px; color:${C.ink}; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.c-who span, .c-dates span { font-size:12.5px; color:${C.muted}; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.c-dates span:first-child { color:${C.text}; }
.c-amt { font-weight:700; font-size:15px; color:${C.ink}; font-variant-numeric:tabular-nums; }
.c-age { flex-direction:row !important; flex-wrap:wrap; justify-content:flex-end; }
.badge, .chip { display:inline-flex; align-items:center; width:fit-content; padding:3px 9px; border-radius:999px; font-size:11px; font-weight:700; white-space:nowrap; }
.chip-ready { background:${C.greenSoft}; color:${C.green}; } .chip-todo { background:${C.pinkSoft}; color:${C.pink}; }
@media (max-width:860px){
  .inv-row { grid-template-columns:1fr auto; grid-template-areas:"num amt" "who who" "dates age"; gap:8px 12px; }
  .c-num { grid-area:num; flex-direction:row !important; align-items:center; gap:8px !important; flex-wrap:wrap; }
  .c-who { grid-area:who; } .c-amt { grid-area:amt; text-align:right; } .c-dates { grid-area:dates; } .c-age { grid-area:age; align-self:end; }
}

.next { margin-bottom:10px; }
.next-row { margin-bottom:8px; }
.next-actions { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
.next p.next-row { margin:0; font-size:13px; }
.detail-toggles { margin-bottom:4px; font-size:13px; }
.detail-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:12px; margin-top:12px; }
@media (max-width:860px){ .detail-grid { grid-template-columns:1fr; } }
/* The drawer is a fixed ~460px panel, not the full page — always stack. */
.drawer-body .detail-grid, .drawer-body .two { grid-template-columns:1fr; }
.panel { background:#fff; border:1px solid ${C.border}; border-radius:16px; padding:16px; min-width:0; }
.panel h3 { font-size:11px; font-weight:700; letter-spacing:.06em; text-transform:uppercase; color:${C.faint}; margin:0 0 10px; display:flex; align-items:center; gap:8px; }
.facts { display:grid; grid-template-columns:110px 1fr; gap:6px 10px; margin:0 0 12px; font-size:13px; }
.facts dt { color:${C.muted}; } .facts dd { margin:0; color:${C.ink}; min-width:0; overflow-wrap:anywhere; }
.checks { list-style:none; margin:0 0 12px; padding:0; display:flex; flex-direction:column; gap:6px; font-size:13px; }
.checks li { display:flex; align-items:center; gap:8px; }
.checks .tick { width:18px; height:18px; border-radius:50%; display:inline-flex; align-items:center; justify-content:center; font-size:11px; font-weight:700; }
.checks li.ok .tick { background:${C.greenSoft}; color:${C.green}; } .checks li.bad .tick { background:${C.pinkSoft}; color:${C.pink}; }
.toggle { display:flex; align-items:flex-start; gap:8px; font-size:13px; color:${C.text}; margin:6px 0 10px; cursor:pointer; }
.toggle input { margin-top:2px; accent-color:${C.pink}; }
.uploads { display:flex; flex-direction:column; gap:8px; }
.file { display:flex; justify-content:space-between; gap:10px; font-size:13px; padding:8px 10px; background:${C.bg}; border-radius:8px; }
.hint { font-size:12px; color:${C.muted}; margin:0 0 8px; line-height:1.5; }
.form { display:flex; flex-direction:column; gap:10px; }
.form label { display:flex; flex-direction:column; gap:4px; font-size:12px; font-weight:600; color:${C.muted}; }
.form input, .form textarea { font:14px "Inter",sans-serif; color:${C.ink}; background:#fff; border:1px solid ${C.border}; border-radius:8px; padding:9px 10px; outline:none; width:100%; }
.form input:focus, .form textarea:focus { border-color:${C.pink}; }
.form .toggle { flex-direction:row; font-weight:500; color:${C.text}; }
.ar input[type="checkbox"] { width:16px; height:16px; flex:none; padding:0; }
.two { display:grid; grid-template-columns:1fr 1fr; gap:10px; }
@media (max-width:420px){ .two { grid-template-columns:1fr; } }
.log { list-style:none; padding:0; margin:0; display:flex; flex-direction:column; gap:6px; font-size:12.5px; }

.ar-strip { display:grid; grid-template-columns:repeat(3,1fr); gap:12px; margin-top:6px; }
@media (max-width:640px){ .ar-strip { grid-template-columns:1fr; } }

.modal-bg { position:fixed; inset:0; background:rgba(17,17,17,.35); display:flex; align-items:flex-end; justify-content:center; z-index:50; padding:16px; }
@media (min-width:640px){ .modal-bg { align-items:center; } }
.modal { background:#fff; border-radius:16px; width:100%; max-width:520px; max-height:80vh; overflow:auto; padding:18px; }
.modal-head { display:flex; justify-content:space-between; align-items:center; margin-bottom:6px; }
.modal-head h2 { font-family:"Archivo",sans-serif; font-size:18px; margin:0; color:${C.ink}; }
.x { background:none; border:none; font-size:24px; line-height:1; cursor:pointer; color:${C.muted}; }
.deal-list { display:flex; flex-direction:column; gap:8px; }
.deal { display:flex; justify-content:space-between; align-items:center; gap:12px; text-align:left; background:#fff; border:1px solid ${C.border}; border-radius:14px; padding:12px; cursor:pointer; font:inherit; color:inherit; }
.deal:hover:not(:disabled) { border-color:${C.pink}; }
.deal:disabled { opacity:.6; cursor:default; }
.deal div { display:flex; flex-direction:column; gap:2px; min-width:0; }
.deal strong { font-size:14px; color:${C.ink}; } .deal div span { font-size:12.5px; color:${C.muted}; }
.deal-amt { font-weight:700; font-size:13px; color:${C.ink}; white-space:nowrap; }

.toast { position:fixed; left:50%; transform:translateX(-50%); bottom:calc(20px + env(safe-area-inset-bottom,0px)); background:${C.ink}; color:#fff; padding:10px 16px; border-radius:10px; font-size:13px; z-index:60; max-width:calc(100% - 32px); }
.btn-send { background:${C.green}; }
.btn-send:hover { filter:brightness(1.08); }
.confirm-overlay { position:fixed; inset:0; background:rgba(0,0,0,.45); z-index:80; display:flex; align-items:center; justify-content:center; padding:24px; }
.confirm-modal { background:#fff; border-radius:14px; padding:24px 20px 20px; max-width:340px; width:100%; box-shadow:0 8px 32px rgba(0,0,0,.18); }
.confirm-modal p { font-size:15px; font-weight:600; color:${C.ink}; margin:0 0 18px; text-align:center; line-height:1.4; }
.confirm-actions { display:flex; flex-direction:column; gap:8px; }
@media (prefers-reduced-motion: no-preference){ .inv, .btn { transition: box-shadow .15s, filter .12s, background .12s; } }
`
