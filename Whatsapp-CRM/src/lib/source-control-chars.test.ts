import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Found by the attack pass on 2026-12-14: two regexes were written through a
 * shell heredoc that turned each `\b` into a real BACKSPACE byte (0x08).
 * They looked right in an editor and could never match:
 *  - the WhatsApp webhook's "WA-XXXXXX" check, so the Instagram/Facebook →
 *    WhatsApp bridge code was never used (since 24b36efd);
 *  - Gemini's "503 / 500 is temporary" check, so a plain 503 never fell over
 *    to the fallback provider (since 8ffcf38d).
 * The regexes are rebuilt here from the source itself, so the test sees what
 * runs.
 */
const root = process.cwd()
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8')

/** The regex literal on the first line containing `marker`, as it runs. */
function regexOnLine(file: string, marker: string): RegExp {
  const line = read(file).split('\n').find((l) => l.includes(marker))
  if (!line) throw new Error(`${marker} not found in ${file}`)
  const m = /\/(.+?)\/([gimsuy]*)\.test\(/.exec(line)
  if (!m) throw new Error(`no regex literal on the ${marker} line of ${file}`)
  return new RegExp(m[1], m[2])
}

describe('regexes that must match what they look like', () => {
  it('the WhatsApp webhook sees a bridge code in "My code: WA-ABC234"', () => {
    const re = regexOnLine('src/app/api/whatsapp/webhook/route.ts', 'WA-[A-Z2-9]{6}')
    expect(re.test('My code: WA-ABC234')).toBe(true)
    expect(re.test('My code: XWA-ABC234')).toBe(false)
  })

  it('Gemini treats an error that only says "got status 503" as temporary', () => {
    const re = regexOnLine('src/lib/ai/providers/gemini.ts', '(503|500)')
    expect(re.test('got status 503')).toBe(true)
    expect(re.test('[500 Internal]')).toBe(true)
    expect(re.test('order 5030 failed')).toBe(false)
  })
})

describe('no control characters hidden in source files', () => {
  function walk(dir: string, out: string[] = []): string[] {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p, out)
      else if (/\.(ts|tsx|js|mjs|cjs|css)$/.test(e.name)) out.push(p)
    }
    return out
  }

  it('no BACKSPACE (0x08) byte anywhere in src', () => {
    const bad = walk(path.join(root, 'src'))
      .filter((f) => fs.readFileSync(f).includes(0x08))
      .map((f) => path.relative(root, f).replace(/\\/g, '/'))
    expect(bad).toEqual([])
  }, 180_000) // reads every source file (~2,600); 62–87 s seen under a full-suite load on Windows (owner OK'd 180 s, 2026-12-19)
})
