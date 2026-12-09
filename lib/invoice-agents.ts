// Invoice sender details: name, title, license and contact for each agent.
// Shared by the invoice PDF, the server send route and the Email AP button in the browser.

export type InvoiceAgent = {
  name: string
  title: string
  license?: string | null
  phone: string
  email: string
}

// Known agents, keyed by the email they sign in to /agent with.
// Anyone else on the allowlist falls back to their allowlist name/phone/email.
export const DON: InvoiceAgent = {
  name: 'Doguhan Karahan',
  title: 'Real Estate Associate / Team Lead',
  license: 'SL3581300',
  phone: '+1 (407) 765-7306',
  email: 'Don@MiamiApartmentGuy.com',
}
export const SEB: InvoiceAgent = {
  name: 'Sebastian Shajari',
  title: 'Real Estate Associate',
  license: 'SL3620257',
  phone: '+1 (949) 346-6945',
  email: 'seb@miamiapartmentguy.com',
}
export const INVOICE_AGENTS: Record<string, InvoiceAgent> = {
  'doguhankar1@gmail.com': DON, // Don's /agent login
  'don@miamiapartmentguy.com': DON,
  'seb@miamiapartmentguy.com': SEB,
}
export const INVOICE_AGENT = DON
