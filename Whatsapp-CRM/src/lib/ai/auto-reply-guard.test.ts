import { beforeEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import {
  HARD_REPLIES_PER_CONVERSATION_HOUR,
  SOCIAL_REPLIES_PER_ACCOUNT_HOUR,
  overConversationCeiling,
  resetAutoReplyGuard,
  takeSocialSlot,
} from './auto-reply-guard'

/**
 * Security review (2026-11-29): with the per-chat limit off, two bots on
 * Instagram/Messenger could answer each other for ever; throwaway social
 * accounts could each spend AI turns without any per-account ceiling.
 */

const now = Date.UTC(2026, 10, 29, 12)
const minutesAgo = (m: number) => new Date(now - m * 60_000)

beforeEach(() => resetAutoReplyGuard())

describe('overConversationCeiling', () => {
  it('stops an Instagram or Messenger conversation at the hourly ceiling', () => {
    const times = Array.from({ length: HARD_REPLIES_PER_CONVERSATION_HOUR }, (_, i) => minutesAgo(i))
    expect(overConversationCeiling(times, 'instagram', now)).toBe(true)
    expect(overConversationCeiling(times, 'facebook', now)).toBe(true)
  })
  it('replies older than an hour do not count', () => {
    const times = Array.from({ length: 50 }, (_, i) => minutesAgo(61 + i))
    expect(overConversationCeiling(times, 'instagram', now)).toBe(false)
  })
  it('WhatsApp keeps the owner\'s "No reply limit"', () => {
    const times = Array.from({ length: 50 }, (_, i) => minutesAgo(i))
    expect(overConversationCeiling(times, 'whatsapp', now)).toBe(false)
  })
})

describe('takeSocialSlot', () => {
  it('limits an account per hour on Instagram and Messenger together', () => {
    for (let i = 0; i < SOCIAL_REPLIES_PER_ACCOUNT_HOUR; i++) {
      expect(takeSocialSlot('acc', i % 2 ? 'instagram' : 'facebook', now)).toBe(true)
    }
    expect(takeSocialSlot('acc', 'instagram', now)).toBe(false)
    expect(takeSocialSlot('other-acc', 'instagram', now)).toBe(true)
    expect(takeSocialSlot('acc', 'instagram', now + 61 * 60_000)).toBe(true)
  })
  it('never limits WhatsApp or other channels here', () => {
    for (let i = 0; i < SOCIAL_REPLIES_PER_ACCOUNT_HOUR + 5; i++) expect(takeSocialSlot('acc', 'whatsapp', now)).toBe(true)
  })
})

describe('auto-reply uses both guards', () => {
  it('runAutoReply checks the conversation ceiling and the social slot', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src/lib/ai/auto-reply.ts'), 'utf8')
    expect(src).toContain('overConversationCeiling(')
    expect(src).toContain('takeSocialSlot(')
  })
})
