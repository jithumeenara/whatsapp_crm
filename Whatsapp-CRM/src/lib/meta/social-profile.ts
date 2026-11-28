/**
 * What Meta lets us show about an Instagram or Messenger person in the
 * Inbox (docs/plans/comments-inbox-plan.md §7).
 *
 * Instagram User Profile API (IGSID, only after they messaged us):
 * name, username, profile_pic, follower_count, is_user_follow_business,
 * is_business_follow_user, is_verified_user. Messenger (PSID): first/last
 * name and profile_pic. Phone, email, location, bio and posts are never
 * available. The picture URL expires within days, so it is read live and
 * cached here for an hour only — never stored.
 */

import { graphHost } from '@/lib/meta/social-messaging'
import type { SocialChannel } from '@/lib/meta/social-messaging'

export interface SocialProfile {
  channel: SocialChannel
  name: string | null
  username: string | null
  picture: string | null
  followers: number | null
  follows_you: boolean | null
  you_follow: boolean | null
  verified: boolean | null
  /** Meta refused (no consent yet, blocked, or no permission). */
  unavailable: boolean
}

const TTL_MS = 60 * 60_000
const cache = new Map<string, { at: number; value: SocialProfile }>()
const ID = /^[0-9]{1,40}$/

const s = (v: unknown, max = 120) => (typeof v === 'string' && v ? v.slice(0, max) : null)
const b = (v: unknown) => (typeof v === 'boolean' ? v : null)

/** Only an https picture on Meta's CDNs goes into an <img>. */
function picture(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 2000) return null
  try {
    const u = new URL(v)
    return u.protocol === 'https:' && /(^|\.)(fbcdn\.net|cdninstagram\.com|fbsbx\.com|facebook\.com)$/.test(u.hostname) ? u.toString() : null
  } catch {
    return null
  }
}

export function toProfile(channel: SocialChannel, d: Record<string, unknown>): SocialProfile {
  const name = s(d.name) ?? ([s(d.first_name), s(d.last_name)].filter(Boolean).join(' ') || null)
  return {
    channel,
    name,
    username: s(d.username, 40),
    picture: picture(d.profile_pic),
    followers: typeof d.follower_count === 'number' && Number.isFinite(d.follower_count) ? d.follower_count : null,
    follows_you: b(d.is_user_follow_business),
    you_follow: b(d.is_business_follow_user),
    verified: b(d.is_verified_user),
    unavailable: false,
  }
}

export async function socialProfile(channel: SocialChannel, personId: string, token: string): Promise<SocialProfile> {
  const empty: SocialProfile = { channel, name: null, username: null, picture: null, followers: null, follows_you: null, you_follow: null, verified: null, unavailable: true }
  if (!ID.test(personId) || !token) return empty
  const key = `${channel}:${personId}`
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value
  const fields = channel === 'instagram'
    ? 'name,username,profile_pic,follower_count,is_user_follow_business,is_business_follow_user,is_verified_user'
    : 'first_name,last_name,profile_pic'
  let value = empty
  try {
    const res = await fetch(`${graphHost(channel, token)}/${personId}?fields=${fields}`, {
      headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: AbortSignal.timeout(6000),
    })
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown> & { error?: { code?: number } }
    if (res.ok && !data.error) value = toProfile(channel, data)
    else console.warn(`[social-profile] ${channel} profile not available, Meta code ${data.error?.code ?? res.status}`)
  } catch (err) {
    console.warn('[social-profile]', err instanceof Error ? err.message : err)
  }
  cache.set(key, { at: Date.now(), value })
  return value
}
