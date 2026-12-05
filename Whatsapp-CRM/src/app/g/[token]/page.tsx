import type { Metadata } from 'next'
import { headers } from 'next/headers'
import { notFound } from 'next/navigation'
import { checkRateLimit } from '@/lib/rate-limit'
import { clientIpKey } from '@/lib/net/client-ip'
import { publicProof, type PublicProof } from '@/lib/meta/giveaway'
import { ProofView } from '@/components/social/giveaway-proof-view'

// Read per visit: the draw can happen between two visits.
export const dynamic = 'force-dynamic'

export const metadata: Metadata = { title: { absolute: 'Giveaway proof' } }

// Generous: many phones share one address on mobile networks.
const PER_IP = { limit: 120, windowMs: 10 * 60_000 }

export default async function GiveawayProofPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params
  const ip = clientIpKey(await headers())
  if (!checkRateLimit(`giveaway-proof:${ip}`, PER_IP).success) {
    return (
      <main className="mx-auto max-w-md px-4 py-16 text-center">
        <p className="text-sm text-slate-700">Too many requests from this network. Please try again in a few minutes.</p>
      </main>
    )
  }
  let proof: PublicProof | null
  try {
    proof = await publicProof(token)
  } catch (err) {
    console.error('[giveaway-proof] could not load:', err instanceof Error ? err.message : err)
    return (
      <main className="mx-auto max-w-md px-4 py-16 text-center">
        <p className="text-sm text-slate-700">This page could not be loaded just now. Please try again.</p>
      </main>
    )
  }
  // Unknown token and a draft look the same from outside.
  if (!proof) notFound()
  return <ProofView proof={proof} token={token} />
}
