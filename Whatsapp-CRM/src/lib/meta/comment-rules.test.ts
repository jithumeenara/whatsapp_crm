import { describe, expect, it, vi } from 'vitest'

// Comment moderation rules: a rule with no condition never matches (and is
// refused when saved), keywords match as words in Malayalam and English,
// AI conditions need enough confidence, a new rule only ever observes.

vi.mock('@/lib/db', () => ({ prisma: {} }))
vi.mock('@/lib/socket', () => ({ emitToAccount: () => {} }))
vi.mock('@/lib/meta/social-comments', () => ({}))
vi.mock('@/lib/ai/genai', () => ({ geminiGenerate: async () => ({ text: '' }), SchemaType: { OBJECT: 'object', STRING: 'string', NUMBER: 'number' } }))
vi.mock('@/lib/ai/providers/registry', () => ({ geminiCredentials: () => ({ apiKey: null }) }))
vi.mock('@/lib/ai/pricing', () => ({ tokensFromGemini: () => ({}) }))
vi.mock('@/lib/ai/usage', () => ({ recordAiUsage: async () => {} }))
vi.mock('@/lib/ai/budget', () => ({ aiBudgetState: async () => ({ over: false }) }))

import { cleanRule, ruleMatches, type CommentFacts } from './comment-rules'
import { parseRead } from './comment-ai'

const f = (over: Partial<CommentFacts> = {}): CommentFacts => ({
  channel: 'instagram', kind: 'comment', text: 'Fees ethra aanu?', post_id: '111', is_ad: false,
  intent: null, sentiment: null, ai_confidence: null, first_from_person: true, ...over,
})

describe('ruleMatches', () => {
  it('no condition → no match, ever', () => {
    expect(ruleMatches({}, f())).toBe(false)
  })
  it('keywords: contains and whole word, Malayalam too', () => {
    expect(ruleMatches({ keywords: ['fees'] }, f())).toBe(true)
    expect(ruleMatches({ keywords: ['fee'], match: 'word' }, f())).toBe(false)
    expect(ruleMatches({ keywords: ['ഫീസ്'], match: 'word' }, f({ text: 'ഈ കോഴ്സിന്റെ ഫീസ് എത്ര?' }))).toBe(true)
  })
  it('links, ads and channel all must hold', () => {
    expect(ruleMatches({ has_link: true }, f({ text: 'earn money bit.ly/xyz' }))).toBe(true)
    expect(ruleMatches({ has_link: true, channel: 'facebook' }, f({ text: 'www.scam.top' }))).toBe(false)
    expect(ruleMatches({ ads: 'only' }, f({ is_ad: true }))).toBe(true)
    expect(ruleMatches({ ads: 'exclude' }, f({ is_ad: true }))).toBe(false)
  })
  it('AI conditions need enough confidence', () => {
    expect(ruleMatches({ intents: ['spam'] }, f({ intent: 'spam', ai_confidence: 0.4 }))).toBe(false)
    expect(ruleMatches({ intents: ['spam'] }, f({ intent: 'spam', ai_confidence: 0.9 }))).toBe(true)
  })
})

describe('cleanRule', () => {
  it('refuses a rule with no condition or no action', () => {
    expect(cleanRule({ name: 'Hide all', actions: { hide: true } })).toMatchObject({ ok: false })
    expect(cleanRule({ name: 'Nothing', conditions: { has_link: true } })).toMatchObject({ ok: false })
  })
  it('keeps only allowed values and starts in observe', () => {
    const r = cleanRule({ name: ' Scam links ', conditions: { has_link: true, intents: ['spam', 'evil'], channel: 'tiktok' }, actions: { hide: true, assign_to: 'x' } })
    expect(r).toMatchObject({ ok: true, name: 'Scam links', mode: 'observe', conditions: { has_link: true, intents: ['spam'] }, actions: { hide: true } })
    expect((r as unknown as { conditions: Record<string, unknown> }).conditions.channel).toBeUndefined()
  })
})

describe('parseRead (AI output)', () => {
  it('accepts only the allowed labels and clamps confidence', () => {
    expect(parseRead('{"sentiment":"neutral","intent":"price","lang":"manglish","confidence":1.4,"reason":"Asks the fee."}'))
      .toEqual({ sentiment: 'neutral', intent: 'price', lang: 'manglish', confidence: 1, reason: 'Asks the fee.' })
    expect(parseRead('{"sentiment":"angry","intent":"price","lang":"en","confidence":0.5}')).toBeNull()
    expect(parseRead('not json')).toBeNull()
  })
})
