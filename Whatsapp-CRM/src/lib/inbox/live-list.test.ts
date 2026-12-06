import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { applyNewMessage } from './live-list'

/**
 * Bug (reported 2026-12-06): with the Inbox open, a new message updated the
 * chat's preview where it stood instead of moving it to the top, as every
 * chat app does — and our own replies (staff, bot) also raised the unread
 * count.
 */

type C = { id: string; last_message_at: string | null; last_message_text?: string | null; unread_count: number }
const list: C[] = [
  { id: 'a', last_message_at: '2026-12-06T10:00:00Z', unread_count: 0 },
  { id: 'b', last_message_at: '2026-12-06T09:00:00Z', unread_count: 0 },
  { id: 'c', last_message_at: '2026-12-06T08:00:00Z', unread_count: 2 },
]
const msg = (over: Record<string, unknown>) => ({ id: 'm1', conversation_id: 'c', content_text: 'hi', created_at: '2026-12-06T11:00:00Z', sender_type: 'customer', ...over })

describe('applyNewMessage', () => {
  it('a new customer message moves the chat to the top with its preview and one more unread', () => {
    const out = applyNewMessage(list, msg({}), null)
    expect(out.map((c) => c.id)).toEqual(['c', 'a', 'b'])
    expect(out[0]).toMatchObject({ last_message_text: 'hi', last_message_at: '2026-12-06T11:00:00Z', unread_count: 3 })
  })
  it('our own reply (staff or bot) moves it to the top but is never unread', () => {
    for (const sender_type of ['agent', 'bot', 'system']) {
      const out = applyNewMessage(list, msg({ sender_type }), null)
      expect(out[0]).toMatchObject({ id: 'c', unread_count: 2 })
    }
  })
  it('the chat open on screen stays at zero unread', () => {
    expect(applyNewMessage(list, msg({}), 'c')[0].unread_count).toBe(0)
  })
  it('an older message arriving late does not jump above newer chats', () => {
    const out = applyNewMessage(list, msg({ created_at: '2026-12-06T08:30:00Z' }), null)
    expect(out.map((c) => c.id)).toEqual(['a', 'b', 'c'])
  })
  it('an unknown chat leaves the list unchanged (the caller loads it)', () => {
    expect(applyNewMessage(list, msg({ conversation_id: 'zzz' }), null)).toBe(list)
  })
})

describe('the Inbox uses it', () => {
  it('inbox page applies new messages through applyNewMessage', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src/app/(dashboard)/inbox/page.tsx'), 'utf8')
    expect(src).toContain('applyNewMessage(')
  })
})
