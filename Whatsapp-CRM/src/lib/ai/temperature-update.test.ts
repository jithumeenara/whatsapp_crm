import { beforeEach, describe, expect, it, vi } from 'vitest'

// S5 end to end on the memory call: the stage is read in the same model
// call, decided in code, saved, and — only in "act" — moves the lead's
// score atomically, never over a person's choice, and notes it on the lead.

const h = vi.hoisted(() => ({
  temperature: 'observe' as string,
  modelText: '{}',
  prompts: [] as string[],
  schemas: [] as unknown[],
  stageSaved: [] as unknown[],
  previousStage: null as unknown,
  lead: { id: 'L1', score: 'warm' } as { id: string; score: string } | null,
  leadWhere: [] as unknown[],
  updates: [] as Array<{ where: Record<string, unknown>; data: Record<string, unknown> }>,
  updateCount: 1,
  activities: [] as Array<{ data: Record<string, unknown> }>,
  options: null as unknown,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    conversation: { findFirst: vi.fn(async () => ({ id: 'c1', contact_id: 'ct1' })) },
    aiConfig: { findUnique: vi.fn(async () => ({ provider_keys: {} })) },
    message: {
      findMany: vi.fn(async () => [
        { sender_type: 'customer', content_text: 'naale join cheyyan pattumo?', created_at: new Date('2026-12-19T10:03:00Z') },
        { sender_type: 'bot', content_text: 'Yes. Your name?', created_at: new Date('2026-12-19T10:02:00Z') },
        { sender_type: 'customer', content_text: 'Ente peru Rahul, two wheeler venam', created_at: new Date('2026-12-19T10:01:00Z') },
      ]),
    },
    lead: {
      findFirst: vi.fn(async (q: { where: unknown }) => {
        h.leadWhere.push(q.where)
        return h.lead
      }),
      updateMany: vi.fn(async (q: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        h.updates.push(q)
        return { count: h.updateCount }
      }),
    },
    leadActivity: { create: vi.fn(async (q: { data: Record<string, unknown> }) => { h.activities.push(q) }) },
    $queryRaw: vi.fn(async (q: { strings?: readonly string[] }) => {
      const sql = (q.strings ?? []).join('?')
      if (sql.includes('temperature_settings')) return [{ temperature_settings: { mode: h.temperature } }]
      if (sql.includes('score_options')) return [{ score_options: h.options }]
      if (sql.includes('SELECT stage')) return [{ stage: h.previousStage }]
      return []
    }),
    $executeRaw: vi.fn(async (q: { strings?: readonly string[]; values?: unknown[] }) => {
      if ((q.strings ?? []).join('?').includes('SET stage')) h.stageSaved.push(JSON.parse(String(q.values?.[0])))
      return 1
    }),
  },
}))
vi.mock('./providers/registry', () => ({ geminiCredentials: () => ({ apiKey: 'k', model: null }) }))
vi.mock('./usage', () => ({ recordAiUsage: vi.fn(), tokensFromGemini: () => null }))
vi.mock('./playbook-store', () => ({ playbookFor: async () => null }))
vi.mock('./genai', async (orig) => ({
  ...(await orig<typeof import('./genai')>()),
  geminiGenerate: vi.fn(async (a: { contents: string; responseSchema: unknown }) => {
    h.prompts.push(a.contents)
    h.schemas.push(a.responseSchema)
    return { text: h.modelText, usageMetadata: undefined }
  }),
}))
vi.mock('./conversation-memory-store', () => ({
  memorySettingsFor: vi.fn(async () => ({ mode: 'observe' })),
  loadMemory: vi.fn(async () => null),
  saveMemory: vi.fn(async () => {}),
}))

const model = (stage: unknown) =>
  JSON.stringify({
    want: 'two wheeler course',
    facts: [{ key: 'name', value: 'Rahul', evidence: 'Ente peru Rahul' }],
    asked: [],
    shown: [],
    objections: [],
    stage,
  })

beforeEach(async () => {
  // Settings are cached per account for 30 s; a fresh module per test.
  vi.resetModules()
  h.temperature = 'observe'
  h.prompts = []
  h.schemas = []
  h.stageSaved = []
  h.previousStage = null
  h.lead = { id: 'L1', score: 'warm' }
  h.leadWhere = []
  h.updates = []
  h.updateCount = 1
  h.activities = []
  h.options = null
  h.modelText = model({ value: 'hot', evidence: ['naale join cheyyan pattumo'], reason: 'Wants to join tomorrow.', signals: ['gave_timeline'] })
})

async function fresh() {
  return (await import('./conversation-memory-update')).refreshConversationMemory({ accountId: 'a1', conversationId: 'c1' })
}

// The first test loads the memory-update module graph; under full-suite
// load that alone took over 5 s (owner approved a longer limit, 2026-12-20).
describe('lead temperature on the memory call', { timeout: 30_000 }, () => {
  it('off: the model is not asked about the stage and nothing is saved', async () => {
    h.temperature = 'off'
    expect(await fresh()).toBe('saved')
    expect(h.prompts[0]).not.toMatch(/- stage:/)
    expect(JSON.stringify(h.schemas[0])).not.toMatch(/"stage"/)
    expect(h.stageSaved).toEqual([])
  })

  it('observe: read, decided and saved — the lead is not touched', async () => {
    expect(await fresh()).toBe('saved')
    expect(h.prompts[0]).toMatch(/- stage:/)
    expect(h.stageSaved).toHaveLength(1)
    expect(h.stageSaved[0]).toMatchObject({ stage: 'hot', evidence: ['naale join cheyyan pattumo'] })
    expect(h.updates).toEqual([])
    expect(h.activities).toEqual([])
  })

  it('a quote the customer never wrote cannot make a lead hot', async () => {
    h.modelText = model({ value: 'hot', evidence: ['I will pay today'], signals: ['gave_timeline'] })
    await fresh()
    expect(h.stageSaved[0]).toMatchObject({ stage: 'enquiry', proposed: 'hot', evidence: [] })
  })

  it("act: moves an untouched lead's score atomically, in this account, and notes why", async () => {
    h.temperature = 'act'
    await fresh()
    expect(h.leadWhere[0]).toMatchObject({ account_id: 'a1', contact_id: 'ct1' })
    expect(h.updates).toEqual([{ where: { id: 'L1', account_id: 'a1', score: 'warm' }, data: { score: 'Hot' } }])
    expect(h.activities[0].data).toMatchObject({ account_id: 'a1', lead_id: 'L1', user_id: null, title: 'AI set the score to Hot (Hot)' })
    expect(String(h.activities[0].data.description)).toContain('naale join cheyyan pattumo')
    expect(h.stageSaved[0]).toMatchObject({ applied: { lead_id: 'L1', score: 'Hot' } })
  })

  it('act: a score a person chose is left alone', async () => {
    h.temperature = 'act'
    h.lead = { id: 'L1', score: 'Cold' }
    await fresh()
    expect(h.updates).toEqual([])
    expect(h.activities).toEqual([])
  })

  it('act: if the score changed in between (count 0), nothing is noted or claimed', async () => {
    h.temperature = 'act'
    h.updateCount = 0
    await fresh()
    expect(h.activities).toEqual([])
    expect(h.stageSaved[0]).toMatchObject({ applied: null })
  })

  it("act: an account with its own score labels is never guessed at", async () => {
    h.temperature = 'act'
    h.options = [{ label: 'Priority' }, { label: 'Normal' }]
    await fresh()
    expect(h.updates).toEqual([])
  })
})

