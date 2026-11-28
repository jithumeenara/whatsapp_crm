import { afterEach, describe, expect, it, vi } from 'vitest'

// Inbox: Instagram / Messenger profile from Meta. Only Meta-CDN https
// pictures; a refusal (no consent yet) is "unavailable", not an error;
// the token goes in a header, never the URL.

vi.mock('@/lib/meta/social-messaging', () => ({ graphHost: () => 'https://graph.facebook.com/v27.0' }))

import { socialProfile, toProfile } from './social-profile'

afterEach(() => vi.unstubAllGlobals())

describe('social profile', () => {
  it('maps the Instagram fields', () => {
    expect(toProfile('instagram', {
      name: 'Meera', username: 'meera_k', profile_pic: 'https://scontent.cdninstagram.com/a.jpg', follower_count: 1284,
      is_user_follow_business: true, is_business_follow_user: false, is_verified_user: false,
    })).toMatchObject({ name: 'Meera', username: 'meera_k', picture: 'https://scontent.cdninstagram.com/a.jpg', followers: 1284, follows_you: true, you_follow: false, unavailable: false })
  })

  it('refuses a picture that is not on Meta’s CDN or not https', () => {
    expect(toProfile('instagram', { profile_pic: 'https://evil.example/x.jpg' }).picture).toBeNull()
    expect(toProfile('instagram', { profile_pic: 'http://scontent.cdninstagram.com/a.jpg' }).picture).toBeNull()
    expect(toProfile('facebook', { first_name: 'Anu', last_name: 'K' }).name).toBe('Anu K')
  })

  it('no consent yet → unavailable; token only in the header', async () => {
    const calls: Array<{ url: string; auth: string | null }> = []
    vi.stubGlobal('fetch', async (url: string, init: { headers: Record<string, string> }) => {
      calls.push({ url, auth: init.headers.Authorization ?? null })
      return new Response(JSON.stringify({ error: { code: 230, message: 'User consent is required' } }), { status: 400 })
    })
    const p = await socialProfile('instagram', '9988776655', 'EAAsecret')
    expect(p.unavailable).toBe(true)
    expect(calls[0].url).not.toContain('EAAsecret')
    expect(calls[0].auth).toBe('Bearer EAAsecret')
    expect((await socialProfile('instagram', '../me', 'EAAsecret')).unavailable).toBe(true)
  })
})
