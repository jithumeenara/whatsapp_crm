import { beforeEach, describe, expect, it, vi } from 'vitest'

// Every handover now alerts, so the alert must go once per conversation per
// exchange (a customer writing ten times to a stuck assistant pages the
// team once), and every outcome — sent or not, and why — is recorded.

const h = vi.hoisted(() => ({
  alreadySent: false,
  inserted: [] as string[],
  telegram: 0,
  config: { handoff_alert_enabled: true, handoff_alert_numbers: [] as string[], handoff_alert_template: null, handoff_alert_reasons: [], handoff_alert_params: null },
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    aiConfig: { findUnique: async () => h.config },
    message: { findFirst: async () => null },
    $queryRaw: async () => (h.alreadySent ? [{ id: 'a1' }] : []),
    $executeRaw: async (sql: { values: unknown[] }) => { h.inserted.push(String(sql.values[4])); return 1 },
  },
}))
vi.mock('./staff-telegram', () => ({ sendTelegramStaffAlert: async () => h.telegram }))
vi.mock('./telegram-alert-setting', () => ({ telegramAlertsOn: async () => true }))

import { sendHandoffAlert, describeOutcome, reasonText } from './handoff-alert'

const INPUT = { accountId: 'acc', conversationId: 'c1', reason: 'generation_failed', customerMessage: 'fees?', contact: { name: 'Anu', phone: '919800000000' } }

beforeEach(() => {
  h.alreadySent = false
  h.inserted = []
  h.telegram = 0
  h.config = { ...h.config, handoff_alert_enabled: true, handoff_alert_numbers: [] }
})

describe('handover alert, once per exchange', () => {
  it('is not sent again when the team was already alerted in this exchange', async () => {
    h.alreadySent = true
    h.telegram = 1
    const r = await sendHandoffAlert(INPUT)
    expect(r.skipped).toBe('already_alerted')
    expect(r.telegram ?? 0).toBe(0)
  })

  it('records why nothing was sent, in plain words', async () => {
    const r = await sendHandoffAlert(INPUT)
    expect(r.skipped).toBe('no_numbers')
    expect(h.inserted[0]).toBe('Not sent: no WhatsApp alert numbers set; nobody reachable on Telegram.')
  })

  it('records a delivered alert', async () => {
    h.telegram = 2
    await sendHandoffAlert(INPUT)
    expect(h.inserted[0]).toBe('Sent to 2 on Telegram.')
  })
})

describe('alert wording', () => {
  it('says the reason plainly', () => {
    expect(reasonText('generation_failed')).toBe('AI could not write a reply (generation failed)')
    expect(reasonText('something_new')).toBe('something new')
  })

  it('names the WhatsApp failure', () => {
    expect(describeOutcome({ sent: 0, failed: [{ to: '91', error: 'Template "x" is not approved' }], skipped: null, telegram: 0 }))
      .toBe('Not sent: WhatsApp failed: Template "x" is not approved; nobody reachable on Telegram.')
    expect(describeOutcome({ sent: 0, failed: [], skipped: 'disabled', telegram: 0 }))
      .toBe('Not sent: WhatsApp alerts are off; nobody reachable on Telegram.')
  })
})
