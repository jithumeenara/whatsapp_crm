import { describe, expect, it } from 'vitest'
import { telegramTestMessage } from './telegram-test-outcome'

/**
 * Bug (ACSTI, 2026-12-07): "Send test alert" said only "nobody is reachable
 * on Telegram" — the added number (JITHU L R) had never finished linking, so
 * alerts fell back to Admin Chat, whose one admin was outside their hours.
 * The owner could not tell what to do. The result must name the cause.
 */
const waiting = { id: '1', name: 'JITHU L R', phone: '918590551176', verified: false, pending: true }
const expired = { ...waiting, id: '2', name: 'Front desk', pending: false }
const linked = { ...waiting, id: '3', name: 'Manager', verified: true, pending: false }

describe('telegramTestMessage', () => {
  it('sent: says how many', () => {
    expect(telegramTestMessage({ sent: 1, numbers: [linked], botConnected: true })).toMatch(/sent to 1/i)
  })

  it('no bot: says connect the bot first', () => {
    expect(telegramTestMessage({ sent: 0, numbers: [waiting], botConnected: false })).toMatch(/connect a telegram bot/i)
  })

  it('a number still waiting: names it and says how to finish linking', () => {
    const m = telegramTestMessage({ sent: 0, numbers: [waiting], botConnected: true })
    expect(m).toContain('JITHU L R')
    expect(m).toMatch(/not linked yet/i)
    expect(m).toMatch(/Start/)
    expect(m).toMatch(/share/i)
  })

  it('an expired link: says to make a new link', () => {
    expect(telegramTestMessage({ sent: 0, numbers: [expired], botConnected: true })).toMatch(/Front desk.*expired.*New link/i)
  })

  it('no numbers at all: points at adding one', () => {
    expect(telegramTestMessage({ sent: 0, numbers: [], botConnected: true })).toMatch(/add a telegram number/i)
  })
})
