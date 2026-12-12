import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

/**
 * Every route that takes a file limits it per signed-in PERSON per MINUTE.
 * A limit keyed on the account lets one stuck page lock out the colleagues,
 * and a ten-minute window lets a script burst. The shared allowance is
 * RATE_LIMITS.upload (30 a minute, see src/lib/rate-limit.ts).
 *
 * Two routes are not covered by that rule on purpose:
 *  - business-profile/logo keeps its own, stricter 10 a minute per person;
 *  - email/webhook is the mail provider calling in (no signed-in person); it
 *    is limited per caller address and guarded by its secret in the URL.
 */

const API = path.join(process.cwd(), 'src', 'app', 'api')

function routes(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) routes(p, out)
    else if (e.name === 'route.ts') out.push(p)
  }
  return out
}

const rel = (f: string) => path.relative(API, f).split(path.sep).join('/')
const uploadRoutes = () => routes(API).filter((f) => fs.readFileSync(f, 'utf8').includes('formData()'))

describe('upload routes: per person, per minute', () => {
  it('every file route (but the two named above) uses RATE_LIMITS.upload keyed on the signed-in user', () => {
    const own = new Set(['business-profile/logo/route.ts', 'email/webhook/[secret]/route.ts'])
    const keyedOnUser = /checkRateLimit\(\s*`[^`]*\$\{[^}]*\buserId\b[^}]*\}[^`]*`\s*,\s*RATE_LIMITS\.upload\s*\)/
    const wrong = uploadRoutes()
      .filter((f) => !own.has(rel(f)))
      .filter((f) => !keyedOnUser.test(fs.readFileSync(f, 'utf8')))
      .map(rel)
    expect(wrong).toEqual([])
  }, 120_000)

  it('the logo route keeps its own limit per person and per minute', () => {
    const src = fs.readFileSync(path.join(API, 'business-profile/logo/route.ts'), 'utf8')
    expect(src).toMatch(/UPLOAD_LIMIT = \{ limit: \d+, windowMs: 60_000 \}/)
    expect(src).toMatch(/checkRateLimit\(`business-logo:\$\{ctx\.userId\}`, UPLOAD_LIMIT\)/)
  })
})
