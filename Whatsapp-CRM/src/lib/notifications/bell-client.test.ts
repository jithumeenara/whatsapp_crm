import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { SHARE_MS, makeSharedLoader } from './bell-client'

/**
 * Bug (seen live on ACSTI, 2026-11-29): three bells × two loads per page
 * change hit the bell route's 30/min limit while just moving between pages.
 */
describe('makeSharedLoader', () => {
  it('several bells at once make one request', async () => {
    let calls = 0
    let t = 1000
    const load = makeSharedLoader(async () => { calls++; return 1 }, () => t)
    await Promise.all([load(), load(), load()])
    t += 100
    await load()
    expect(calls).toBe(1)
  })
  it('after the share window, or when the bell is opened, it asks again', async () => {
    let calls = 0
    let t = 1000
    const load = makeSharedLoader(async () => { calls++; return 1 }, () => t)
    await load()
    t += SHARE_MS + 1
    await load()
    await load(true)
    expect(calls).toBe(3)
  })
  it('a failed request is not reused', async () => {
    let calls = 0
    const load = makeSharedLoader(async () => { calls++; if (calls === 1) throw new Error('x'); return 1 }, () => 0)
    await expect(load()).rejects.toThrow('x')
    await expect(load()).resolves.toBe(1)
    expect(calls).toBe(2)
  })
})

describe('the bell uses it', () => {
  it('notification-bell.tsx loads through the shared loader', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src/components/layout-v2/notification-bell.tsx'), 'utf8')
    expect(src).toContain('makeSharedLoader')
  })
})
