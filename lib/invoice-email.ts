import type { InvoiceAgent } from '@/lib/invoice-agents'

// The one invoice email, used by both the server auto-send route (HTML + plain text)
// and the Email AP button (plain text only: a mailto draft can't carry formatting).
// Tone: warm open, firm middle, warm close. The middle is the part that gets bolded.

export type InvoiceEmailInput = {
  tenantName: string
  buildingName: string
  invoiceNumber: string
  dueDate: string | null // YYYY-MM-DD
  hasBrokerReg: boolean
  agent: InvoiceAgent
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

function usDate(iso: string | null) {
  const m = iso?.match(/^(\d{4})-(\d{2})-(\d{2})/)
  return m ? `${m[2]}/${m[3]}/${m[1]}` : null
}

export function buildInvoiceEmail(input: InvoiceEmailInput) {
  const { tenantName, buildingName, invoiceNumber, agent } = input
  const firstName = tenantName.trim().split(/\s+/)[0] || tenantName
  const due = usDate(input.dueDate)
  const attachments = input.hasBrokerReg ? 'our W-9 and the broker registration form' : 'our W-9'

  const subject = `Invoice – ${tenantName} | ${buildingName} | ${invoiceNumber}`

  const open = `Hello! It was such a pleasure working with your team on this one. ${firstName} is settled in at ${buildingName}, and we couldn't be happier with how it went. Please see the attached invoice for ${tenantName}, along with ${attachments}.`
  const dueText = due ? `Payment is due on ${due}, 30 days after move-in.` : 'Payment is due 30 days after move-in.'
  const ask = 'Please confirm receipt and reply with your expected payment date.'
  const firm = "Unpaid invoices are escalated to regional management and ownership the day after they're due."
  const close = "We truly appreciate the partnership and look forward to sending many more great residents your way! For any questions, feel free to email or call me directly. For disputes, please CC the leasing agent or property manager initiating the dispute, as well as your regional manager, so everyone stays in the loop."

  // License sits in the signature with a pointer to the state lookup, so it's checkable in seconds.
  const licenseLine = agent.license ? `Florida Real Estate License ${agent.license} · verify at MyFloridaLicense.com` : null
  const sig = [agent.name, agent.title, licenseLine, agent.phone ? `C: ${agent.phone}` : null, agent.email].filter(Boolean) as string[]

  const text = [open, '', `${dueText} ${ask} ${firm}`, '', close, '', ...sig].join('\n')

  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.55;color:#222">
<p>${esc(open)}</p>
<p>${due ? `Payment is due on <b>${esc(due)}</b>, 30 days after move-in.` : esc(dueText)} <b>${esc(ask)}</b> Unpaid invoices are <b>escalated to regional management and ownership the day after they're due.</b></p>
<p>${esc(close)}</p>
<p style="color:#666;margin-top:22px">${sig.map(esc).join('<br>')}</p>
</div>`

  return { subject, text, html }
}
