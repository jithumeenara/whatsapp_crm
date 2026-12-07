import { describe, expect, it } from 'vitest'
import { parseUpdate } from './parse'

// Review item (low): a reply to a Lead AI ask counts only in a private chat with the bot, never in a group.
describe('a reply to an ask message', () => {
  const person = { id: 5123456789, is_bot: false, first_name: 'Jithul' }
  const update = (chat: Record<string, unknown>) => ({
    update_id: 1,
    message: { message_id: 12, from: person, chat, text: 'The fee is 5000', reply_to_message: { message_id: 77 } },
  })
  it('in a group is ignored before anything can match it to an ask', () => {
    expect(parseUpdate(update({ id: -100123, type: 'supergroup' })).kind).toBe('ignored')
  })
  it('in a private chat carries the id of the message it answers', () => {
    expect(parseUpdate(update({ id: 5123456789, type: 'private' }))).toMatchObject({ kind: 'message', replyToMessageId: 77 })
  })
})
