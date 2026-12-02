'use client'

import Image from 'next/image'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { sendGAEvent } from '@next/third-parties/google'
import { track } from '@vercel/analytics'
import {
  DON_SMS_HREF,
  START_BEDS,
  START_NEIGHBORHOODS,
  START_NOT_SURE,
  oneYearOutIso,
  smsPrefillHref,
  startLeadSchema,
  todayIso,
  type StartSource,
} from '@/lib/start-lead'

type FieldErrors = Partial<Record<string, string[]>>

interface FormState {
  name: string
  phone: string
  moveDate: string
  beds: string
  budget: string
  neighborhood: string
  notes: string
  website: string
}

const INITIAL_STATE: FormState = {
  name: '',
  phone: '',
  moveDate: '',
  beds: '',
  budget: '',
  neighborhood: START_NOT_SURE,
  notes: '',
  website: '',
}

const FIELD_ORDER = ['name', 'phone', 'beds', 'budget', 'moveDate', 'neighborhood', 'notes']
const MORE_FIELDS = ['moveDate', 'neighborhood', 'notes']

const REQUIRED_MARK = (
  <span className="st-req" aria-hidden="true">
    *
  </span>
)

function sessionId() {
  try {
    let id = sessionStorage.getItem('st_sid')
    if (!id) { id = Math.random().toString(36).slice(2) + Date.now().toString(36); sessionStorage.setItem('st_sid', id) }
    return id
  } catch { return 'anon-' + Date.now().toString(36) }
}

function logEvent(event: string, props: Record<string, string | number | boolean> = {}) {
  track(event, props)
  try {
    fetch('/api/start-event', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event, props, sessionId: sessionId(), referrer: document.referrer }),
      keepalive: true,
    }).catch(() => {})
  } catch {}
}

export type StartPrefill = Partial<Pick<FormState, 'beds' | 'budget' | 'neighborhood' | 'notes'>>

export function StartForm({
  source,
  agent,
  prefill,
}: {
  source: StartSource
  agent?: { slug: string; displayName: string; phone: string | null }
  prefill?: StartPrefill
}) {
  const [state, setState] = useState<FormState>(() => ({ ...INITIAL_STATE, ...prefill }))
  const [errors, setErrors] = useState<FieldErrors>({})
  const [formError, setFormError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [firstName, setFirstName] = useState<string | null>(null)
  const [moreOpen, setMoreOpen] = useState(Boolean(prefill?.neighborhood && prefill.neighborhood !== START_NOT_SURE) || Boolean(prefill?.notes))
  const [toast, setToast] = useState(false)
  const thanksRef = useRef<HTMLHeadingElement>(null)
  const startedRef = useRef(false)
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const agentFirst = agent ? agent.displayName.split(/\s+/)[0] : 'Don'
  const smsNumber = agent?.phone ?? '+14077657306'
  const textHref = smsPrefillHref(smsNumber, agentFirst)

  useEffect(() => {
    if (firstName) thanksRef.current?.focus()
  }, [firstName])

  useEffect(() => { logEvent('start_viewed', { source }) }, []) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => () => {
    if (toastTimer.current) clearTimeout(toastTimer.current)
  }, [])

  const markStarted = (field: string) => {
    if (startedRef.current) return
    startedRef.current = true
    logEvent('start_form_started', { source, field })
  }

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    markStarted(key)
    setState(current => ({ ...current, [key]: value }))
    if (errors[key]) setErrors(current => ({ ...current, [key]: undefined }))
  }

  const onTextClick = (location: 'form_alt' | 'post_submit' | 'error_banner') => {
    logEvent('start_text_clicked', { source, location })
    sendGAEvent('event', 'lead_clicked', { type: `sms_${location}`, source })
    if (location === 'form_alt') {
      setToast(true)
      if (toastTimer.current) clearTimeout(toastTimer.current)
      toastTimer.current = setTimeout(() => setToast(false), 6000)
    }
  }

  const focusFirstError = (found: FieldErrors) => {
    const key = FIELD_ORDER.find(field => found[field]?.length)
    if (!key) return
    if (MORE_FIELDS.includes(key)) setMoreOpen(true)
    requestAnimationFrame(() => {
      const target = document.getElementById(`st-${key}`)
      target?.scrollIntoView({ block: 'center', behavior: 'smooth' })
      const focusable = target?.matches('input, textarea, select') ? target : target?.querySelector<HTMLElement>('input, textarea, select')
      focusable?.focus({ preventScroll: true })
    })
  }

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (submitting) return
    setFormError('')

    const payload = { ...state, source, agentSlug: agent?.slug }
    const parsed = startLeadSchema.safeParse(payload)
    if (!parsed.success) {
      const found = parsed.error.flatten().fieldErrors as FieldErrors
      setErrors(found)
      logEvent('start_form_invalid', { source, fields: Object.keys(found).join(',') })
      focusFirstError(found)
      return
    }

    setErrors({})
    setSubmitting(true)
    try {
      const response = await fetch('/api/submit-start-lead', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const result = (await response.json().catch(() => null)) as { success?: boolean; error?: string; fieldErrors?: FieldErrors } | null

      if (response.ok && result?.success) {
        logEvent('start_lead_submitted', { source, beds: state.beds })
        sendGAEvent('event', 'form_submit', { form_id: 'start_lead', source })
        setFirstName(state.name.trim().split(/\s+/)[0])
        return
      }
      logEvent('start_submit_failed', { source, status: response.status })
      if (result?.fieldErrors) {
        setErrors(result.fieldErrors)
        focusFirstError(result.fieldErrors)
      }
      setFormError(result?.error || 'Something went wrong. Please try again or text Don directly.')
    } catch {
      logEvent('start_submit_failed', { source, status: 0 })
      setFormError("We couldn't reach the server. Check your connection and try again, or text Don directly.")
    } finally {
      setSubmitting(false)
    }
  }

  if (firstName) {
    return (
      <section className="st-thanks" aria-live="polite">
        <h1 ref={thanksRef} tabIndex={-1}>
          {`Got it, ${firstName}. I'll text you within the hour.`}
        </h1>
        <p>Keep an eye on your messages. A short list that fits is on its way.</p>
        <a className="st-btn st-btn-teal" href={agent?.phone ? `sms:${agent.phone}` : DON_SMS_HREF} onClick={() => onTextClick('post_submit')}>
          {agent ? `Text ${agent.displayName} now` : 'Text Don now'}
        </a>
      </section>
    )
  }

  const errorId = (key: string) => (errors[key]?.length ? `st-${key}-error` : undefined)
  const fieldError = (key: string) =>
    errors[key]?.length ? (
      <p className="st-error" id={`st-${key}-error`} role="alert">
        {errors[key]![0]}
      </p>
    ) : null

  return (
    <>
      <h1 className="st-title">Get your Miami shortlist by text.</h1>
      <p className="st-sub">Tell me 4 things. I'll text you apartments that fit, usually within the hour.</p>

      <form className="st-form" onSubmit={submit} noValidate>
        <div className="st-field">
          <label className="st-label" htmlFor="st-name">First name {REQUIRED_MARK}</label>
          <input id="st-name" className="st-input" type="text" autoComplete="given-name" autoCapitalize="words" enterKeyHint="next" placeholder="Maria" value={state.name} onChange={event => set('name', event.target.value)} aria-required="true" aria-invalid={!!errors.name?.length} aria-describedby={errorId('name')} />
          {fieldError('name')}
        </div>

        <div className="st-field">
          <label className="st-label" htmlFor="st-phone">Mobile number {REQUIRED_MARK}</label>
          <input id="st-phone" className="st-input" type="tel" inputMode="tel" autoComplete="tel" enterKeyHint="next" placeholder="(305) 555-0123" value={state.phone} onChange={event => set('phone', event.target.value)} aria-required="true" aria-invalid={!!errors.phone?.length} aria-describedby={errorId('phone')} />
          {fieldError('phone')}
        </div>

        <fieldset className="st-field" id="st-beds">
          <legend className="st-legend">Bedrooms {REQUIRED_MARK}</legend>
          <div className="st-beds" role="radiogroup" aria-label="Bedrooms" aria-describedby={errorId('beds')}>
            {START_BEDS.map(option => (
              <label className="st-chip" key={option}>
                <input type="radio" name="beds" value={option} checked={state.beds === option} onChange={() => set('beds', option)} />
                <span>{option === 'Studio' ? 'Studio' : `${option} BR`}</span>
              </label>
            ))}
          </div>
          {fieldError('beds')}
        </fieldset>

        <div className="st-field">
          <label className="st-label" htmlFor="st-budget">Monthly budget {REQUIRED_MARK}</label>
          <input id="st-budget" className="st-input" type="text" inputMode="numeric" pattern="[0-9]*" maxLength={9} placeholder="$2,500" value={state.budget ? `$${Number(state.budget).toLocaleString('en-US')}` : ''} onChange={event => set('budget', event.target.value.replace(/[^\d]/g, '').slice(0, 7))} aria-required="true" aria-invalid={!!errors.budget?.length} aria-describedby={errorId('budget')} />
          {fieldError('budget')}
        </div>

        <details className="st-more" open={moreOpen} onToggle={event => setMoreOpen(event.currentTarget.open)}>
          <summary>Add move-in date or area <span className="st-hint">(optional)</span></summary>
          <div className="st-more-body">
            <div className="st-field">
              <label className="st-label" htmlFor="st-moveDate">Move-in date</label>
              <input id="st-moveDate" className="st-input" type="date" min={todayIso()} max={oneYearOutIso()} value={state.moveDate} onChange={event => set('moveDate', event.target.value)} aria-invalid={!!errors.moveDate?.length} aria-describedby={errorId('moveDate')} />
              {fieldError('moveDate')}
            </div>

            <div className="st-field">
              <label className="st-label" htmlFor="st-neighborhood">Neighborhood</label>
              <select id="st-neighborhood" className="st-input st-select" value={state.neighborhood} onChange={event => set('neighborhood', event.target.value)} aria-invalid={!!errors.neighborhood?.length} aria-describedby={errorId('neighborhood')}>
                <option value={START_NOT_SURE}>{START_NOT_SURE}</option>
                {START_NEIGHBORHOODS.map(option => (
                  <option key={option} value={option}>{option}</option>
                ))}
              </select>
              {fieldError('neighborhood')}
            </div>

            <div className="st-field">
              <label className="st-label" htmlFor="st-notes">Anything else?</label>
              <textarea id="st-notes" className="st-input" rows={3} maxLength={500} placeholder="Roommates, pets, a specific building, anything that helps." value={state.notes} onChange={event => set('notes', event.target.value)} aria-invalid={!!errors.notes?.length} aria-describedby={errorId('notes')} />
              {fieldError('notes')}
            </div>
          </div>
        </details>

        <div className="st-trap" aria-hidden="true">
          <label htmlFor="st-website">Website</label>
          <input id="st-website" type="text" name="website" tabIndex={-1} autoComplete="off" value={state.website} onChange={event => set('website', event.target.value)} />
        </div>

        {formError && (
          <div className="st-banner" role="alert">
            {formError} <a href={textHref} onClick={() => onTextClick('error_banner')}>{agent ? `Text ${agent.displayName}` : 'Text Don'}</a>
          </div>
        )}

        <button className="st-btn" type="submit" disabled={submitting}>
          {submitting ? 'Sending…' : 'Text me my list'}
        </button>

        <a className="st-btn st-btn-ios" href={textHref} onClick={() => onTextClick('form_alt')}>
          {`Or, Text ${agentFirst}'s Cell`}
        </a>

        <p className="st-fine">Free for renters. No spam. I only text about apartments. By submitting, you agree to be texted about apartments.</p>
      </form>

      <aside className="st-trust">
        {!agent && <Image className="st-avatar" src="/don-karahan.jpg" alt="Don Karahan" width={64} height={64} />}
        <p>{`Hey, I'm ${agentFirst}! Licensed realtor, Miami rentals only. Ask me anything, I text you myself.`}</p>
      </aside>
      {!agent && <p className="st-license">Don Karahan · Florida licensed real estate agent SL3581300 · Casa Locators / 305 International Realty</p>}

      {toast && (
        <div className="st-toast" role="status">
          <span className="st-toast-dot" aria-hidden="true" />
          Opening Messages with a note ready. Fill in the blanks and hit send. I reply in a few minutes.
        </div>
      )}
    </>
  )
}
