import { accessTokenFor, gmailConfigured } from '@/lib/gmail-send'

// Reads the full conversation for an invoice out of Gmail, so the collections workspace
// shows what the building actually said, not just what CasaOS sent.
//
// SCOPE: this needs https://www.googleapis.com/auth/gmail.readonly on the service
// account's domain-wide delegation. The send path only has gmail.send. Until the read
// scope is added in Google Workspace admin, every call here fails with GMAIL_SCOPE_MISSING
// and the UI says so plainly rather than showing an empty conversation.

export const GMAIL_READ_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly'

export type ThreadMessage = {
  id: string
  date: string | null
  from: string
  fromName: string | null
  to: string[]
  cc: string[]
  subject: string | null
  body: string
  quoted: string | null        // trailing quoted history, split out so the UI can fold it
  attachments: { filename: string; mimeType: string }[]
  direction: 'outbound' | 'inbound'
  isUnread: boolean
}

export type ThreadResult = {
  threadId: string
  messageCount: number
  messages: ThreadMessage[]
  lastInboundAt: string | null
  lastOutboundAt: string | null
  replyCount: number
}

export class GmailReadError extends Error {
  constructor(public code: 'GMAIL_NOT_CONFIGURED' | 'GMAIL_SCOPE_MISSING' | 'THREAD_NOT_FOUND' | 'GMAIL_ERROR', message: string) {
    super(message)
    this.name = 'GmailReadError'
  }
}

const OUR_DOMAINS = ['miamiapartmentguy.com']

function headerValue(headers: { name: string; value: string }[], name: string): string {
  return headers.find(h => h.name.toLowerCase() === name.toLowerCase())?.value ?? ''
}

// "Doguhan Karahan <don@x.com>, other@y.com" -> ["don@x.com", "other@y.com"]
function addresses(raw: string): string[] {
  if (!raw) return []
  return raw.split(',').map(part => {
    const m = part.match(/<([^>]+)>/)
    return (m ? m[1] : part).trim().toLowerCase()
  }).filter(Boolean)
}

function displayName(raw: string): string | null {
  const m = raw.match(/^\s*"?([^"<]+?)"?\s*</)
  return m ? m[1].trim() : null
}

function decodeBody(data: string): string {
  return Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
}

// Walks the MIME tree for the best plain-text body and collects attachment names.
function extractBody(payload: Record<string, unknown> | undefined, acc: { text: string | null; html: string | null; attachments: { filename: string; mimeType: string }[] }) {
  if (!payload) return
  const mimeType = payload.mimeType as string | undefined
  const filename = payload.filename as string | undefined
  const body = payload.body as { data?: string; attachmentId?: string } | undefined
  const parts = payload.parts as Record<string, unknown>[] | undefined

  if (filename && body?.attachmentId) {
    acc.attachments.push({ filename, mimeType: mimeType ?? 'application/octet-stream' })
  } else if (mimeType === 'text/plain' && body?.data && acc.text == null) {
    acc.text = decodeBody(body.data)
  } else if (mimeType === 'text/html' && body?.data && acc.html == null) {
    acc.html = decodeBody(body.data)
  }
  for (const part of parts ?? []) extractBody(part, acc)
}

const stripHtml = (html: string) =>
  html.replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&quot;/g, '"')
      .replace(/\n{3,}/g, '\n\n')
      .trim()

// Splits the new text from the quoted history underneath it, so a six-reply thread stays
// readable instead of repeating the original invoice email six times.
function splitQuoted(text: string): { body: string; quoted: string | null } {
  const lines = text.split('\n')
  const markers = [
    /^On .+ wrote:\s*$/,
    /^On .+,$/,
    /^\s*-{3,}\s*Original Message\s*-{3,}/i,
    /^\s*_{10,}\s*$/,
    /^From:\s.+/,
  ]
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (markers.some(m => m.test(line)) || (line.startsWith('>') && i > 0)) {
      const body = lines.slice(0, i).join('\n').trim()
      const quoted = lines.slice(i).join('\n').trim()
      if (body.length > 0) return { body, quoted: quoted || null }
    }
  }
  return { body: text.trim(), quoted: null }
}

export async function fetchInvoiceThread(threadId: string, impersonate: string): Promise<ThreadResult> {
  if (!gmailConfigured()) {
    throw new GmailReadError('GMAIL_NOT_CONFIGURED', 'GOOGLE_SERVICE_ACCOUNT_JSON is not set')
  }

  let token: string
  try {
    token = await accessTokenFor(impersonate, GMAIL_READ_SCOPE)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    // Google rejects the assertion when the read scope is not on the delegation allowlist.
    if (/unauthorized_client|access_denied|invalid_scope/i.test(msg)) {
      throw new GmailReadError('GMAIL_SCOPE_MISSING', `The service account is not authorised for ${GMAIL_READ_SCOPE}`)
    }
    throw new GmailReadError('GMAIL_ERROR', msg)
  }

  const res = await fetch(
    `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(threadId)}?format=full`,
    { headers: { Authorization: `Bearer ${token}` } },
  )

  if (res.status === 404) throw new GmailReadError('THREAD_NOT_FOUND', 'That conversation is no longer in the mailbox')
  if (res.status === 403) throw new GmailReadError('GMAIL_SCOPE_MISSING', 'Gmail refused the read request for this mailbox')
  if (!res.ok) throw new GmailReadError('GMAIL_ERROR', `Gmail returned ${res.status}`)

  const json = (await res.json()) as { messages?: Record<string, unknown>[] }
  const messages: ThreadMessage[] = []

  for (const raw of json.messages ?? []) {
    const payload = raw.payload as Record<string, unknown> | undefined
    const headers = ((payload?.headers as { name: string; value: string }[]) ?? [])
    const acc = { text: null as string | null, html: null as string | null, attachments: [] as { filename: string; mimeType: string }[] }
    extractBody(payload, acc)

    const rawFrom = headerValue(headers, 'From')
    const from = addresses(rawFrom)[0] ?? ''
    const full = acc.text ?? (acc.html ? stripHtml(acc.html) : '')
    const { body, quoted } = splitQuoted(full)
    const labels = (raw.labelIds as string[]) ?? []
    const internal = raw.internalDate as string | undefined

    messages.push({
      id: String(raw.id ?? ''),
      date: internal ? new Date(Number(internal)).toISOString() : null,
      from,
      fromName: displayName(rawFrom),
      to: addresses(headerValue(headers, 'To')),
      cc: addresses(headerValue(headers, 'Cc')),
      subject: headerValue(headers, 'Subject') || null,
      // Bodies are capped so one long forwarded chain cannot blow up the response.
      body: body.length > 8000 ? `${body.slice(0, 8000)}\n\n[trimmed]` : body,
      quoted: quoted && quoted.length > 4000 ? `${quoted.slice(0, 4000)}\n\n[trimmed]` : quoted,
      attachments: acc.attachments,
      direction: OUR_DOMAINS.some(d => from.endsWith(`@${d}`)) ? 'outbound' : 'inbound',
      isUnread: labels.includes('UNREAD'),
    })
  }

  messages.sort((a, b) => (a.date ?? '').localeCompare(b.date ?? ''))
  const inbound = messages.filter(m => m.direction === 'inbound')
  const outbound = messages.filter(m => m.direction === 'outbound')

  return {
    threadId,
    messageCount: messages.length,
    messages,
    lastInboundAt: inbound.length ? inbound[inbound.length - 1].date : null,
    lastOutboundAt: outbound.length ? outbound[outbound.length - 1].date : null,
    replyCount: inbound.length,
  }
}
