/* eslint-disable @typescript-eslint/no-explicit-any -- loose mock bodies in a test */
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Step 1c review A7: the lead owner's own alert ("a customer needs a person")
 * must not depend on, or hold up, the owner-list alert.
 *  - The owner's "which reasons" filter is about the owner list; the agent whose
 *    lead it is always hears when a customer wants a person.
 *  - A slow or failing agent alert does not delay or break the owner-list alerts.
 * And it is told whether the owner list will message on Telegram, so a person on
 * both lists is not messaged twice (A3a).
 */
const h = vi.hoisted(() => ({
  reasons: [] as string[],
  tgCalls: 0,
  agentCalls: [] as any[],
  agentMode: 'ok' as 'ok' | 'hang' | 'reject',
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    aiConfig: {
      findUnique: async () => ({ handoff_alert_enabled: false, handoff_alert_numbers: [], handoff_alert_template: null, handoff_alert_reasons: h.reasons, handoff_alert_params: null }),
    },
  },
}))
vi.mock('./staff-telegram', () => ({ sendTelegramStaffAlert: async () => { h.tgCalls++; return 1 } }))
vi.mock('./telegram-alert-setting', () => ({ telegramAlertsOn: async () => true }))
vi.mock('@/lib/notifications/member-handoff', () => ({
  notifyLeadOwnerOfHandover: (a: any) => {
    h.agentCalls.push(a)
    if (h.agentMode === 'hang') return new Promise(() => {})
    if (h.agentMode === 'reject') return Promise.reject(new Error('boom'))
    return Promise.resolve()
  },
}))

import { sendHandoffAlert } from './handoff-alert'

let n = 0
const input = () => ({ accountId: 'acc', conversationId: `c${++n}`, reason: 'low_confidence', customerMessage: 'fees?', contact: { name: 'Anu', phone: '919800000000' } })
const within = <T,>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), ms))])

beforeEach(() => {
  h.reasons = []
  h.tgCalls = 0
  h.agentCalls = []
  h.agentMode = 'ok'
})

describe('the lead owner alert next to the owner list', () => {
  it('the owner reason filter does not silence the agent whose lead it is', async () => {
    h.reasons = ['safety'] // the owner list only wants "safety"; this handover is low_confidence
    const r = await sendHandoffAlert(input())
    expect(r.skipped).toBe('reason_filtered')
    expect(h.tgCalls).toBe(0)
    await vi.waitFor(() => expect(h.agentCalls).toHaveLength(1)) // started on its own, not waited for
    expect(h.agentCalls).toHaveLength(1)
    // the owner list will not message anybody for this reason, so nobody is "already told"
    expect(h.agentCalls[0].ownerListTelegram).toBe(false)
  })

  it('a handover the owner list also gets says so, so a person on both lists is not messaged twice', async () => {
    await sendHandoffAlert(input())
    await vi.waitFor(() => expect(h.agentCalls).toHaveLength(1))
    expect(h.agentCalls[0].ownerListTelegram).toBe(true)
  })

  it('an agent alert that never finishes does not hold up the owner-list alert', async () => {
    h.agentMode = 'hang'
    const r = await within(sendHandoffAlert(input()), 1500)
    expect(r).not.toBe('timeout')
    expect(h.tgCalls).toBe(1)
  })

  it('an agent alert that fails does not break the owner-list alert', async () => {
    h.agentMode = 'reject'
    const r = await sendHandoffAlert(input())
    expect(h.tgCalls).toBe(1)
    expect((r as any).telegram).toBe(1)
  })
})
