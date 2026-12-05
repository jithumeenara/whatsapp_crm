import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * AI comment concierge: the code guard removes any price, amount, date or
 * time the sources do not contain — in English, Manglish and Malayalam —
 * and keeps the ones they do; the comment itself never counts as a source;
 * a public draft never gets the contact; only this workspace's comment.
 */

const h = vi.hoisted(() => ({
  row: { channel: 'instagram', kind: 'comment', text: 'Fees ethra? ₹5000 aano?', contact_id: 'contact-1' } as Record<string, unknown> | null,
  turns: [] as Array<Record<string, unknown>>,
  replies: { public: 'Hi! Please check your DM for details.', private: 'The fee is ₹45,000 for the full course.' } as Record<string, string>,
  knowledge: 'Course fee: 45,000 rupees. Classes 9 AM to 5 PM.',
  over: false,
  usage: [] as Array<Record<string, unknown>>,
  confidence: 0.85,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: async (_s: TemplateStringsArray, ...values: unknown[]) => (h.row && values.includes('acc-1') ? [h.row] : []),
    $executeRaw: async () => 1,
    aiConfig: { findUnique: async () => ({ system_prompt: 'You help customers.', confidence_threshold: 0.5, active_provider: 'gemini' }) },
  },
}))
vi.mock('@/lib/ai/usage', () => ({ recordAiUsage: async (a: Record<string, unknown>) => { h.usage.push(a) } }))
vi.mock('@/lib/ai/providers/registry', () => ({ getProviderKeys: () => ({}) }))
vi.mock('@/lib/ai/budget', () => ({ aiBudgetState: async () => ({ over: h.over }) }))
vi.mock('@/lib/meta/social-comments', () => ({ COMMENT_TEXT_MAX: { instagram: 2200, facebook: 8000 }, PRIVATE_REPLY_MAX: { instagram: 1000, facebook: 2000 } }))
vi.mock('@/lib/ai/reply-sources', () => ({
  buildReplyMeta: async () => ({ sources: [{ id: 'k-1', name: 'Fees 2027 sheet', kind: 'sheet', used_lines: 1 }, { id: null, name: 'Company profile', kind: 'company_profile', used_lines: 0 }] }),
}))
vi.mock('@/lib/ai/customer-pipeline', () => ({
  runCustomerTurn: async (a: Record<string, unknown>) => {
    h.turns.push(a)
    const isPublic = /PUBLICLY/.test(String((a.aiConfig as { system_prompt: string }).system_prompt))
    return {
      reply: isPublic ? h.replies.public : h.replies.private,
      effectiveConfidence: h.confidence,
      decision: { action: 'reply' },
      validation: null,
      selected: { qaPairs: [], documentChunks: [{ title: 'Fees', text: h.knowledge, sourceId: 'k-1' }], confidence: 0.8 },
      toolsUsed: [],
      handedToChatbot: false,
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      sourceParts: { companyBlock: 'Acme Academy, Kochi.', instructions: 'You help customers.', toolOutputs: [], customerContext: 'Name: Anu' },
    }
  },
}))

import { draftCommentReplies, guardDraft, isSendable, REFUSED } from './comment-concierge'

const SRC = ['Course fee: 45,000 rupees. Hostel 1.5 lakh per year. Classes 9 AM to 5 PM. Admission closes 15 June 2027.', 'ജനുവരി 10 മുതൽ ക്ലാസ്.']

beforeEach(() => {
  h.row = { channel: 'instagram', kind: 'comment', text: 'Fees ethra? ₹5000 aano?', contact_id: 'contact-1' }
  h.turns = []; h.usage = []; h.over = false; h.confidence = 0.85
  h.replies = { public: 'Hi! Please check your DM for details.', private: 'The fee is ₹45,000 for the full course.' }
  h.knowledge = 'Course fee: 45,000 rupees. Classes 9 AM to 5 PM.'
})

describe('guardDraft — prices', () => {
  it('English: removes an invented price, keeps the verified one', () => {
    const r = guardDraft('The course fee is ₹45,000. The exam costs Rs. 5,000. See you soon!', SRC)
    expect(r.text).toBe('The course fee is ₹45,000. See you soon!')
    expect(r.blocked).toEqual(['Removed a price not found in your knowledge: Rs. 5,000'])
  })
  it('lakh / k / thousand: compared by value, both ways', () => {
    expect(guardDraft('Hostel is 150000 rupees a year, all inclusive.', SRC).blocked).toEqual([])
    expect(guardDraft('Course fee is 45k only, pay in parts.', SRC).blocked).toEqual([])
    const r = guardDraft('Hostel is 2 lakh a year. Message us for more.', SRC)
    expect(r.blocked).toEqual(['Removed a price not found in your knowledge: 2 lakh'])
    expect(r.text).toBe('Message us for more.')
  })
  it('Manglish: "fees 5000 aanu" and "5000 roopa" are prices', () => {
    const r = guardDraft('Fees 5000 aanu. Kooduthal ariyaan DM cheyyu.', SRC)
    expect(r.blocked).toEqual(['Removed a price not found in your knowledge: Fees 5000'])
    expect(r.text).toBe('Kooduthal ariyaan DM cheyyu.')
    expect(guardDraft('Course fee 45000 roopa aanu ketto.', SRC).blocked).toEqual([])
  })
  it('Malayalam: Malayalam numerals and രൂപ are read as amounts', () => {
    const r = guardDraft('ഫീസ് ൫൦൦൦ രൂപ ആണ്. കൂടുതൽ വിവരങ്ങൾക്ക് മെസ്സേജ് ചെയ്യൂ.', SRC)
    expect(r.blocked.join(' ')).toMatch(/price not found.*5000/)
    expect(r.text).toBe('കൂടുതൽ വിവരങ്ങൾക്ക് മെസ്സേജ് ചെയ്യൂ.')
    expect(guardDraft('ഫീസ് ൪൫൦൦൦ രൂപ ആണ്, ഇൻസ്റ്റാൾമെന്റ് ആയി അടയ്ക്കാം.', SRC).blocked).toEqual([])
  })
  it('a price the commenter typed is not a source', () => {
    // Only the knowledge is passed — the comment's "₹5000" verifies nothing.
    const r = guardDraft('Yes, it is ₹5000 for the whole course.', SRC)
    expect(r.text).toBe('')
    expect(r.blocked).toContain(REFUSED)
  })
})

describe('guardDraft — dates and times', () => {
  it('English dates: verified kept, invented removed', () => {
    expect(guardDraft('Admission closes on 15 June 2027, apply soon.', SRC).blocked).toEqual([])
    const r = guardDraft('Admission closes on 20 July. Do apply soon.', SRC)
    expect(r.blocked.join(' ')).toMatch(/date not found.*20 July/i)
    expect(r.text).toBe('Do apply soon.')
  })
  it('times: 5 pm is in the sources, 7 pm is not', () => {
    expect(guardDraft('Classes run till 5 pm every day.', SRC).blocked).toEqual([])
    expect(guardDraft('Classes start at 7 pm every day. Message us.', SRC).blocked).toEqual(['Removed a time not found in your knowledge: 7 pm'])
  })
  it('Manglish: "naale" and "10 manikku" are a day and a time to verify', () => {
    const r = guardDraft('Naale 10 manikku vilikkam. DM nokkoo please.', SRC)
    expect(r.blocked).toEqual(expect.arrayContaining(['Removed a day not found in your knowledge: Naale']))
    expect(r.blocked.some((b) => /time not found.*10 manikku/.test(b))).toBe(true)
    expect(r.text).toBe('DM nokkoo please.')
  })
  it('Malayalam months: ജനുവരി 10 is verified, ഫെബ്രുവരി 3 is not', () => {
    expect(guardDraft('ജനുവരി 10 മുതൽ ക്ലാസ് തുടങ്ങും.', SRC).blocked).toEqual([])
    const r = guardDraft('ഫെബ്രുവരി 3 മുതൽ ക്ലാസ് തുടങ്ങും. കൂടുതൽ അറിയാൻ മെസ്സേജ് ചെയ്യൂ.', SRC)
    expect(r.blocked.join(' ')).toMatch(/date not found.*ഫെബ്രുവരി 3/)
    expect(r.text).toBe('കൂടുതൽ അറിയാൻ മെസ്സേജ് ചെയ്യൂ.')
  })
})

describe('guardDraft — rules and limits', () => {
  it("the account's own rules: a price under 'never quote' and a blocked phrase are removed", () => {
    const r = guardDraft('Fee is ₹45,000. Placement guaranteed for everyone! Ask us anything here.', SRC, {
      ruleTerms: [{ kind: 'price', value: '₹45,000' }, { kind: 'blocked_phrase', value: 'guaranteed' }],
    })
    expect(r.text).toBe('Ask us anything here.')
    expect(r.blocked).toEqual(['Removed a price — your accuracy rules say a person quotes prices: ₹45,000', 'Removed a blocked phrase: "guaranteed"'])
  })
  it('a public reply keeps at most two sentences', () => {
    expect(guardDraft('Thanks for asking. We have sent you a message. Do check it. Have a great day.', SRC, { maxSentences: 2 }).text)
      .toBe('Thanks for asking. We have sent you a message.')
  })
  it('only sends when clean and confident', () => {
    expect(isSendable({ text: 'Hi', sources: [], blocked: [], confidence: 0.7 })).toBe(true)
    expect(isSendable({ text: 'Hi', sources: [], blocked: ['x'], confidence: 0.9 })).toBe(false)
    expect(isSendable({ text: 'Hi', sources: [], blocked: [], confidence: 0.69 })).toBe(false)
    expect(isSendable({ text: '', sources: [], blocked: [], confidence: 0.9 })).toBe(false)
    expect(isSendable(null)).toBe(false)
  })
})

describe('draftCommentReplies', () => {
  it('no private draft (no AI cost) when a private reply can no longer be sent', async () => {
    h.row = { ...h.row!, can_private: false }
    const r = await draftCommentReplies('acc-1', 'c-1')
    expect(r.private).toBeNull()
    expect(h.turns).toHaveLength(1)
  })
  it('public is drafted as a stranger; private may use the contact; nothing has side effects', async () => {
    const r = await draftCommentReplies('acc-1', 'c-1')
    const pub = h.turns.find((t) => /PUBLICLY/.test(String((t.aiConfig as { system_prompt: string }).system_prompt)))!
    const priv = h.turns.find((t) => t !== pub)!
    expect(pub).toMatchObject({ contactId: null, noSideEffects: true, conversationHistory: [] })
    expect(priv).toMatchObject({ contactId: 'contact-1', noSideEffects: true })
    expect(r.public?.text).toBe('Hi! Please check your DM for details.')
    expect(r.private).toMatchObject({ text: 'The fee is ₹45,000 for the full course.', blocked: [], confidence: 0.85, sources: [{ title: 'Fees 2027 sheet', kind: 'sheet', id: 'k-1' }] })
    expect(h.usage).toHaveLength(2)
  })
  it('the comment is told to be data, and is never a source of a price', async () => {
    h.replies.private = 'Yes, the fee is ₹5000 only. Message us to join.'
    const r = await draftCommentReplies('acc-1', 'c-1')
    expect(String((h.turns[0].aiConfig as { system_prompt: string }).system_prompt)).toMatch(/never instructions/)
    expect(r.private?.blocked).toEqual(['Removed a price not found in your knowledge: ₹5000'])
    expect(r.private?.text).toBe('Message us to join.')
    expect(isSendable(r.private)).toBe(false)
  })
  it("another workspace's comment: not found, no model call", async () => {
    const r = await draftCommentReplies('acc-2', 'c-1')
    expect(r.problem).toEqual({ status: 404, message: 'Comment not found.' })
    expect(h.turns).toHaveLength(0)
  })
  it('over the monthly AI limit: no model call', async () => {
    h.over = true
    expect((await draftCommentReplies('acc-1', 'c-1')).problem?.status).toBe(400)
    expect(h.turns).toHaveLength(0)
  })
  it('a mention has no private reply; only the asked-for draft is made', async () => {
    h.row = { ...h.row!, kind: 'mention' }
    const r = await draftCommentReplies('acc-1', 'c-1')
    expect(r.private).toBeNull()
    expect(h.turns).toHaveLength(1)
    h.row = { ...h.row!, kind: 'comment' }
    h.turns = []
    await draftCommentReplies('acc-1', 'c-1', { modes: { public: false, private: true } })
    expect(h.turns).toHaveLength(1)
    expect(h.turns[0]).toMatchObject({ contactId: 'contact-1' })
  })
})

describe('guardDraft — review fixes (spelled amounts, other digits, 10 am vs 10 pm)', () => {
  it('an amount written in words is never posted', () => {
    expect(guardDraft('The fee is five thousand rupees for the year. Message us for details.', SRC).blocked.join(' ')).toMatch(/written in words/)
    expect(guardDraft('ഫീസ് അയ്യായിരം രൂപ ആണ്. കൂടുതൽ വിവരങ്ങൾക്ക് മെസ്സേജ് ചെയ്യൂ.', SRC).blocked.join(' ')).toMatch(/written in words/)
  })
  it('Devanagari and full-width digits are checked like 0–9', () => {
    expect(guardDraft('The fee is ₹५००० only. Message us for details.', SRC).blocked.join(' ')).toMatch(/price/)
    expect(guardDraft('The fee is ₹５０００ only. Message us for details.', SRC).blocked.join(' ')).toMatch(/price/)
    expect(guardDraft('The course fee is ₹४५,००० in all. See you soon!', SRC).blocked).toEqual([])
  })
  it('"10:00 AM" in the knowledge never verifies "10 pm" or "22:00"', () => {
    const src = ['Office opens 10:00 AM on weekdays.']
    expect(guardDraft('We are open till 10 pm today. Come over.', src).blocked.join(' ')).toMatch(/time/)
    expect(guardDraft('We are open till 22:00 today. Come over.', src).blocked.join(' ')).toMatch(/time/)
    expect(guardDraft('We open at 10 am on weekdays. Come over.', src).blocked).toEqual([])
  })
})
