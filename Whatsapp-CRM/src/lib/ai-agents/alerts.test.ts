import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Prisma } from '@prisma/client'

const h = vi.hoisted(() => ({
  profile: null as null | Record<string, unknown>,
  claims: new Set<string>(),
  created: [] as Array<Record<string, unknown>>,
  deleted: [] as Array<Record<string, unknown>>,
  updated: [] as Array<Record<string, unknown>>,
  dbDown: false,
  tgOn: true,
  tgCalls: [] as Array<{ scope: string; html: string; markup: unknown }>,
  tgReach: 1,
  aiConfig: { handoff_alert_enabled: true, handoff_alert_numbers: ['919847000001', '919847000002'], handoff_alert_template: null as string | null, handoff_alert_params: null },
  members: [] as Array<{ phone_normalized: string; last_inbound_at: Date | null }>,
  cta: [] as Array<Record<string, unknown>>,
  text: [] as Array<Record<string, unknown>>,
  staff: [] as Array<Record<string, unknown>>,
  staffResult: { sent: 1, failed: [] as Array<{ to: string; error: string }> },
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    aiAgentAlert: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        if (h.dbDown) throw new Error('relation does not exist')
        const k = `${data.account_id}:${data.dedupe_key}`
        if (h.claims.has(k)) throw new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' })
        h.claims.add(k)
        h.created.push(data)
        return { id: `id-${h.created.length}` }
      },
      deleteMany: async (a: Record<string, unknown>) => { h.deleted.push(a); return { count: 1 } },
      updateMany: async (a: Record<string, unknown>) => { h.updated.push(a); return { count: 1 } },
    },
    aiConfig: { findUnique: async () => h.aiConfig },
    adminChatMember: { findMany: async () => h.members },
  },
}))
vi.mock('./profile-store', () => ({ loadProfile: async () => h.profile }))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: async () => 'Asia/Kolkata' }))
vi.mock('@/lib/ai/telegram-alert-setting', () => ({ telegramAlertsOn: async () => h.tgOn }))
vi.mock('@/lib/ai/staff-telegram', () => ({
  sendTelegramStaffMessage: async (_a: string, render: (scope: string) => { html: string; replyMarkup?: unknown }) => {
    for (const scope of ['actions', 'reports']) {
      const p = render(scope)
      h.tgCalls.push({ scope, html: p.html, markup: p.replyMarkup })
    }
    return h.tgReach
  },
}))
vi.mock('@/lib/whatsapp/staff-alert', () => ({
  cleanNumbers: (raw: unknown) => (Array.isArray(raw) ? (raw as string[]) : []),
  sendStaffAlert: async (a: Record<string, unknown>) => { h.staff.push(a); return h.staffResult },
}))
vi.mock('@/lib/whatsapp/alert-fields', () => ({ mappingFor: () => null }))
vi.mock('@/lib/whatsapp/resolve-config', () => ({ resolveWhatsAppConfig: async () => ({ phone_number_id: 'PN', access_token: 'enc' }) }))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: () => 'TOKEN' }))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendCtaUrlButton: async (a: Record<string, unknown>) => { h.cta.push(a); return { messageId: 'm' } },
  sendTextMessage: async (a: Record<string, unknown>) => { h.text.push(a); return { messageId: 'm' } },
}))

import { alertLinks, sendAgentAlert, type AgentAlertInput } from './alerts'
import { DEFAULT_PROFILE } from './profile'

const LEAD = '11111111-2222-3333-4444-555555555555'
const input = (over: Partial<AgentAlertInput> = {}): AgentAlertInput => ({
  accountId: 'acc', agentKey: 'lead', kind: 'stuck', title: 'A lead is stuck', text: 'No reply for two days',
  leadId: LEAD, customerName: 'Anu', channel: 'whatsapp', now: new Date('2026-12-06T10:00:00Z'), ...over,
})

beforeEach(() => {
  process.env.NEXT_PUBLIC_APP_URL = 'https://crm.example.com/'
  h.profile = { ...DEFAULT_PROFILE, alerts_enabled: true }
  h.claims.clear(); h.created = []; h.deleted = []; h.updated = []; h.dbDown = false
  h.tgOn = true; h.tgCalls = []; h.tgReach = 1
  h.aiConfig = { handoff_alert_enabled: true, handoff_alert_numbers: ['919847000001', '919847000002'], handoff_alert_template: null, handoff_alert_params: null }
  h.members = []; h.cta = []; h.text = []; h.staff = []
  h.staffResult = { sent: 2, failed: [] }
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('sendAgentAlert: switches', () => {
  it('returns quietly when the agent has no profile or alerts are off', async () => {
    h.profile = null
    expect((await sendAgentAlert(input())).skipped).toBe('off')
    h.profile = { ...DEFAULT_PROFILE, alerts_enabled: false }
    expect((await sendAgentAlert(input())).skipped).toBe('off')
    expect(h.tgCalls).toHaveLength(0)
    expect(h.created).toHaveLength(0)
  })

  it('returns quietly when the kind was not picked', async () => {
    h.profile = { ...DEFAULT_PROFILE, alerts_enabled: true, alert_on: ['error'] }
    expect((await sendAgentAlert(input({ kind: 'stuck' }))).skipped).toBe('kind_not_selected')
    expect((await sendAgentAlert(input({ kind: 'error' }))).skipped).toBeNull()
  })

  it('does nothing when no channel is ticked', async () => {
    h.profile = { ...DEFAULT_PROFILE, alerts_enabled: true, alert_channels: [] }
    expect((await sendAgentAlert(input())).skipped).toBe('no_channels')
  })

  it('rejects an unknown agent or kind without sending', async () => {
    expect((await sendAgentAlert(input({ agentKey: 'nope' as never }))).skipped).toBe('bad_input')
    expect((await sendAgentAlert(input({ kind: 'boom' as never }))).skipped).toBe('bad_input')
  })

  it('sends only on the ticked channels', async () => {
    h.profile = { ...DEFAULT_PROFILE, alerts_enabled: true, alert_channels: ['telegram'] }
    const r = await sendAgentAlert(input())
    expect(r).toMatchObject({ telegram: 1, whatsapp: 0 })
    expect(h.cta).toHaveLength(0)
    expect(h.staff).toHaveLength(0)
    h.profile = { ...DEFAULT_PROFILE, alerts_enabled: true, alert_channels: ['whatsapp'] }
    h.tgCalls = []
    await sendAgentAlert(input({ leadId: '99999999-2222-3333-4444-555555555555' }))
    expect(h.tgCalls).toHaveLength(0)
  })
})

describe('sendAgentAlert: Telegram', () => {
  it('sends the formatted message with a button, and a member who may not see details gets no name', async () => {
    await sendAgentAlert(input({ customerName: '<b>x</b>*y*' }))
    const actions = h.tgCalls.find((c) => c.scope === 'actions')!
    const reports = h.tgCalls.find((c) => c.scope === 'reports')!
    expect(actions.html).toContain('Lead: &lt;b&gt;x&lt;/b&gt;*y*')
    expect(actions.html.startsWith('🟠 <b>Lead AI — stuck</b>')).toBe(true)
    expect(actions.markup).toEqual({ inline_keyboard: [[{ text: 'Open lead', url: `https://crm.example.com/leads/${LEAD}` }]] })
    expect(reports.html).not.toContain('Lead:')
    expect(reports.html).not.toContain('x&lt;/b')
  })

  it('stays off when "Alert staff on Telegram" is off, as the handover alert does', async () => {
    h.tgOn = false
    h.profile = { ...DEFAULT_PROFILE, alerts_enabled: true, alert_channels: ['telegram'] }
    const r = await sendAgentAlert(input())
    expect(r.telegram).toBe(0)
    expect(h.tgCalls).toHaveLength(0)
  })
})

describe('sendAgentAlert: WhatsApp', () => {
  it('stays off when handover alerts are off, and says so', async () => {
    h.aiConfig = { ...h.aiConfig, handoff_alert_enabled: false }
    h.profile = { ...DEFAULT_PROFILE, alerts_enabled: true, alert_channels: ['whatsapp'] }
    const r = await sendAgentAlert(input())
    expect(r.whatsapp).toBe(0)
    expect(r.notes.join(' ')).toMatch(/WhatsApp alerts are off/)
    expect(h.cta).toHaveLength(0)
    expect(h.staff).toHaveLength(0)
  })

  it('a number inside the 24-hour window gets the interactive message with one button', async () => {
    h.members = [{ phone_normalized: '919847000001', last_inbound_at: new Date('2026-12-06T08:00:00Z') }]
    const r = await sendAgentAlert(input({ kind: 'needs_advice' }))
    expect(h.cta).toHaveLength(1)
    expect(h.cta[0]).toMatchObject({ to: '919847000001', displayText: 'Open lead', url: `https://crm.example.com/leads/${LEAD}`, headerText: '🟡 Lead AI — needs your advice' })
    expect(String(h.cta[0].bodyText)).toContain('*A lead is stuck*')
    expect(String(h.cta[0].bodyText).length).toBeLessThanOrEqual(900)
    // the other number is outside the window: the handover alert's own path
    expect(h.staff).toHaveLength(1)
    expect(h.staff[0]).toMatchObject({ numbers: ['919847000002'], kind: 'handoff', label: 'agent-alert', template: null })
    expect(String(h.staff[0].text)).toContain('Agent settings: https://crm.example.com/settings?tab=ai-agents')
    expect(r.whatsapp).toBe(1 + 2)
  })

  it('a number outside the window uses the configured handover template, with no phone number in it', async () => {
    h.aiConfig = { ...h.aiConfig, handoff_alert_template: 'handover_alert' }
    await sendAgentAlert(input())
    expect(h.cta).toHaveLength(0)
    expect(h.staff[0]).toMatchObject({ template: 'handover_alert', numbers: ['919847000001', '919847000002'] })
    expect(h.staff[0].templateParams).toEqual(['Anu', '-', 'A lead is stuck', 'No reply for two days'])
    expect(JSON.stringify(h.staff[0])).not.toMatch(/9198470000(?!0[12])/)
  })

  it('a window older than 24 hours counts as outside', async () => {
    h.members = [{ phone_normalized: '919847000001', last_inbound_at: new Date('2026-12-05T09:00:00Z') }]
    await sendAgentAlert(input())
    expect(h.cta).toHaveLength(0)
  })

  it('reports a failure in plain words and keeps going', async () => {
    h.staffResult = { sent: 0, failed: [{ to: '919847000001', error: 'Template is not approved' }] }
    const r = await sendAgentAlert(input({ kind: 'error' }))
    expect(r.notes.join(' ')).toMatch(/Template is not approved/)
  })
})

describe('sendAgentAlert: once per agent, kind and lead per day', () => {
  it('a second alert for the same lead the same day is not sent', async () => {
    expect((await sendAgentAlert(input())).skipped).toBeNull()
    const again = await sendAgentAlert(input())
    expect(again.skipped).toBe('already_alerted')
    expect(h.tgCalls).toHaveLength(2) // the first call only (two scopes rendered)
    expect(h.created[0].dedupe_key).toBe(`lead:stuck:${LEAD}:2026-12-06`)
  })

  it('another lead, another kind, or another day is allowed', async () => {
    await sendAgentAlert(input())
    expect((await sendAgentAlert(input({ leadId: '99999999-2222-3333-4444-555555555555' }))).skipped).toBeNull()
    expect((await sendAgentAlert(input({ kind: 'error' }))).skipped).toBeNull()
    expect((await sendAgentAlert(input({ now: new Date('2026-12-07T10:00:00Z') }))).skipped).toBeNull()
  })

  it('the day is the business day, not the server day', async () => {
    // 20:00 UTC on 6 Dec is 01:30 on 7 Dec in Kolkata
    await sendAgentAlert(input({ now: new Date('2026-12-06T20:00:00Z') }))
    expect(h.created[0].dedupe_key).toBe(`lead:stuck:${LEAD}:2026-12-07`)
  })

  it('frees the slot when nothing was delivered, so a later sweep can try again', async () => {
    h.tgReach = 0
    h.profile = { ...DEFAULT_PROFILE, alerts_enabled: true, alert_channels: ['telegram'] }
    await sendAgentAlert(input())
    expect(h.deleted[0]).toMatchObject({ where: { id: 'id-1', account_id: 'acc' } })
    expect(h.updated).toHaveLength(0)
  })

  it('records how many were reached', async () => {
    await sendAgentAlert(input())
    expect(h.updated[0]).toMatchObject({ where: { id: 'id-1', account_id: 'acc' }, data: { delivered: 3 } })
  })

  it('a test alert ignores the switch and the daily limit', async () => {
    h.profile = { ...DEFAULT_PROFILE, alerts_enabled: false }
    expect((await sendAgentAlert(input({ test: true, leadId: null }))).skipped).toBeNull()
    expect((await sendAgentAlert(input({ test: true, leadId: null }))).skipped).toBeNull()
    expect(h.created).toHaveLength(0)
    const t = h.tgCalls.find((c) => c.scope === 'actions')!
    expect(t.html).toContain('(test)')
  })
})

describe('sendAgentAlert: never throws', () => {
  it('survives the profile lookup failing', async () => {
    h.profile = new Proxy({}, { get() { throw new Error('db down') } }) as never
    const r = await sendAgentAlert(input())
    expect(r.skipped).toBe('error')
  })

  it('still alerts (once per process) when the table is missing', async () => {
    h.dbDown = true
    expect((await sendAgentAlert(input())).skipped).toBeNull()
    expect((await sendAgentAlert(input())).skipped).toBe('already_alerted')
  })
})

describe('alertLinks', () => {
  it('builds links from the configured address only, for real ids only', () => {
    expect(alertLinks({ leadId: LEAD, conversationId: '1234abcd-0000-0000-0000-000000000000' })).toEqual({
      leadUrl: `https://crm.example.com/leads/${LEAD}`,
      chatUrl: 'https://crm.example.com/inbox?c=1234abcd-0000-0000-0000-000000000000',
      settingsUrl: 'https://crm.example.com/settings?tab=ai-agents',
    })
    expect(alertLinks({ leadId: '../../etc', conversationId: '<x>' })).toMatchObject({ leadUrl: null, chatUrl: null })
  })

  it('has no links without a configured address', () => {
    delete process.env.NEXT_PUBLIC_APP_URL
    delete process.env.NEXTAUTH_URL
    expect(alertLinks({ leadId: LEAD })).toEqual({ leadUrl: null, chatUrl: null, settingsUrl: null })
  })
})
