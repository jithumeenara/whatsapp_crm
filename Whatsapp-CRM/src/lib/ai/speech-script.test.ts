import fs from 'node:fs'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Human-like AI plan, part 4 (owner, 2026-12-12): a voice reply in Manglish
 * (Malayalam written in English letters) was read by the English voice, with
 * an English accent — "fees ethra aanu" sounded foreign to a Malayali. It is
 * written in Malayalam script first, so the Malayalam voice reads it. Any
 * failure keeps the original text: a voice reply is never lost to this.
 */

const generateContent = vi.fn()
vi.mock('@/lib/ai/genai', () => ({
  GoogleGenerativeAI: class {
    getGenerativeModel() {
      return { generateContent }
    }
  },
}))
vi.mock('./usage', () => ({ recordAiUsage: vi.fn(), tokensFromGemini: () => undefined }))

const { needsMalayalamScript, toMalayalamScript } = await import('./speech-script')
const reply = (t: string) => ({ response: { text: () => t, usageMetadata: {} } })

beforeEach(() => generateContent.mockReset())

describe('which replies are rewritten', () => {
  it('Manglish is', () => {
    expect(needsMalayalamScript('Course fees ethra aanu ennu ariyamo? Njan parayam.')).toBe(true)
  })
  it.each([
    'The course fee is Rs 5000.',
    'കോഴ്സ് ഫീസ് 5000 രൂപയാണ്.',
    'ok',
  ])('English, Malayalam script and short words are not: %s', (t) => {
    expect(needsMalayalamScript(t)).toBe(false)
  })
})

describe('the rewrite', () => {
  it('returns the Malayalam-script text', async () => {
    generateContent.mockResolvedValueOnce(reply('കോഴ്സ് ഫീസ് എത്രയാണെന്ന് അറിയാമോ? ഞാൻ പറയാം.'))
    expect(await toMalayalamScript('key', 'Course fees ethra aanu ennu ariyamo? Njan parayam.', 'acc1')).toBe('കോഴ്സ് ഫീസ് എത്രയാണെന്ന് അറിയാമോ? ഞാൻ പറയാം.')
  })

  it('keeps nothing that is not Malayalam script, or that grew or shrank a lot', async () => {
    generateContent.mockResolvedValueOnce(reply('Course fees ethra aanu'))
    expect(await toMalayalamScript('key', 'Course fees ethra aanu ennu ariyamo', 'acc1')).toBeNull()
    generateContent.mockResolvedValueOnce(reply('ഫീസ്'))
    expect(await toMalayalamScript('key', 'Course fees ethra aanu ennu ariyamo, njan ippol thanne parayam, sheriyaano?', 'acc1')).toBeNull()
  })

  it('a failed call gives null, never throws', async () => {
    generateContent.mockRejectedValueOnce(new Error('503'))
    expect(await toMalayalamScript('key', 'fees ethra aanu ennu ariyamo', 'acc1')).toBeNull()
  })
})

describe('wiring', () => {
  it('speak() rewrites Manglish before choosing the voice, with the account key', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src/lib/ai/speech.ts'), 'utf8')
    expect(src).toMatch(/needsMalayalamScript\(stripped\) && args\.geminiApiKey/)
    expect(src).toMatch(/\(await toMalayalamScript\(args\.geminiApiKey, stripped, args\.accountId\)\) \?\? stripped/)
  })
})
