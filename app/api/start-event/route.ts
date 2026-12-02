import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'

const ALLOWED = new Set([
  'start_viewed', 'start_form_started', 'start_form_invalid', 'start_lead_submitted',
  'start_submit_failed', 'start_text_clicked',
])

export async function POST(request: NextRequest) {
  try {
    const body = await request.json()
    const event = String(body?.event ?? '')
    const sessionId = String(body?.sessionId ?? '').slice(0, 64)
    if (!ALLOWED.has(event) || !sessionId) return NextResponse.json({ ok: false }, { status: 400 })
    const ua = request.headers.get('user-agent') ?? ''
    const props = body?.props && typeof body.props === 'object' ? body.props : {}
    const { error } = await createAdminClient().from('start_events').insert({
      session_id: sessionId,
      event,
      source: typeof props.source === 'string' ? props.source.slice(0, 64) : null,
      props: JSON.parse(JSON.stringify(props).slice(0, 2000) || '{}'),
      device: /mobile|iphone|android/i.test(ua) ? 'mobile' : 'desktop',
      referrer: String(body?.referrer ?? '').slice(0, 200) || null,
    })
    if (error) console.error('[start-event]', error.message)
    return NextResponse.json({ ok: !error })
  } catch {
    return NextResponse.json({ ok: false }, { status: 400 })
  }
}
