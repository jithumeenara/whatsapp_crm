import { NextResponse } from 'next/server'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { clientIpKey } from '@/lib/net/client-ip'
import { publicEntryIds } from '@/lib/meta/giveaway'

const PER_IP = { limit: 30, windowMs: 10 * 60_000 }

/**
 * GET — the hashed entry list of a closed or drawn giveaway, so anyone can
 * re-run verifyDraw. Entry ids are sha256(giveaway id + ":" + Meta id):
 * no raw Meta ids, names or contact data.
 */
export async function GET(req: Request, { params }: { params: Promise<{ token: string }> }) {
  const rl = checkRateLimit(`giveaway-entries:${clientIpKey(req.headers)}`, PER_IP)
  if (!rl.success) return rateLimitResponse(rl)
  const { token } = await params
  try {
    const data = await publicEntryIds(token)
    if (!data) return NextResponse.json({ error: 'Not found.' }, { status: 404 })
    const body = {
      giveaway: data.giveaway,
      giveaway_id: data.giveaway_id,
      algorithm: 'winners = entry ids ordered by HMAC-SHA256(key = seed, message = entries_hash + ":" + index in sorted list), lowest first',
      seed_hash: data.seed_hash,
      seed: data.seed,
      entries_hash: data.entries_hash,
      winners_count: data.winners_count,
      winner_entry_ids: data.winners,
      entry_ids: data.entry_ids,
    }
    return new NextResponse(JSON.stringify(body, null, 2), {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': 'attachment; filename="giveaway-entries.json"',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      },
    })
  } catch (err) {
    console.error('[giveaway-entries] could not load:', err instanceof Error ? err.message : err)
    return NextResponse.json({ error: 'The entry list could not be loaded just now.' }, { status: 500 })
  }
}
