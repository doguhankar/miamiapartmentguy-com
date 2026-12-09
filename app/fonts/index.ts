// Self-hosted fonts. These used to load through next/font/google, which fetches
// from Google during every build — when that fetch flakes, the whole deploy fails.
// Variable-weight .woff2 files (latin) from Fontsource, committed alongside this file.
import localFont from 'next/font/local'

export const inter = localFont({
  src: './inter.woff2',
  weight: '100 900',
  variable: '--font-inter',
  display: 'swap',
})

export const gabarito = localFont({
  src: './gabarito.woff2',
  weight: '400 900',
  variable: '--font-gabarito',
  display: 'swap',
})

export const archivo = localFont({
  src: './archivo.woff2',
  weight: '100 900',
  variable: '--font-archivo',
  display: 'swap',
})

export const spaceGrotesk = localFont({
  src: './space-grotesk.woff2',
  weight: '300 700',
  variable: '--font-space-grotesk',
  display: 'swap',
})

export const jetbrainsMono = localFont({
  src: './jetbrains-mono.woff2',
  weight: '100 800',
  variable: '--font-jetbrains-mono',
  display: 'swap',
})
