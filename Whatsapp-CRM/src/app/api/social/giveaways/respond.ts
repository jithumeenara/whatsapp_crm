import { NextResponse } from 'next/server'
import { toErrorResponse } from '@/lib/auth/account'
import { GiveawayError } from '@/lib/meta/giveaway'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const isGiveawayId = (v: unknown): v is string => typeof v === 'string' && UUID.test(v)

export const notFound = () => NextResponse.json({ error: 'Giveaway not found.' }, { status: 404 })

/** Plain words for the screen; the raw error stays in the server log. */
export function giveawayError(err: unknown, where: string): NextResponse {
  if (err instanceof GiveawayError) return NextResponse.json({ error: err.message }, { status: err.status })
  const msg = err instanceof Error ? err.message : String(err)
  if (/relation "giveaway[a-z_]*" does not exist/.test(msg)) {
    console.error(`[giveaways] ${where}: tables missing — run migration 205`)
    return NextResponse.json({ error: 'Giveaways are not set up on this server yet (database update 205).' }, { status: 503 })
  }
  const res = toErrorResponse(err)
  if (res.status >= 500) console.error(`[giveaways] ${where}:`, msg)
  return res
}
