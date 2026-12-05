import { describe, expect, it } from 'vitest'
import {
  dueSlot,
  normalizeTimeBasedConfig,
  parseCron,
  validateTimeBasedConfig,
  type TimeBasedConfig,
} from './time-based-config'

const TAG = '11111111-1111-4111-8111-111111111111'
const daily = (time: string): TimeBasedConfig => ({ schedule: { kind: 'daily', time }, audience: { kind: 'none' } })

describe('time-based config', () => {
  it('reads a legacy HH:mm string as daily', () => {
    expect(normalizeTimeBasedConfig({ schedule: '09:30' })).toEqual(daily('09:30'))
  })
  it('reads a legacy cron string', () => {
    expect(normalizeTimeBasedConfig({ schedule: '0  9 * * 1' })?.schedule).toEqual({ kind: 'cron', expr: '0 9 * * 1' })
  })
  it('rejects junk and empty schedules', () => {
    expect(normalizeTimeBasedConfig({ schedule: 'soon' })).toBeNull()
    expect(normalizeTimeBasedConfig({})).toBeNull()
    expect(validateTimeBasedConfig({ schedule: '' })).toHaveLength(1)
    expect(validateTimeBasedConfig({ schedule: '25:00' })).toHaveLength(1)
  })
  it('validates weekly days and times', () => {
    expect(validateTimeBasedConfig({ schedule: { kind: 'weekly', days: [1, 3], time: '08:00' } })).toEqual([])
    expect(validateTimeBasedConfig({ schedule: { kind: 'weekly', days: [], time: '08:00' } })[0].path).toBe(
      'trigger_config.schedule.days',
    )
    expect(validateTimeBasedConfig({ schedule: { kind: 'weekly', days: [7], time: '08:00' } })).toHaveLength(1)
  })
  it('validates cron lines', () => {
    expect(parseCron('*/15 9-17 * * 1-5')).not.toBeNull()
    expect(parseCron('0 9 * *')).toBeNull()
    expect(parseCron('60 9 * * *')).toBeNull()
    expect(parseCron('0 9 * * 1-9')).toBeNull()
    expect(validateTimeBasedConfig({ schedule: { kind: 'cron', expr: 'x' } })[0].path).toBe(
      'trigger_config.schedule.expr',
    )
  })
  it('validates the tag audience', () => {
    const schedule = { kind: 'daily', time: '09:00' }
    expect(validateTimeBasedConfig({ schedule, audience: { kind: 'tag', tag_id: TAG } })).toEqual([])
    expect(validateTimeBasedConfig({ schedule, audience: { kind: 'tag', tag_id: 'nope' } })).toHaveLength(1)
    expect(validateTimeBasedConfig({ schedule, audience: { kind: 'all' } })).toHaveLength(1)
  })
})

describe('dueSlot', () => {
  it('daily in Asia/Kolkata: 09:00 IST is 03:30 UTC', () => {
    const slot = dueSlot(daily('09:00'), new Date('2026-12-05T03:31:20Z'), 'Asia/Kolkata')
    expect(slot?.toISOString()).toBe('2026-12-05T03:30:00.000Z')
    expect(dueSlot(daily('09:00'), new Date('2026-12-05T03:29:59Z'), 'Asia/Kolkata')).toBeNull()
    expect(dueSlot(daily('09:00'), new Date('2026-12-05T03:40:00Z'), 'Asia/Kolkata')).toBeNull()
  })
  it('daily in UTC', () => {
    expect(dueSlot(daily('09:00'), new Date('2026-12-05T09:00:05Z'), 'UTC')?.toISOString()).toBe(
      '2026-12-05T09:00:00.000Z',
    )
    expect(dueSlot(daily('09:00'), new Date('2026-12-05T03:30:00Z'), 'UTC')).toBeNull()
  })
  it('catches a slot just missed (restart) but returns the same instant', () => {
    const a = dueSlot(daily('09:00'), new Date('2026-12-05T09:03:00Z'), 'UTC')
    const b = dueSlot(daily('09:00'), new Date('2026-12-05T09:00:00Z'), 'UTC')
    expect(a?.getTime()).toBe(b?.getTime())
  })
  it('weekly respects the local weekday across the day boundary', () => {
    // Saturday 2026-12-05 22:00 UTC is Sunday 03:30 in Kolkata.
    const sunday: TimeBasedConfig = {
      schedule: { kind: 'weekly', days: [0], time: '03:30' },
      audience: { kind: 'none' },
    }
    expect(dueSlot(sunday, new Date('2026-12-05T22:00:30Z'), 'Asia/Kolkata')?.toISOString()).toBe(
      '2026-12-05T22:00:00.000Z',
    )
    expect(dueSlot(sunday, new Date('2026-12-05T22:00:30Z'), 'UTC')).toBeNull()
    const saturday: TimeBasedConfig = {
      schedule: { kind: 'weekly', days: [6], time: '22:00' },
      audience: { kind: 'none' },
    }
    expect(dueSlot(saturday, new Date('2026-12-05T22:00:30Z'), 'UTC')).not.toBeNull()
    expect(dueSlot(saturday, new Date('2026-12-05T22:00:30Z'), 'Asia/Kolkata')).toBeNull()
  })
  it('cron: weekdays at 09:00 and every 15 minutes', () => {
    const wk: TimeBasedConfig = { schedule: { kind: 'cron', expr: '0 9 * * 1-5' }, audience: { kind: 'none' } }
    expect(dueSlot(wk, new Date('2026-12-04T09:00:10Z'), 'UTC')).not.toBeNull() // Friday
    expect(dueSlot(wk, new Date('2026-12-05T09:00:10Z'), 'UTC')).toBeNull() // Saturday
    const q: TimeBasedConfig = { schedule: { kind: 'cron', expr: '*/15 * * * *' }, audience: { kind: 'none' } }
    expect(dueSlot(q, new Date('2026-12-05T10:31:00Z'), 'UTC')?.toISOString()).toBe('2026-12-05T10:30:00.000Z')
  })
  it('cron at local midnight in Kolkata', () => {
    const c: TimeBasedConfig = { schedule: { kind: 'cron', expr: '0 0 * * *' }, audience: { kind: 'none' } }
    expect(dueSlot(c, new Date('2026-12-04T18:30:20Z'), 'Asia/Kolkata')?.toISOString()).toBe(
      '2026-12-04T18:30:00.000Z',
    )
  })
})

describe('review fixes', () => {
  it('a tag audience may run at most once an hour', async () => {
    const { validateTimeBasedConfig, firesMoreThanHourly } = await import('./time-based-config')
    const tag = { kind: 'tag', tag_id: '11111111-2222-4333-8444-555555555555' }
    expect(validateTimeBasedConfig({ schedule: { kind: 'cron', expr: '* * * * *' }, audience: tag }).map((e) => e.path)).toContain('trigger_config.schedule')
    expect(validateTimeBasedConfig({ schedule: { kind: 'cron', expr: '*/5 9 * * *' }, audience: tag })).not.toEqual([])
    expect(validateTimeBasedConfig({ schedule: { kind: 'cron', expr: '0 9 * * *' }, audience: tag })).toEqual([])
    expect(validateTimeBasedConfig({ schedule: { kind: 'cron', expr: '* * * * *' }, audience: { kind: 'none' } })).toEqual([])
    expect(firesMoreThanHourly('09:30')).toBe(false)
  })
  it('an over-long cron line is refused', async () => {
    const { validateTimeBasedConfig } = await import('./time-based-config')
    expect(validateTimeBasedConfig({ schedule: { kind: 'cron', expr: '1,'.repeat(80) + '1 * * * *' } })).not.toEqual([])
  })
  it('"*/2" in the day field counts as unrestricted (Vixie cron AND rule)', async () => {
    const { parseCron } = await import('./time-based-config')
    const c = parseCron('0 9 */2 * 1')!
    expect(c.domStar).toBe(true)
  })
})
