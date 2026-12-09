import type { Viewport } from 'next'
import { gabarito, inter } from '../../fonts'
import '../../start/start.css'


export const viewport: Viewport = {
  themeColor: '#fbfbfd',
  colorScheme: 'light',
  width: 'device-width',
  initialScale: 1,
}

export default function AgentStartLayout({ children }: { children: React.ReactNode }) {
  return <div className={`st-root ${gabarito.variable} ${inter.variable}`}>{children}</div>
}
