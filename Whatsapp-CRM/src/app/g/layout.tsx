import type { Metadata } from 'next'
import type { ReactNode } from 'react'

// A giveaway's public proof. The token is in the URL: no-referrer keeps it
// out of the Referer of anything the page links to, and the page stays out
// of search engines — the business shares the link on purpose.
export const metadata: Metadata = {
  referrer: 'no-referrer',
  robots: { index: false, follow: false },
}

export default function GiveawayProofLayout({ children }: { children: ReactNode }) {
  return <div className="min-h-dvh bg-slate-50 text-slate-900">{children}</div>
}
