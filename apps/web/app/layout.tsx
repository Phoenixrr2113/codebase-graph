import type { Metadata, Viewport } from 'next'
import { Analytics } from '@vercel/analytics/next'
import { ThemeProvider } from '@/components/theme-provider'
import './globals.css'

export const metadata: Metadata = {
  title: 'Red Pushpin | Local-first code intelligence for AI agents',
  description: 'Red Pushpin indexes supported code structure, relationships, git history, and project knowledge into a local-first graph for AI agents and developers.',
  keywords: ['Red Pushpin', 'MCP', 'AI agent', 'codebase', 'knowledge graph', 'tree-sitter', 'FalkorDB', 'developer tools'],
  authors: [{ name: 'Red Pushpin' }],
  icons: {
    icon: [
      { url: '/icon.svg', type: 'image/svg+xml' },
      { url: '/icon-light-32x32.png', media: '(prefers-color-scheme: light)' },
      { url: '/icon-dark-32x32.png', media: '(prefers-color-scheme: dark)' },
    ],
    apple: '/apple-icon.png',
  },
  openGraph: {
    title: 'Red Pushpin | Local-first code intelligence for AI agents',
    description: 'Index supported code structure, relationships, git history, and project knowledge into a graph your tools can query.',
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Red Pushpin | Local-first code intelligence for AI agents',
    description: 'Index supported code structure, relationships, git history, and project knowledge into a graph your tools can query.',
  },
}

export const viewport: Viewport = {
  themeColor: [{ media: '(prefers-color-scheme: light)', color: '#ffffff' }, { media: '(prefers-color-scheme: dark)', color: '#102d38' }],
  width: 'device-width',
  initialScale: 1,
}

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body className="font-sans antialiased">
        <ThemeProvider attribute="class" defaultTheme="system" enableSystem storageKey="red-pushpin-theme">
          {children}
        </ThemeProvider>
        {process.env.VERCEL === '1' ? <Analytics /> : null}
      </body>
    </html>
  )
}
