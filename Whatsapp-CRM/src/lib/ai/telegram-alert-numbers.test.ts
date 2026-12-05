import { beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

/**
 * Owner's request (2026-11-29): Telegram handover alerts must go to the
 * numbers set in Settings → AI, and only to them. A number counts only
 * after that person opens the one-time link and shares their own contact
 * with the same number.
 */

const h = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>>, sql: [] as string[] }))
vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: async (q: { strings?: string[]; sql?: string }) => {
      const text = q.sql ?? (q.strings ?? []).join('?')
      h.sql.push(text)
      if (text.startsWith('UPDATE telegram_alert_numbers SET telegram_user_id')) return h.rows.filter((r) => r.match === 'code')
      if (text.includes('verified_at IS NULL') && text.startsWith('SELECT')) return h.rows.filter((r) => r.match === 'pending')
      return []
    },
    $executeRaw: async (q: { strings?: string[]; sql?: string }) => { h.sql.push(q.sql ?? (q.strings ?? []).join('?')); return 1 },
  },
}))

import { cleanAlertPhone, handleAlertEnrolment, isAlertStartPayload, samePhone } from './telegram-alert-numbers'

beforeEach(() => { h.rows = []; h.sql = [] })

const base = { accountId: 'acc', fromId: '111', chatId: '111', startPayload: null as string | null, contact: null as null | { phone: string; ownNumber: boolean } }

describe('numbers', () => {
  it('cleans what the owner typed', () => {
    expect(cleanAlertPhone('+91 98765 43210')).toBe('919876543210')
    expect(cleanAlertPhone('123')).toBeNull()
    expect(cleanAlertPhone(42)).toBeNull()
  })
  it('matches with or without country code, never a different number', () => {
    expect(samePhone('9876543210', '+919876543210')).toBe(true)
    expect(samePhone('919876543210', '919876543210')).toBe(true)
    expect(samePhone('9876543210', '+919876543211')).toBe(false)
    // Review: 8–9 typed digits must not match any number that merely ends in them.
    expect(samePhone('76543210', '+449876543210')).toBe(false)
    expect(samePhone('76543210', '76543210')).toBe(true)
  })
  it('only its own start payloads are recognised', () => {
    expect(isAlertStartPayload('al' + 'a'.repeat(24))).toBe(true)
    expect(isAlertStartPayload('d' + 'a'.repeat(52))).toBe(false)
    expect(isAlertStartPayload('al<script>')).toBe(false)
  })
})

describe('linking a number', () => {
  it('a valid link asks the person to share their own number', async () => {
    h.rows = [{ id: 'n1', name: 'Anu', match: 'code' }]
    const r = await handleAlertEnrolment({ ...base, startPayload: 'al' + 'x'.repeat(24) })
    expect(r?.askContact).toBe(true)
  })
  it('an expired or used link links nothing', async () => {
    const r = await handleAlertEnrolment({ ...base, startPayload: 'al' + 'x'.repeat(24) })
    expect(r?.text).toMatch(/expired|already used/)
  })
  it('the matching own number verifies it', async () => {
    h.rows = [{ id: 'n1', phone: '9876543210', match: 'pending' }]
    const r = await handleAlertEnrolment({ ...base, contact: { phone: '+919876543210', ownNumber: true } })
    expect(r?.text).toMatch(/Linked/)
    expect(h.sql.some((s) => s.includes('SET verified_at = now()'))).toBe(true)
  })
  it('a different number, or someone else\'s contact, is refused', async () => {
    h.rows = [{ id: 'n1', phone: '9876543210', match: 'pending' }]
    expect((await handleAlertEnrolment({ ...base, contact: { phone: '+919999999999', ownNumber: true } }))?.text).toMatch(/does not match/)
    expect((await handleAlertEnrolment({ ...base, contact: { phone: '+919876543210', ownNumber: false } }))?.text).toMatch(/your own number/)
    expect(h.sql.some((s) => s.includes('SET verified_at = now()'))).toBe(false)
  })
  it('an ordinary message is not taken', async () => {
    expect(await handleAlertEnrolment({ ...base })).toBeNull()
  })
})

describe('wired in', () => {
  it('the Telegram inbound handles enrolment before Admin Chat, and alerts go only to verified numbers when set', () => {
    const inbound = fs.readFileSync(path.join(process.cwd(), 'src/lib/telegram/inbound.ts'), 'utf8')
    expect(inbound.indexOf('handleAlertEnrolment(')).toBeGreaterThan(-1)
    expect(inbound.indexOf('handleAlertEnrolment(')).toBeLessThan(inbound.indexOf('handleAdminChatInbound({'))
    const send = fs.readFileSync(path.join(process.cwd(), 'src/lib/ai/staff-telegram.ts'), 'utf8')
    expect(send).toContain('verifiedAlertChats(')
  })
})
