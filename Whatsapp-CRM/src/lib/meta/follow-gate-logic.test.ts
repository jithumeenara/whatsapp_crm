import { describe, expect, it } from 'vitest'
import {
  decideTap, deliveryText, followCheckNeeded, gateCardMessages, isPreviewBot, isSendWord, linkOutcome, MAX_CHECKS,
  mediaScopeMatches, normalizeGateConfig, recheckMessages, type FollowGateConfig,
} from './follow-gate-logic'

/**
 * The follow gate's rules, without Meta or a database:
 *  - follows (or no follow needed) → content; not yet → "follow, then tap
 *    ✅ I followed"; re-checks stop at MAX_CHECKS; a closed gate does nothing;
 *  - Facebook Pages have no follow field, so the check is skipped there;
 *  - the card degrades: button card → quick reply → plain "Reply SEND";
 *  - a /dl/ link opens once per browser, never after expiry.
 */

const cfg = (over: Record<string, unknown> = {}): FollowGateConfig => normalizeGateConfig({
  card_text: 'Thanks for your comment! Tap below for the brochure.',
  content: { kind: 'link', url: 'https://example.com/brochure.pdf' },
  require_follow: true,
  ...over,
})!

describe('config', () => {
  it('fills friendly defaults', () => {
    const c = cfg()
    expect(c.button_label).toBe('Send me the link')
    expect(c.recheck_label).toBe('✅ I followed')
    expect(c.not_following_text.length).toBeGreaterThan(10)
    expect(c.expire_hours).toBe(72)
    expect(c.require_follow).toBe(true)
  })
  it('refuses content that cannot be delivered', () => {
    expect(normalizeGateConfig({ card_text: 'x', content: { kind: 'link', url: 'javascript:alert(1)' } })).toBeNull()
    expect(normalizeGateConfig({ card_text: 'x', content: { kind: 'link', url: 'http://insecure.example' } })).toBeNull()
    expect(normalizeGateConfig({ card_text: 'x', content: { kind: 'file', file_id: '../../etc/passwd' } })).toBeNull()
    expect(normalizeGateConfig({ card_text: 'x', content: { kind: 'text', text: '' } })).toBeNull()
    expect(normalizeGateConfig({ card_text: '', content: { kind: 'text', text: 'hi' } })).toBeNull()
    expect(normalizeGateConfig(null)).toBeNull()
  })
  it('clamps expiry and cuts labels to what Meta accepts', () => {
    const c = cfg({ expire_hours: 99999, button_label: 'x'.repeat(50) })
    expect(c.expire_hours).toBe(720)
    expect(c.button_label.length).toBeLessThanOrEqual(20)
    expect(cfg({ expire_hours: 0 }).expire_hours).toBe(1)
  })
})

describe('tap state machine', () => {
  const base = { status: 'pending', claimed: true, checks: 1, requireFollow: true, channel: 'instagram' as const }
  it('follows → deliver', () => expect(decideTap({ ...base, follows: true })).toBe('deliver'))
  it('not following → ask to follow (re-check button)', () => expect(decideTap({ ...base, follows: false })).toBe('ask_follow'))
  it('Meta could not tell → ask again, never deliver', () => expect(decideTap({ ...base, follows: null })).toBe('ask_follow'))
  it('not → recheck → follows: delivers on the re-check', () => {
    expect(decideTap({ ...base, checks: 1, follows: false })).toBe('ask_follow')
    expect(decideTap({ ...base, checks: 2, follows: true })).toBe('deliver')
  })
  it('follow not required → deliver without asking', () => expect(decideTap({ ...base, requireFollow: false, follows: null })).toBe('deliver'))
  it('Facebook has no follow field → deliver', () => expect(decideTap({ ...base, channel: 'facebook', follows: null })).toBe('deliver'))
  it('the re-check cap stops the loop', () => {
    expect(decideTap({ ...base, claimed: false, checks: MAX_CHECKS, follows: true })).toBe('capped')
  })
  it('an expired or failed gate does nothing', () => {
    expect(decideTap({ ...base, status: 'expired', follows: true })).toBe('closed')
    expect(decideTap({ ...base, status: 'failed', follows: true })).toBe('closed')
    expect(decideTap({ ...base, claimed: false, checks: 2, follows: true })).toBe('closed')
  })
  it('a check is needed only on Instagram with require_follow', () => {
    expect(followCheckNeeded(cfg(), 'instagram')).toBe(true)
    expect(followCheckNeeded(cfg(), 'facebook')).toBe(false)
    expect(followCheckNeeded(cfg({ require_follow: false }), 'instagram')).toBe(false)
  })
})

describe('messages', () => {
  it('card first, then quick reply, then plain "Reply SEND" — each carrying the payload where it can', () => {
    const m = gateCardMessages(cfg(), 'FG1.t.x.y.z')
    expect(m.map((x) => x.variant)).toEqual(['card', 'quick_reply', 'text'])
    const card = m[0].message as { attachment: { payload: { template_type: string; buttons: { type: string; payload: string; title: string }[] } } }
    expect(card.attachment.payload.template_type).toBe('button')
    expect(card.attachment.payload.buttons[0]).toEqual({ type: 'postback', title: 'Send me the link', payload: 'FG1.t.x.y.z' })
    expect(JSON.stringify(m[1].message)).toContain('FG1.t.x.y.z')
    expect(JSON.stringify(m[2].message)).toMatch(/SEND/)
  })
  it('the re-check message has the ✅ button and the "few seconds" note', () => {
    const m = recheckMessages(cfg(), 'FG1.r.x.y.z', false)
    expect(JSON.stringify(m[0].message)).toContain('✅ I followed')
    expect(JSON.stringify(m[0].message)).toContain('FG1.r.x.y.z')
    expect(m[0].inboxText).toMatch(/few seconds/i)
  })
  it('delivery includes the link, or the text itself', () => {
    expect(deliveryText(cfg(), 'https://crm.example/dl/abc')).toContain('https://crm.example/dl/abc')
    expect(deliveryText(cfg({ content: { kind: 'text', text: 'Code: WELCOME10' } }), null)).toContain('Code: WELCOME10')
  })
})

describe('one-time link', () => {
  const now = new Date('2026-11-30T10:00:00Z')
  const row = { expires_at: new Date('2026-12-01T10:00:00Z'), device_hash: null as string | null }
  it('first open from any browser', () => expect(linkOutcome(row, 'd1', now)).toBe('open'))
  it('same browser again', () => expect(linkOutcome({ ...row, device_hash: 'd1' }, 'd1', now)).toBe('open'))
  it('a forwarded link (another browser, or no cookie) is refused', () => {
    expect(linkOutcome({ ...row, device_hash: 'd1' }, 'd2', now)).toBe('forwarded')
    expect(linkOutcome({ ...row, device_hash: 'd1' }, null, now)).toBe('forwarded')
  })
  it('expired', () => expect(linkOutcome({ ...row, expires_at: new Date('2026-11-30T09:59:59Z') }, 'd1', now)).toBe('expired'))
  it('unknown', () => expect(linkOutcome(null, 'd1', now)).toBe('not_found'))
  it('link-preview robots are recognised (they must not use up the link)', () => {
    expect(isPreviewBot('facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)')).toBe(true)
    expect(isPreviewBot('meta-externalagent/1.1')).toBe(true)
    expect(isPreviewBot('WhatsApp/2.23.20.0')).toBe(true)
    expect(isPreviewBot('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Instagram 300.0.0.0')).toBe(false)
    expect(isPreviewBot('Mozilla/5.0 (Linux; Android 14) Chrome/120 Mobile Safari/537.36')).toBe(false)
  })
})

describe('typed fallback and post scope', () => {
  it('"SEND" typed back counts as a tap', () => {
    for (const t of ['SEND', 'send', ' Send! ']) expect(isSendWord(t)).toBe(true)
    for (const t of ['send me details please', 'resend', '', null]) expect(isSendWord(t)).toBe(false)
  })
  it('no posts chosen = every post', () => expect(mediaScopeMatches({}, { media_id: '1' })).toBe(true))
  it('one post (media_id) or a list (media_ids) is enforced, ad comments match their original post', () => {
    expect(mediaScopeMatches({ media_id: '111' }, { media_id: '111' })).toBe(true)
    expect(mediaScopeMatches({ media_id: '111' }, { media_id: '222' })).toBe(false)
    expect(mediaScopeMatches({ media_ids: ['1', '2'] }, { media_id: '3' })).toBe(false)
    expect(mediaScopeMatches({ media_ids: ['1', '2'] }, { media_id: '2' })).toBe(true)
    expect(mediaScopeMatches({ media_ids: ['9'] }, { media_id: 'ad-media', post_id: '9' })).toBe(true)
    expect(mediaScopeMatches({ media_ids: ['9'] }, {})).toBe(false)
  })
})
