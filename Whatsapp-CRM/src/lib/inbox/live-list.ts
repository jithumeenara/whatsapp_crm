/**
 * How a new message changes the open Inbox list — the rule every chat app
 * follows: the chat moves to the top with the message as its preview; a
 * customer's message adds one unread unless that chat is open on screen;
 * our own replies (staff, bot, system notes) never count as unread. A late,
 * older message does not jump above newer chats. Pure.
 */

type ListConv = { id: string; last_message_at?: string | null; last_message_text?: string | null; unread_count: number }
type NewMsg = { conversation_id: string; content_text?: string | null; created_at: string; sender_type?: string | null }

const ts = (v: string | null | undefined) => (v ? Date.parse(v) || 0 : 0)

export function applyNewMessage<T extends ListConv>(list: T[], msg: NewMsg, activeId: string | null | undefined): T[] {
  const idx = list.findIndex((c) => c.id === msg.conversation_id)
  if (idx === -1) return list
  const c = list[idx]
  const isNewer = ts(msg.created_at) >= ts(c.last_message_at)
  const fromCustomer = msg.sender_type === 'customer'
  let unread = c.unread_count
  if (activeId === c.id) unread = 0
  else if (fromCustomer) unread = c.unread_count + 1
  const updated: T = {
    ...c,
    ...(isNewer ? { last_message_text: msg.content_text ?? '', last_message_at: msg.created_at } : {}),
    unread_count: unread,
  }
  const rest = list.filter((_, i) => i !== idx)
  if (!isNewer) {
    // Nothing newer happened in it: keep its place.
    const out = [...rest]
    out.splice(idx, 0, updated)
    return out
  }
  // Newest-first by last activity: a live message normally lands at the
  // top; a late one lands where its time puts it.
  const at = ts(updated.last_message_at)
  const pos = rest.findIndex((c) => ts(c.last_message_at) < at)
  const out = [...rest]
  out.splice(pos === -1 ? out.length : pos, 0, updated)
  return out
}
