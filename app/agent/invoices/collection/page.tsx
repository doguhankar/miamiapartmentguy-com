'use client'

export const dynamic = 'force-dynamic'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import {
  AUTOMATION_ENABLED, CADENCE_DECIDED, CADENCE_DEFAULT, CADENCE_OPTIONS,
  ESCALATION_LADDER, followupState,
} from '@/lib/collections-followup'
import type { ThreadMessage } from '@/lib/gmail-read'
import {
  AGING_BUCKETS, AGING_LABEL, OUTSTANDING_STATUSES_LABEL,
  agingBucket, commitmentState, dueDateNote, daysPastDue, groupByAccount,
  isDueDateVerified, isOutstanding, isPastDue, outstandingBalance, summarize, todayEastern,
  type AccountGroup, type AgingBucket, type CollectionInvoice, type CollectionTask, type Commitment,
} from '@/lib/collections'

// ── /agent/invoices/collection — Collections workspace ───────────────────────
// Reads the same invoice records as /agent/invoices; adds commitments, tasks and aging.
//
// NOTHING ON THIS PAGE SENDS ANYTHING. Every outward-facing action is a preview that
// shows the recipients, amounts and message that WOULD be used. Sending and automated
// follow-up stay off until the integration and workflow are reviewed and approved.

const OWNER_EMAIL = 'doguhankar1@gmail.com'

const C = {
  bg: '#F7F7F5', surface: '#FFFFFF', border: '#EBEBEB',
  ink: '#111111', text: '#222222', muted: '#717171', faint: '#B0B0B0',
  pink: '#E0447B', pinkSoft: '#FDEEF3',
  green: '#0F6E56', greenSoft: '#E7F7F1',
  amber: '#B45309', amberSoft: '#FEF3E2',
  red: '#C0262D', redSoft: '#FDECEC',
  indigo: '#4F46E5', indigoSoft: '#EEF0FE',
}

const usd = (n: number) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' })
// Aging bucket ids contain characters CSS class names cannot carry ("90+", "1-30"),
// so colour classes go through a fixed map rather than being interpolated.
const BUCKET_CLASS: Record<string, string> = {
  current: 'b-current', '1-30': 'b-a', '31-60': 'b-b', '61-90': 'b-c', '90+': 'b-d', unverified: 'b-u',
}
const shortDate = (iso: string | null) => {
  if (!iso) return '—'
  const d = new Date(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)))
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
}
const stamp = (ts: string | null) =>
  ts ? new Date(ts).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' }) : '—'

type EmailLog = {
  id: number; invoice_id: number; step: number; subject: string
  to_emails: string[]; cc_emails: string[] | null; status: string
  sent_at: string | null; gmail_message_id: string | null; error_message: string | null
}
type ThreadState =
  | { status: 'loading' }
  | { status: 'ok'; messages: ThreadMessage[]; mailbox: string; replyCount: number }
  | { status: 'unavailable'; code: string; message: string }
  | { status: 'error'; message: string }

type AuthStatus = 'loading' | 'idle' | 'denied' | 'approved'
type View = 'invoices' | 'debtors' | 'commitments'
type LoadState = 'idle' | 'loading' | 'ready' | 'error'

export default function CollectionsPage() {
  const sbRef = useRef<ReturnType<typeof createClient> | null>(null)
  const today = todayEastern()

  const [authStatus, setAuthStatus] = useState<AuthStatus>('loading')
  const [user, setUser] = useState<{ email: string; name: string } | null>(null)
  const [loadState, setLoadState] = useState<LoadState>('idle')
  const [loadError, setLoadError] = useState<string | null>(null)
  const [migrationMissing, setMigrationMissing] = useState(false)

  const [invoices, setInvoices] = useState<CollectionInvoice[]>([])
  const [emails, setEmails] = useState<EmailLog[]>([])
  const [commitments, setCommitments] = useState<Commitment[]>([])
  const [tasks, setTasks] = useState<CollectionTask[]>([])

  const [view, setView] = useState<View>('invoices')
  const [query, setQuery] = useState('')
  const [aging, setAging] = useState<AgingBucket | 'all'>('all')
  const [owner, setOwner] = useState<'all' | 'mine'>('all')
  const [drawer, setDrawer] = useState<{ kind: 'invoice'; id: number } | { kind: 'account'; key: string } | null>(null)
  const [preview, setPreview] = useState<{ title: string; body: string; recipients: string[]; lines: string[] } | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  // Conversations are fetched per invoice when a drawer opens, and cached for the session.
  const [threads, setThreads] = useState<Record<number, ThreadState>>({})

  const showToast = (m: string) => { setToast(m); setTimeout(() => setToast(null), 3400) }

  const load = useCallback(async () => {
    const sb = sbRef.current
    if (!sb) return
    setLoadState('loading')
    setLoadError(null)

    const { data: inv, error } = await sb
      .from('invoices').select('*')
      .order('due_date', { ascending: true, nullsFirst: false })
    if (error) {
      setLoadError(error.message)
      setLoadState('error')
      return
    }

    const list = (inv ?? []).map(r => ({
      ...r,
      amount: Number(r.amount),
      paid_amount: r.paid_amount != null ? Number(r.paid_amount) : null,
    })) as CollectionInvoice[]
    setInvoices(list)

    const ids = list.map(i => i.id)
    const [em, com, tk] = await Promise.all([
      ids.length
        ? sb.from('invoice_emails').select('id,invoice_id,step,subject,to_emails,cc_emails,status,sent_at,gmail_message_id,error_message').in('invoice_id', ids).order('sent_at')
        : Promise.resolve({ data: [], error: null }),
      sb.from('payment_commitments').select('*'),
      sb.from('collection_tasks').select('*'),
    ])

    setEmails((em.data ?? []) as EmailLog[])
    // The commitments and tasks tables arrive with migration 20261216000000. Until it is
    // applied the page still works against live invoices and says plainly what is missing,
    // rather than showing empty panels that look like real "no work to do" answers.
    if (com.error || tk.error) {
      setMigrationMissing(true)
      setCommitments([]); setTasks([])
    } else {
      setMigrationMissing(false)
      setCommitments(((com.data ?? []) as Commitment[]).map(c => ({ ...c, amount: Number(c.amount) })))
      setTasks((tk.data ?? []) as CollectionTask[])
    }
    setLoadState('ready')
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
          if (!data) { setAuthStatus('denied'); return }
          setAuthStatus('approved')
          load()
        }, 0)
      } else if (event === 'INITIAL_SESSION' && !session?.user) {
        setAuthStatus('idle')
      } else if (event === 'SIGNED_OUT') {
        setUser(null); setAuthStatus('idle')
      }
    })
    return () => { subscription?.unsubscribe() }
  }, [load])

  const loadThread = useCallback(async (invoiceId: number) => {
    const sb = sbRef.current
    if (!sb) return
    setThreads(t => (t[invoiceId]?.status === 'ok' ? t : { ...t, [invoiceId]: { status: 'loading' } }))
    const { data: { session } } = await sb.auth.getSession()
    const token = session?.access_token
    if (!token) {
      setThreads(t => ({ ...t, [invoiceId]: { status: 'error', message: 'Session expired — reload the page.' } }))
      return
    }
    try {
      const res = await fetch(`/api/collections/thread?invoiceId=${invoiceId}`, {
        headers: { authorization: `Bearer ${token}` },
      })
      const json = await res.json()
      if (json.code === 'OK') {
        setThreads(t => ({ ...t, [invoiceId]: { status: 'ok', messages: json.messages ?? [], mailbox: json.mailbox, replyCount: json.replyCount ?? 0 } }))
      } else {
        setThreads(t => ({ ...t, [invoiceId]: { status: 'unavailable', code: json.code, message: json.message ?? 'Conversation unavailable' } }))
      }
    } catch (err) {
      setThreads(t => ({ ...t, [invoiceId]: { status: 'error', message: err instanceof Error ? err.message : 'Request failed' } }))
    }
  }, [])

  useEffect(() => {
    if (drawer?.kind === 'invoice' && !threads[drawer.id]) loadThread(drawer.id)
  }, [drawer, threads, loadThread])

  // ── derived ────────────────────────────────────────────────────────────────
  const scoped = useMemo(
    () => (owner === 'mine' && user ? invoices.filter(i => i.agent_id.toLowerCase() === user.email) : invoices),
    [invoices, owner, user],
  )
  const summary = useMemo(
    () => summarize(scoped, { today, commitments, tasks }),
    [scoped, today, commitments, tasks],
  )
  const accounts = useMemo(() => groupByAccount(scoped, { today }), [scoped, today])
  const outstanding = useMemo(() => scoped.filter(isOutstanding), [scoped])

  const filteredInvoices = useMemo(() => {
    const q = query.trim().toLowerCase()
    return outstanding.filter(i => {
      if (aging !== 'all' && agingBucket(i, today) !== aging) return false
      if (!q) return true
      return `${i.invoice_number} ${i.building_name} ${i.tenant_name} ${i.ap_email ?? ''}`.toLowerCase().includes(q)
    })
  }, [outstanding, aging, query, today])

  const filteredAccounts = useMemo(() => {
    const q = query.trim().toLowerCase()
    return accounts.filter(a => !q || `${a.label} ${a.apEmail ?? ''}`.toLowerCase().includes(q))
  }, [accounts, query])

  const openCommitments = useMemo(
    () => commitments.filter(c => commitmentState(c, today) !== 'cancelled'),
    [commitments, today],
  )
  const openTasks = useMemo(() => tasks.filter(t => t.status === 'open'), [tasks])
  const invoiceById = useMemo(() => new Map(invoices.map(i => [i.id, i])), [invoices])

  // ── preview builders (no sending, ever) ────────────────────────────────────
  function previewStatement(group: AccountGroup) {
    const rows = group.invoiceIds.map(id => invoiceById.get(id)).filter(Boolean) as CollectionInvoice[]
    setPreview({
      title: `Statement preview · ${group.label}`,
      recipients: group.apEmail ? [group.apEmail] : [],
      lines: rows.map(i => {
        const bal = outstandingBalance(i)
        const d = daysPastDue(i, today)
        const age = d != null ? `${d} days past due` : isDueDateVerified(i) ? 'not yet due' : 'due date unverified'
        return `${i.invoice_number} · ${i.building_name} · ${i.tenant_name} · ${usd(bal)} · ${age}`
      }),
      body:
        `Statement of outstanding commission invoices as of ${shortDate(today)}.\n\n` +
        `Total outstanding: ${usd(group.outstandingTotal)} across ${group.invoiceCount} invoice(s).\n` +
        (group.pastDueTotal > 0 ? `Past due (verified due dates only): ${usd(group.pastDueTotal)}.\n` : '') +
        (group.hasUnverifiedDueDate
          ? `\nSome due dates on this account are not yet confirmed against the building agreement and are excluded from the past-due figure.\n`
          : '') +
        `\nThis is a preview. No email has been composed, addressed or sent.`,
    })
  }

  function previewMessage(inv: CollectionInvoice) {
    const bal = outstandingBalance(inv)
    const d = daysPastDue(inv, today)
    setPreview({
      title: `Message preview · ${inv.invoice_number}`,
      recipients: inv.ap_email ? [inv.ap_email] : [],
      lines: [
        `Invoice ${inv.invoice_number} · ${usd(bal)} outstanding`,
        `Building: ${inv.building_name}${inv.unit_number ? ` · Unit ${inv.unit_number}` : ''}`,
        `Tenant: ${inv.tenant_name}`,
        isDueDateVerified(inv)
          ? `Due ${shortDate(inv.due_date)}${d != null ? ` · ${d} days past due` : ''}`
          : `Due date unverified — ${dueDateNote(inv)}`,
      ],
      body:
        (inv.ap_email
          ? ''
          : 'NO ACCOUNTS-PAYABLE ADDRESS ON FILE. There is no recipient for this invoice.\n\n') +
        (isDueDateVerified(inv)
          ? ''
          : 'The due date on this invoice is not confirmed against the building agreement, so no past-due claim should be made in a message until it is.\n\n') +
        'This is a preview of the information a follow-up would use. Sending is disabled in this release: nothing has been composed as an email, queued or sent.',
    })
  }

  // ── render ─────────────────────────────────────────────────────────────────
  if (authStatus === 'loading') return <Shell><div className="state">Checking your access…</div></Shell>
  if (authStatus === 'idle') return <Shell><div className="state">Sign in on <a href="/agent/invoices">the invoices page</a> to open collections.</div></Shell>
  if (authStatus === 'denied') return <Shell><div className="state">This workspace is limited to approved agents.{user ? ` Signed in as ${user.email}.` : ''}</div></Shell>

  const drawerInvoice = drawer?.kind === 'invoice' ? invoiceById.get(drawer.id) ?? null : null
  const drawerAccount = drawer?.kind === 'account' ? accounts.find(a => a.key === drawer.key) ?? null : null

  return (
    <Shell>
      <header className="head">
        <div>
          <div className="crumb">Finance / Invoices / Collections</div>
          <h1>Collections</h1>
          <p className="sub">Keep every outstanding invoice moving toward payment.</p>
        </div>
        <div className="headActions">
          <a className="btn" href="/agent/invoices">All invoices</a>
          <button className="btn" onClick={() => load()} disabled={loadState === 'loading'}>
            {loadState === 'loading' ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </header>

      <div className="notice" role="note">
        <b>Sending is off.</b> Every action here is a preview. No email is composed, addressed, queued or sent,
        and no automated follow-up runs.
      </div>

      {migrationMissing && (
        <div className="notice warn" role="alert">
          <b>Commitments and tasks are unavailable.</b> Migration <code>20261216000000_collections_workspace</code> has
          not been applied to this database, so those panels are empty for that reason — not because there is no work.
        </div>
      )}

      {loadState === 'error' && (
        <div className="notice bad" role="alert">
          <b>Could not load invoices.</b> {loadError} <button className="link" onClick={() => load()}>Try again</button>
        </div>
      )}

      <section className="metrics">
        <Metric label="Outstanding balance" value={usd(summary.outstandingTotal)}
          sub={`${summary.outstandingCount} invoice${summary.outstandingCount === 1 ? '' : 's'}`} hint={OUTSTANDING_STATUSES_LABEL} />
        <Metric label="Past due" value={usd(summary.pastDueTotal)} tone={summary.pastDueCount ? 'warn' : undefined}
          sub={`${summary.pastDueCount} invoice${summary.pastDueCount === 1 ? '' : 's'} · verified due dates only`}
          hint="An invoice counts as past due only when its due date has been confirmed against the building agreement." />
        <Metric label="Due date unverified" value={usd(summary.unverifiedTotal)} tone={summary.unverifiedCount ? 'warn' : undefined}
          sub={`${summary.unverifiedCount} invoice${summary.unverifiedCount === 1 ? '' : 's'} excluded from aging`}
          hint="These balances are outstanding but cannot be aged until the due date is confirmed." />
        <Metric label="Payment commitments" value={usd(summary.committedTotal)}
          sub={`${summary.committedCount} open · promises, not payments`}
          hint="A commitment never reduces an invoice balance." />
      </section>

      <div className="layout">
        <div className="col">
          <section className="panel">
            <div className="panelhead">
              <h2>Outstanding accounts</h2>
              <p>Review balances, next steps and recorded activity.</p>
            </div>

            <div className="tabs" role="tablist" aria-label="Collections view">
              {(['invoices', 'debtors', 'commitments'] as View[]).map(v => (
                <button key={v} role="tab" aria-selected={view === v} className={`tab ${view === v ? 'active' : ''}`}
                  onClick={() => setView(v)}>
                  {v === 'invoices' ? 'Invoices' : v === 'debtors' ? 'Accounts' : 'Commitments'}
                </button>
              ))}
            </div>

            <div className="filters">
              <input className="search" value={query} onChange={e => setQuery(e.target.value)}
                aria-label="Search invoices or accounts" placeholder="Search invoice, building, tenant or AP email" />
              {view === 'invoices' && (
                <select className="select" value={aging} aria-label="Filter by aging"
                  onChange={e => setAging(e.target.value as AgingBucket | 'all')}>
                  <option value="all">All aging</option>
                  {AGING_BUCKETS.map(b => <option key={b} value={b}>{AGING_LABEL[b]}</option>)}
                </select>
              )}
              <select className="select" value={owner} aria-label="Filter by owner"
                onChange={e => setOwner(e.target.value as 'all' | 'mine')}>
                <option value="all">All agents</option>
                <option value="mine">My invoices</option>
              </select>
              <span className="count">
                {view === 'invoices' ? `${filteredInvoices.length} invoices`
                  : view === 'debtors' ? `${filteredAccounts.length} accounts`
                  : `${openCommitments.length} commitments`}
              </span>
            </div>

            <div className="tablewrap">
              {loadState === 'loading' && <div className="state">Loading invoices…</div>}

              {loadState === 'ready' && view === 'invoices' && (
                filteredInvoices.length === 0
                  ? <div className="state">No invoices match. {outstanding.length === 0 ? 'Nothing is outstanding right now.' : 'Try another search or aging filter.'}</div>
                  : <table>
                      <thead><tr>
                        <th>Invoice / account</th><th>Balance</th><th>Due date</th><th>Aging</th><th>Delivery</th><th>Stage</th>
                      </tr></thead>
                      <tbody>
                        {filteredInvoices.map(i => {
                          const sent = emails.filter(e => e.invoice_id === i.id && e.status === 'sent')
                          const d = daysPastDue(i, today)
                          const verified = isDueDateVerified(i)
                          return (
                            <tr key={i.id} tabIndex={0} onClick={() => setDrawer({ kind: 'invoice', id: i.id })}
                              onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setDrawer({ kind: 'invoice', id: i.id }) } }}>
                              <td>
                                <div className="entity">{i.building_name}</div>
                                <div className="muted">{i.invoice_number} · {i.tenant_name}</div>
                              </td>
                              <td className="amount">{usd(outstandingBalance(i))}</td>
                              <td>
                                {shortDate(i.due_date)}
                                {!verified && <div className="muted flag">Unverified</div>}
                              </td>
                              <td>{verified ? (d != null ? `${d} days` : 'Current') : <span className="muted">—</span>}</td>
                              <td>
                                {sent.length === 0
                                  ? <span className="badge red">No send recorded</span>
                                  : <><span className="badge green">Sent</span><div className="muted">{stamp(sent[sent.length - 1].sent_at)}</div></>}
                              </td>
                              <td><span className="badge">{(i.collection_stage ?? 'monitoring').replace(/_/g, ' ')}</span></td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
              )}

              {loadState === 'ready' && view === 'debtors' && (
                filteredAccounts.length === 0
                  ? <div className="state">No accounts match your search.</div>
                  : <table>
                      <thead><tr>
                        <th>Account</th><th>Outstanding</th><th>Past due</th><th>Invoices</th><th>Oldest</th><th>Relationship</th>
                      </tr></thead>
                      <tbody>
                        {filteredAccounts.map(a => (
                          <tr key={a.key} tabIndex={0} onClick={() => setDrawer({ kind: 'account', key: a.key })}
                            onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setDrawer({ kind: 'account', key: a.key }) } }}>
                            <td>
                              <div className="entity">{a.label}</div>
                              <div className="muted">{a.apEmail ?? 'No AP contact on file'}</div>
                            </td>
                            <td className="amount">{usd(a.outstandingTotal)}</td>
                            <td>{a.pastDueTotal > 0 ? usd(a.pastDueTotal) : <span className="muted">—</span>}</td>
                            <td>{a.invoiceCount}</td>
                            <td>{a.oldestDaysPastDue != null ? `${a.oldestDaysPastDue} days` : <span className="muted">—</span>}</td>
                            <td>
                              {a.relationship === 'shared_ap_contact'
                                ? <span className="badge amber">Shared AP · debtor unconfirmed</span>
                                : a.relationship === 'no_ap_contact'
                                  ? <span className="badge red">No AP contact</span>
                                  : <span className="badge">Single building</span>}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
              )}

              {loadState === 'ready' && view === 'commitments' && (
                openCommitments.length === 0
                  ? <div className="state">{migrationMissing ? 'Commitments are unavailable until the migration is applied.' : 'No payment commitments recorded.'}</div>
                  : <table>
                      <thead><tr><th>Account / invoice</th><th>Committed</th><th>Expected</th><th>State</th><th>Promised by</th></tr></thead>
                      <tbody>
                        {openCommitments.map(c => {
                          const inv = c.invoice_id != null ? invoiceById.get(c.invoice_id) : null
                          const st = commitmentState(c, today)
                          return (
                            <tr key={c.id} tabIndex={0}
                              onClick={() => inv && setDrawer({ kind: 'invoice', id: inv.id })}
                              onKeyDown={e => { if ((e.key === 'Enter' || e.key === ' ') && inv) { e.preventDefault(); setDrawer({ kind: 'invoice', id: inv.id }) } }}>
                              <td>
                                <div className="entity">{inv?.building_name ?? c.ap_email ?? 'Account'}</div>
                                <div className="muted">{inv?.invoice_number ?? 'Account-level commitment'}</div>
                              </td>
                              <td className="amount">{usd(c.amount)}</td>
                              <td>{shortDate(c.expected_date)}</td>
                              <td>
                                <span className={`badge ${st === 'missed' ? 'red' : st === 'fulfilled' ? 'green' : st === 'due_today' ? 'amber' : ''}`}>
                                  {st.replace(/_/g, ' ')}
                                </span>
                              </td>
                              <td className="muted">Promise only — balance unchanged</td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
              )}
            </div>
            <div className="foot">Select a row to open details and recorded communication history.</div>
          </section>

          <section className="panel pad">
            <h2>Aging</h2>
            <p className="sub">Outstanding balance by days past due. Invoices whose due date is not confirmed are held separately and never aged.</p>
            <div className="bars" role="img" aria-label="Aging breakdown">
              {AGING_BUCKETS.map(b => {
                const pct = summary.outstandingTotal > 0 ? (summary.aging[b].total / summary.outstandingTotal) * 100 : 0
                return pct > 0 ? <span key={b} className={`bar ${BUCKET_CLASS[b]}`} style={{ width: `${pct}%` }} /> : null
              })}
            </div>
            <div className="legend">
              {AGING_BUCKETS.map(b => (
                <div key={b}>
                  <span className={`dot ${BUCKET_CLASS[b]}`} /> {AGING_LABEL[b]}
                  <strong>{usd(summary.aging[b].total)}</strong>
                  <span className="muted">{summary.aging[b].count} invoice{summary.aging[b].count === 1 ? '' : 's'}</span>
                </div>
              ))}
            </div>
          </section>
          <section className="panel pad">
            <h2>Follow-up rules</h2>
            <p className="sub">
              What drives a chase email on an overdue invoice. {AUTOMATION_ENABLED
                ? 'Automation is ON.'
                : 'Automation is OFF — nothing here runs on its own, and no cron job exists. This is the rule, written down, so it can be reviewed before it is switched on.'}
            </p>

            <h3 className="rulehead">Who gets added as an invoice ages</h3>
            <p className="muted">Taken from the sequence actually run by hand on Flow Wynwood between 10 and 15 December, not invented.</p>
            <div className="tablewrap">
              <table>
                <thead><tr><th>When</th><th>Stage</th><th>Who joins the thread</th><th>What it says</th></tr></thead>
                <tbody>
                  {ESCALATION_LADDER.map(r => (
                    <tr key={r.stage} style={{ cursor: 'default' }}>
                      <td>{r.dayOffset === 0 ? 'Due date' : `+${r.dayOffset} days`}</td>
                      <td><span className="badge">{r.label}</span></td>
                      <td>{r.addsRecipients}</td>
                      <td>{r.intent}{r.requiresApproval && <div className="muted flag">Needs broker approval</div>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <h3 className="rulehead">How often messages go out</h3>
            {!CADENCE_DECIDED && (
              <div className="notice warn">
                <b>Not decided yet.</b> Two options are written down; neither is running. The current placeholder
                is &quot;{CADENCE_OPTIONS[CADENCE_DEFAULT].label}&quot;.
              </div>
            )}
            <ul className="plain">
              {(Object.keys(CADENCE_OPTIONS) as (keyof typeof CADENCE_OPTIONS)[]).map(k => (
                <li key={k}>
                  <b>{CADENCE_OPTIONS[k].label}</b>{k === CADENCE_DEFAULT && <span className="badge tiny">current placeholder</span>}
                  <div className="muted">{CADENCE_OPTIONS[k].description}</div>
                </li>
              ))}
            </ul>

            <h3 className="rulehead">What stops a chase</h3>
            <ul className="plain">
              <li>Payment recorded.<div className="muted">Follow-up ends.</div></li>
              <li>Due date not confirmed against the building agreement.<div className="muted">No clock starts, so no chase — which is why every invoice sits here today.</div></li>
              <li>Status is not sent, acknowledged or in collections.<div className="muted">Drafts and invoices with the broker are never chased.</div></li>
            </ul>
          </section>
        </div>

        <aside className="panel pad">
          <h2>Task queue</h2>
          <p className="sub">Manual follow-up work. Nothing is created automatically.</p>
          {migrationMissing
            ? <div className="state small">Unavailable until the migration is applied.</div>
            : openTasks.length === 0
              ? <div className="state small">No open tasks.</div>
              : openTasks.map(t => {
                  const inv = t.invoice_id != null ? invoiceById.get(t.invoice_id) : null
                  const overdueTask = t.due_date != null && t.due_date < today
                  return (
                    <div className="task" key={t.id}>
                      <div>
                        <strong>{t.action}</strong>
                        <div className="muted">
                          {inv?.building_name ?? t.ap_email ?? 'Account'} · {t.due_date ? `due ${shortDate(t.due_date)}` : 'no due date'}
                          {overdueTask && <span className="badge red tiny">Overdue</span>}
                        </div>
                        {inv && <button className="link" onClick={() => setDrawer({ kind: 'invoice', id: inv.id })}>Open invoice</button>}
                      </div>
                    </div>
                  )
                })}
        </aside>
      </div>

      {drawer && (
        <div className="overlay" onClick={e => { if ((e.target as HTMLElement).classList.contains('overlay')) setDrawer(null) }}>
          <section className="drawer" role="dialog" aria-modal="true" aria-label="Details">
            <div className="drawerhead">
              <div>
                <div className="crumb">{drawerInvoice ? 'Invoice' : 'Account'}</div>
                <h2>{drawerInvoice?.building_name ?? drawerAccount?.label ?? ''}</h2>
                <div className="muted">{drawerInvoice?.invoice_number ?? drawerAccount?.apEmail ?? ''}</div>
              </div>
              <button className="close" aria-label="Close details" onClick={() => setDrawer(null)}>×</button>
            </div>

            {drawerInvoice && <InvoiceDrawer inv={drawerInvoice} emails={emails.filter(e => e.invoice_id === drawerInvoice.id)}
              commitments={commitments.filter(c => c.invoice_id === drawerInvoice.id)} today={today}
              thread={threads[drawerInvoice.id]} onRetryThread={() => loadThread(drawerInvoice.id)}
              onPreview={() => previewMessage(drawerInvoice)} />}

            {drawerAccount && <AccountDrawer group={drawerAccount} invoices={drawerAccount.invoiceIds.map(id => invoiceById.get(id)!).filter(Boolean)}
              today={today} onPreview={() => previewStatement(drawerAccount)} />}
          </section>
        </div>
      )}

      {preview && (
        <div className="overlay" onClick={e => { if ((e.target as HTMLElement).classList.contains('overlay')) setPreview(null) }}>
          <section className="drawer" role="dialog" aria-modal="true" aria-label="Preview">
            <div className="drawerhead">
              <div><div className="crumb">Preview only</div><h2>{preview.title}</h2></div>
              <button className="close" aria-label="Close preview" onClick={() => setPreview(null)}>×</button>
            </div>
            <div className="notice"><b>Nothing is sent.</b> This shows the records and recipients a message would use.</div>
            <h3>Recipients</h3>
            {preview.recipients.length
              ? <ul className="plain">{preview.recipients.map(r => <li key={r}><code>{r}</code></li>)}</ul>
              : <div className="state small">No accounts-payable address on file — there is no recipient.</div>}
            <h3>Invoices included</h3>
            <ul className="plain">{preview.lines.map((l, idx) => <li key={idx}>{l}</li>)}</ul>
            <h3>Message</h3>
            <pre className="pre">{preview.body}</pre>
          </section>
        </div>
      )}

      {toast && <div className="toast" role="status">{toast}</div>}
    </Shell>
  )
}

// ── drawers ──────────────────────────────────────────────────────────────────
function InvoiceDrawer({ inv, emails, commitments, today, thread, onRetryThread, onPreview }: {
  inv: CollectionInvoice; emails: EmailLog[]; commitments: Commitment[]; today: string
  thread: ThreadState | undefined; onRetryThread: () => void; onPreview: () => void
}) {
  const verified = isDueDateVerified(inv)
  const d = daysPastDue(inv, today)
  const follow = followupState(inv, today)
  return (
    <>
      <div className="grid">
        <div><small>Outstanding</small><strong>{usd(outstandingBalance(inv))}</strong></div>
        <div><small>Invoice total</small><strong>{usd(inv.amount)}</strong></div>
        <div><small>Due date</small><strong>{shortDate(inv.due_date)}</strong>{!verified && <span className="badge amber tiny">Unverified</span>}</div>
        <div><small>Aging</small><strong>{verified ? (d != null ? `${d} days past due` : 'Not yet due') : 'Not aged'}</strong></div>
        <div><small>Tenant / unit</small><strong>{inv.tenant_name} · {inv.unit_number}</strong></div>
        <div><small>AP contact</small><strong>{inv.ap_email ?? '—'}</strong></div>
      </div>

      {!verified && (
        <div className="notice warn">
          <b>Due date not confirmed.</b> {dueDateNote(inv)}. This invoice is excluded from past-due aging
          until someone confirms the date against the building agreement.
        </div>
      )}

      {inv.ap_email && /@(miamiapartmentguy\.com|gmail\.com)$/i.test(inv.ap_email) && (
        <div className="notice bad">
          <b>Check this recipient.</b> The accounts-payable address on this invoice is an internal address,
          so the building may never have received it.
        </div>
      )}

      <h3>Follow-up logic</h3>
      <div className={`notice ${follow.applicable ? '' : 'warn'}`}>
        <b>{follow.applicable ? 'Would apply:' : 'Not chased:'}</b> {follow.reason}
        {follow.nextStage && follow.nextDate && (
          <div className="muted" style={{ marginTop: 6 }}>
            Next rung: <b>{follow.nextStage.label}</b> on {shortDate(follow.nextDate)} — adds {follow.nextStage.addsRecipients.toLowerCase()}.
          </div>
        )}
        <div className="muted" style={{ marginTop: 6 }}>
          {AUTOMATION_ENABLED ? 'Automation is on.' : 'Automation is off, so nothing sends on its own. This describes what the rule would do.'}
        </div>
      </div>

      <h3>Actions</h3>
      <div className="row">
        <button className="btn primary" onClick={onPreview}>Preview message</button>
        <a className="btn" href="/agent/invoices">Edit on invoices page</a>
      </div>
      <p className="muted small">Recording commitments and tasks is enabled once the collections migration is applied. Sending stays disabled.</p>

      {commitments.length > 0 && (
        <>
          <h3>Payment commitments</h3>
          <ul className="plain">
            {commitments.map(c => (
              <li key={c.id}>
                {usd(c.amount)} expected {shortDate(c.expected_date)} · <b>{commitmentState(c, today).replace(/_/g, ' ')}</b>
                <div className="muted">A promise. The {usd(outstandingBalance(inv))} balance above is unchanged by it.</div>
              </li>
            ))}
          </ul>
        </>
      )}

      <h3>Conversation</h3>
      {!thread && <div className="state small">Opening conversation…</div>}
      {thread?.status === 'loading' && <div className="state small">Loading the full thread from Gmail…</div>}

      {thread?.status === 'unavailable' && (
        <>
          <div className={`notice ${thread.code === 'GMAIL_SCOPE_MISSING' ? 'warn' : 'bad'}`}>
            <b>{thread.code === 'GMAIL_SCOPE_MISSING' ? 'Gmail read access not granted.' : 'Conversation unavailable.'}</b> {thread.message}
          </div>
          <p className="muted small">Showing what CasaOS recorded sending instead. Replies from the building are not in this list.</p>
          <SentLog emails={emails} inv={inv} />
        </>
      )}

      {thread?.status === 'error' && (
        <>
          <div className="notice bad"><b>Could not load the conversation.</b> {thread.message} <button className="link" onClick={onRetryThread}>Retry</button></div>
          <SentLog emails={emails} inv={inv} />
        </>
      )}

      {thread?.status === 'ok' && (
        thread.messages.length === 0
          ? <div className="state small">The thread exists but has no readable messages.</div>
          : <>
              <p className="muted small">
                {thread.messages.length} message{thread.messages.length === 1 ? '' : 's'} · {thread.replyCount} from the building · mailbox {thread.mailbox}
              </p>
              {thread.replyCount === 0 && (
                <div className="notice warn"><b>No reply yet.</b> Every message in this thread is ours.</div>
              )}
              <div className="thread">
                {thread.messages.map(m => (
                  <article key={m.id} className={`msg ${m.direction}`}>
                    <header>
                      <span className={`badge ${m.direction === 'inbound' ? 'green' : ''}`}>
                        {m.direction === 'inbound' ? 'From building' : 'From us'}
                      </span>
                      <strong>{m.fromName ?? m.from}</strong>
                      <span className="muted">{stamp(m.date)}</span>
                    </header>
                    <div className="muted recips">
                      To {m.to.join(', ') || '—'}{m.cc.length ? ` · Cc ${m.cc.join(', ')}` : ''}
                    </div>
                    <p className="msgbody">{m.body || <span className="muted">(no text body)</span>}</p>
                    {m.attachments.length > 0 && (
                      <div className="muted">Attached: {m.attachments.map(a => a.filename).join(', ')}</div>
                    )}
                    {m.quoted && (
                      <details className="quoted"><summary>Earlier messages quoted below</summary><pre className="pre">{m.quoted}</pre></details>
                    )}
                  </article>
                ))}
              </div>
            </>
      )}
    </>
  )
}

// What CasaOS recorded sending. Used as the fallback when the live thread cannot be read,
// so the drawer never silently shows nothing.
function SentLog({ emails, inv }: { emails: EmailLog[]; inv: CollectionInvoice }) {
  if (emails.length === 0) {
    return (
      <div className="state small">
        No email is recorded against this invoice.
        {inv.status === 'sent' && ' The invoice is marked sent, so it was either sent outside CasaOS and not logged, or never sent at all. Worth confirming before chasing payment.'}
      </div>
    )
  }
  return (
    <div className="timeline">
      {emails.map(e => (
        <div className="event" key={e.id}>
          <strong>{e.status === 'sent' ? `Email sent · step ${e.step}` : `Email ${e.status} · step ${e.step}`}</strong>
          <p>
            {stamp(e.sent_at)}<br />
            To: {e.to_emails.join(', ')}
            {e.cc_emails?.length ? <><br />Cc: {e.cc_emails.join(', ')}</> : null}
            <br />{e.subject}
            {e.error_message && <><br /><span className="err">{e.error_message}</span></>}
          </p>
        </div>
      ))}
    </div>
  )
}

function AccountDrawer({ group, invoices, today, onPreview }: {
  group: AccountGroup; invoices: CollectionInvoice[]; today: string; onPreview: () => void
}) {
  return (
    <>
      <div className="grid">
        <div><small>Outstanding</small><strong>{usd(group.outstandingTotal)}</strong></div>
        <div><small>Past due</small><strong>{group.pastDueTotal > 0 ? usd(group.pastDueTotal) : '—'}</strong></div>
        <div><small>Invoices</small><strong>{group.invoiceCount}</strong></div>
        <div><small>Oldest</small><strong>{group.oldestDaysPastDue != null ? `${group.oldestDaysPastDue} days` : '—'}</strong></div>
      </div>

      <div className={`notice ${group.relationship === 'shared_ap_contact' ? 'warn' : ''}`}>
        <b>Relationship:</b> {group.relationshipNote}
      </div>

      <h3>Invoices</h3>
      <ul className="plain">
        {invoices.map(i => (
          <li key={i.id}>
            {i.invoice_number} · {i.building_name} · {usd(outstandingBalance(i))}
            <div className="muted">
              {isDueDateVerified(i)
                ? (daysPastDue(i, today) != null ? `${daysPastDue(i, today)} days past due` : 'Not yet due')
                : 'Due date unverified — excluded from aging'}
            </div>
          </li>
        ))}
      </ul>

      <h3>Actions</h3>
      <div className="row"><button className="btn primary" onClick={onPreview}>Preview statement</button></div>
    </>
  )
}

function Metric({ label, value, sub, tone, hint }: { label: string; value: string; sub: string; tone?: 'warn'; hint?: string }) {
  return (
    <div className="metric">
      <div className="label" title={hint}>{label}</div>
      <div className="value">{value}</div>
      <div className={`sub ${tone ?? ''}`}>{sub}</div>
    </div>
  )
}

function Shell({ children }: { children: React.ReactNode }) {
  return <main className="wrap"><style>{css}</style>{children}</main>
}

const css = `
.wrap { background:${C.bg}; min-height:100vh; padding:28px 24px 60px; font:14px/1.5 "Inter",system-ui,sans-serif; color:${C.text}; }
.head { display:flex; justify-content:space-between; align-items:flex-start; gap:16px; max-width:1400px; margin:0 auto 18px; flex-wrap:wrap; }
.head h1 { font-size:26px; letter-spacing:-.6px; margin:4px 0; color:${C.ink}; }
.crumb { font-size:12px; color:${C.faint}; }
.sub { color:${C.muted}; margin:0; }
.headActions { display:flex; gap:8px; }
.notice, .metrics, .layout, .panel { max-width:1400px; margin-left:auto; margin-right:auto; }
.notice { background:${C.indigoSoft}; border:1px solid #DDE1FB; color:#3C3F8F; padding:11px 14px; border-radius:9px; font-size:13px; margin-bottom:14px; }
.notice.warn { background:${C.amberSoft}; border-color:#F3DFBD; color:${C.amber}; }
.notice.bad { background:${C.redSoft}; border-color:#F3D3D3; color:${C.red}; }
.metrics { display:grid; grid-template-columns:repeat(4,1fr); gap:12px; margin-bottom:16px; }
.metric { background:${C.surface}; border:1px solid ${C.border}; border-radius:11px; padding:16px 18px; }
.metric .label { font-size:12px; font-weight:600; color:${C.muted}; }
.metric .value { font-size:24px; font-weight:700; letter-spacing:-.5px; margin:9px 0 4px; color:${C.ink}; }
.metric .sub { font-size:12px; color:${C.faint}; }
.metric .sub.warn { color:${C.amber}; }
.layout { display:grid; grid-template-columns:minmax(0,1fr) 300px; gap:14px; }
.col { min-width:0; display:flex; flex-direction:column; gap:14px; }
.panel { background:${C.surface}; border:1px solid ${C.border}; border-radius:11px; min-width:0; }
.panel.pad { padding:18px; }
.panel h2 { font-size:16px; margin:0 0 4px; color:${C.ink}; }
.panelhead { padding:18px 18px 0; }
.panelhead p { margin:4px 0 0; color:${C.faint}; font-size:12px; }
.tabs { display:flex; gap:20px; padding:0 18px; border-bottom:1px solid ${C.border}; margin-top:14px; }
.tab { background:none; border:0; border-bottom:2px solid transparent; padding:0 0 11px; color:${C.muted}; font:600 13px inherit; cursor:pointer; }
.tab.active { color:${C.pink}; border-color:${C.pink}; }
.filters { display:flex; gap:8px; padding:14px 18px; align-items:center; flex-wrap:wrap; }
.search { border:1px solid ${C.border}; border-radius:8px; padding:9px 11px; min-width:240px; flex:1; font:inherit; }
.select { border:1px solid ${C.border}; border-radius:8px; background:#fff; padding:9px; color:${C.text}; font:inherit; }
.count { margin-left:auto; color:${C.faint}; font-size:12px; white-space:nowrap; }
.tablewrap { overflow-x:auto; }
table { border-collapse:collapse; width:100%; text-align:left; }
th { background:#FAFAF9; color:${C.faint}; font-size:10px; text-transform:uppercase; letter-spacing:.05em; font-weight:700; padding:10px 18px; white-space:nowrap; }
td { border-top:1px solid ${C.border}; padding:13px 18px; font-size:13px; vertical-align:top; }
tbody tr { cursor:pointer; }
tbody tr:hover, tbody tr:focus-visible { background:#FBFAFF; outline:none; }
tbody tr:focus-visible { box-shadow:inset 3px 0 0 ${C.pink}; }
.entity { font-weight:650; color:${C.ink}; }
.muted { color:${C.muted}; font-size:12px; margin-top:3px; }
.muted.small, .small { font-size:12px; }
.flag { color:${C.amber}; }
.amount { font-weight:700; white-space:nowrap; }
.badge { display:inline-block; padding:4px 8px; border-radius:6px; font-size:10px; font-weight:700; background:#F2F2F1; color:${C.muted}; text-transform:capitalize; }
.badge.green { background:${C.greenSoft}; color:${C.green}; }
.badge.amber { background:${C.amberSoft}; color:${C.amber}; }
.badge.red { background:${C.redSoft}; color:${C.red}; }
.badge.tiny { margin-left:6px; font-size:9px; padding:2px 6px; }
.foot { color:${C.faint}; font-size:11px; padding:12px 18px; border-top:1px solid ${C.border}; }
.bars { display:flex; height:10px; overflow:hidden; border-radius:10px; background:#EFEFEE; margin-top:12px; }
.bar { background:#E6B678; }
.bar.b-current { background:#9DBBF0; }
.bar.b-a { background:#E6B678; }
.bar.b-b { background:#DC9A72; }
.bar.b-c { background:#CE7A68; }
.bar.b-d { background:#C0262D; }
.bar.b-u { background:#C9C9C7; }
.legend { display:flex; flex-wrap:wrap; gap:14px; margin-top:14px; }
.legend div { font-size:11px; color:${C.muted}; min-width:120px; }
.legend strong { display:block; color:${C.ink}; font-size:14px; margin-top:3px; }
.dot { display:inline-block; width:8px; height:8px; border-radius:50%; background:#C9C9C7; margin-right:5px; }
.dot.b-current { background:#9DBBF0; }
.dot.b-a { background:#E6B678; }
.dot.b-b { background:#DC9A72; }
.dot.b-c { background:#CE7A68; }
.dot.b-d { background:#C0262D; }
.dot.b-u { background:#C9C9C7; }
.task { border-top:1px solid ${C.border}; padding:13px 0; }
.task strong { font-size:13px; }
.btn { border:1px solid ${C.border}; background:#fff; color:${C.text}; border-radius:8px; padding:9px 13px; font:600 13px inherit; cursor:pointer; text-decoration:none; display:inline-block; }
.btn.primary { background:${C.pink}; color:#fff; border-color:${C.pink}; }
.btn:disabled { opacity:.55; cursor:default; }
.link { border:0; background:none; padding:0; color:${C.pink}; font:600 12px inherit; cursor:pointer; margin-top:6px; }
.state { padding:26px 18px; color:${C.muted}; text-align:center; }
.state.small { padding:14px 0; text-align:left; font-size:12px; }
.overlay { position:fixed; inset:0; background:#1118270F; backdrop-filter:blur(2px); z-index:40; }
.drawer { position:absolute; right:0; top:0; height:100%; width:min(560px,100%); background:#fff; box-shadow:-8px 0 30px #11182722; overflow:auto; padding:22px; }
.drawerhead { display:flex; justify-content:space-between; align-items:flex-start; gap:12px; }
.drawer h2 { font-size:20px; margin:5px 0; }
.drawer h3 { font-size:13px; margin:20px 0 10px; text-transform:uppercase; letter-spacing:.05em; color:${C.muted}; }
.close { border:0; background:#F2F2F1; border-radius:8px; font-size:20px; width:32px; height:32px; cursor:pointer; }
.grid { display:grid; grid-template-columns:1fr 1fr; gap:14px; background:#FAFAF9; padding:15px; border-radius:9px; margin-top:16px; }
.grid small { color:${C.faint}; display:block; margin-bottom:4px; font-size:11px; }
.grid strong { font-size:13px; }
.row { display:flex; gap:8px; flex-wrap:wrap; }
.plain { list-style:none; padding:0; margin:0; }
.plain li { border-top:1px solid ${C.border}; padding:10px 0; font-size:13px; }
.plain li:first-child { border-top:0; }
.pre { background:#FAFAF9; border:1px solid ${C.border}; border-radius:8px; padding:12px; font:12px/1.6 ui-monospace,monospace; white-space:pre-wrap; }
.timeline { border-left:2px solid ${C.border}; margin-left:5px; padding-left:16px; }
.event { position:relative; padding-bottom:16px; }
.event:before { content:''; position:absolute; left:-23px; top:4px; background:${C.pink}; border:2px solid #fff; width:10px; height:10px; border-radius:50%; }
.event strong { font-size:12px; }
.event p { font-size:12px; color:${C.muted}; line-height:1.55; margin:4px 0; }
.err { color:${C.red}; }
code { background:#F2F2F1; padding:2px 5px; border-radius:4px; font-size:12px; }
.rulehead { font-size:12px; text-transform:uppercase; letter-spacing:.05em; color:#717171; margin:18px 0 8px; }
.thread { display:flex; flex-direction:column; gap:12px; }
.msg { border:1px solid #EBEBEB; border-radius:9px; padding:12px 14px; background:#fff; }
.msg.inbound { border-color:#CBE7DB; background:#FAFFFD; }
.msg.outbound { background:#FAFAF9; }
.msg header { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.msg header strong { font-size:13px; }
.msg header .muted { margin-top:0; }
.recips { word-break:break-word; }
.msgbody { font-size:13px; line-height:1.6; white-space:pre-wrap; margin:9px 0 0; }
.quoted { margin-top:9px; }
.quoted summary { font-size:11px; color:#717171; cursor:pointer; }
.quoted .pre { margin-top:7px; max-height:260px; overflow:auto; }
.toast { position:fixed; bottom:22px; left:50%; transform:translateX(-50%); background:${C.ink}; color:#fff; padding:11px 17px; border-radius:9px; z-index:60; font-size:12px; }
button:focus-visible, a:focus-visible, input:focus-visible, select:focus-visible { outline:3px solid ${C.pink}55; outline-offset:2px; }
@media (max-width:1040px) { .layout { grid-template-columns:1fr; } .metrics { grid-template-columns:repeat(2,1fr); } }
@media (max-width:620px) {
  .wrap { padding:18px 13px 50px; }
  .metrics { grid-template-columns:1fr; gap:9px; }
  .metric .value { font-size:21px; }
  .search { min-width:100%; }
  .count { margin-left:0; }
  .grid { grid-template-columns:1fr; }
  .drawer { width:100%; padding:16px; }
  th, td { padding-left:13px; padding-right:13px; }
}
`
