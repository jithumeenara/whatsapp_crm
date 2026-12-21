/* eslint-disable @typescript-eslint/no-explicit-any -- loose mock bodies in a test */
import fs from 'node:fs'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// S7b: an emergency is answered in code with the business's number before
// the model, on both AI paths; it is never dropped by the alert filter.

const h = vi.hoisted(() => ({
  settings: { enabled: true, line: '0484 222 3333' } as unknown,
  reads: 0,
  reasons: ['low_confidence'] as string[],
  tgCalls: 0,
  /** Earlier alerts in this exchange, by reason. */
  priorAlerts: [] as string[],
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: async (q: { strings?: readonly string[] }) => {
      const sql = (q.strings ?? []).join('?')
      if (sql.includes('emergency_settings')) {
        h.reads++
        return [{ emergency_settings: h.settings }]
      }
      if (sql.includes('FROM handoff_alerts')) {
        const onlyEmergency = sql.includes("reason = 'emergency'")
        return h.priorAlerts.filter((r) => !onlyEmergency || r === 'emergency').map((r) => ({ id: r }))
      }
      return []
    },
    $executeRaw: async () => 1,
    message: { findFirst: async () => null },
    aiConfig: {
      findUnique: async () => ({ handoff_alert_enabled: false, handoff_alert_numbers: [], handoff_alert_template: null, handoff_alert_reasons: h.reasons, handoff_alert_params: null }),
    },
  },
}))
vi.mock('./staff-telegram', () => ({ sendTelegramStaffAlert: async () => { h.tgCalls++; return 1 } }))
vi.mock('./telegram-alert-setting', () => ({ telegramAlertsOn: async () => true }))
vi.mock('@/lib/notifications/member-handoff', () => ({ notifyLeadOwnerOfHandover: async () => {} }))

beforeEach(() => {
  vi.resetModules()
  h.settings = { enabled: true, line: '0484 222 3333' }
  h.reads = 0
  h.reasons = ['low_confidence']
  h.tgCalls = 0
  h.priorAlerts = []
})

describe('emergencyFor', () => {
  it('on: the emergency number and a reason for staff', async () => {
    const { emergencyFor } = await import('./emergency-store')
    expect(await emergencyFor('a1', 'achanu nenju vedana')).toEqual({
      reason: 'Possible medical emergency (chest pain) — the customer was given the emergency number.',
      customerMessage: 'This sounds urgent. Please call 0484 222 3333 right away, or go to the nearest emergency department. Our team has been alerted.',
    })
  })

  it('off, or no number: nothing happens', async () => {
    h.settings = { enabled: false, line: '0484 222 3333' }
    expect(await (await import('./emergency-store')).emergencyFor('a1', 'chest pain')).toBeNull()
    vi.resetModules()
    h.settings = { enabled: true, line: '' }
    expect(await (await import('./emergency-store')).emergencyFor('a2', 'chest pain')).toBeNull()
  })

  it('an ordinary message does not even read the settings', async () => {
    expect(await (await import('./emergency-store')).emergencyFor('a1', 'OP timings?')).toBeNull()
    expect(h.reads).toBe(0)
  })
})

describe('the alert', () => {
  it('a reason filter never silences an emergency', async () => {
    const { sendHandoffAlert } = await import('./handoff-alert')
    const contact = { name: 'Anu', phone: '919800000000' }
    expect((await sendHandoffAlert({ accountId: 'acc', conversationId: 'c-low', reason: 'safety', customerMessage: 'x', contact } as any)).skipped).toBe('reason_filtered')
    const r = await sendHandoffAlert({ accountId: 'acc', conversationId: 'c-em', reason: 'emergency', customerMessage: 'chest pain', contact } as any)
    expect(r.skipped).not.toBe('reason_filtered')
    expect(h.tgCalls).toBe(1)
  })

  it('an earlier ordinary alert does not stop an emergency alert; an earlier emergency one does', async () => {
    h.reasons = []
    const { sendHandoffAlert } = await import('./handoff-alert')
    const contact = { name: 'Anu', phone: '919800000000' }
    h.priorAlerts = ['low_confidence']
    expect((await sendHandoffAlert({ accountId: 'acc', conversationId: 'c-1', reason: 'low_confidence', customerMessage: 'x', contact } as any)).skipped).toBe('already_alerted')
    expect((await sendHandoffAlert({ accountId: 'acc', conversationId: 'c-2', reason: 'emergency', customerMessage: 'chest pain', contact } as any)).skipped).not.toBe('already_alerted')
    h.priorAlerts = ['emergency']
    expect((await sendHandoffAlert({ accountId: 'acc', conversationId: 'c-3', reason: 'emergency', customerMessage: 'chest pain', contact } as any)).skipped).toBe('already_alerted')
  })
})

describe('wiring', () => {
  const read = (p: string) => fs.readFileSync(p, 'utf8')
  it('the assistant checks before the safety guard and the model', () => {
    const src = read('src/lib/ai/customer-pipeline.ts')
    expect(src).toMatch(/const emergency = await emergencyFor\(args\.accountId, args\.customerMessage\)/)
    expect(src).toMatch(/const safety = emergency \?\? checkSafetyGuard\(args\.customerMessage\)/)
    expect(read('src/lib/ai/auto-reply.ts')).toMatch(/alertReason: turn\.decision\.safety\?\.emergency \? 'emergency' : reason/)
  })

  it('the chatbot AI step does the same, and its alert says emergency', () => {
    // It runs the assistant's turn (rebuild phase 1), which checks first;
    // the step itself checks before the budget so the budget never stops it.
    const src = read('src/lib/flows/engine.ts')
    expect(src).toMatch(/m\.emergencyFor\(run\.account_id, lastUserMessage\)/)
    expect(src).toMatch(/emergency \? "ai_reply_emergency" : "ai_reply_safety_guard"/)
    expect(src).toMatch(/const emergency = Boolean\(decision\.safety\.emergency\)/)
    expect(src.indexOf('const emergencyNow')).toBeLessThan(src.indexOf('(await aiBudgetState(run.account_id)).over'))
    expect(src).toMatch(/if \(!emergencyNow && !checkSafetyGuard\(lastUserMessage\) && \(await aiBudgetState\(run\.account_id\)\)\.over\)/)
    expect(read('src/lib/ai/handover-alert-send.ts')).toMatch(/ai_reply_emergency: 'emergency'/)
  })
})
