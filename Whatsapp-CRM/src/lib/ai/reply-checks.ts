/**
 * What the code checks found on one AI reply (conversation-intelligence
 * plan, S9), kept on the message (messages.ai_meta.checks) so the quality
 * report can count real outcomes instead of guessing:
 *
 *  - memory: conversation memory was in use for this reply (the base for
 *    the repeated-question rate);
 *  - asked_again: details the first draft asked for though the customer
 *    had already given them (caught, a second draft written);
 *  - still_asked: the reply that went out still asked for one;
 *  - style: style issues the first draft had; style_left: still in the
 *    reply that went out.
 *
 * Pure. Same on the assistant and the chatbot's AI step.
 */

export interface ReplyChecks {
  memory: boolean
  asked_again: string[]
  still_asked: boolean
  style: string[]
  style_left: boolean
}

export function replyChecksFor(a: {
  memoryUsed: boolean
  askedAgain: readonly string[]
  stillAsked: boolean
  styleFound: readonly string[]
  styleLeft: boolean
}): ReplyChecks | undefined {
  if (!a.memoryUsed && a.styleFound.length === 0) return undefined
  return {
    memory: a.memoryUsed,
    asked_again: a.askedAgain.slice(0, 8).map((k) => String(k).slice(0, 60)),
    still_asked: a.memoryUsed && a.stillAsked,
    style: a.styleFound.slice(0, 8).map((k) => String(k).slice(0, 40)),
    style_left: a.styleFound.length > 0 && a.styleLeft,
  }
}

/** Read back from stored ai_meta; anything malformed is ignored. */
export function readReplyChecks(raw: unknown): ReplyChecks | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
  return {
    memory: o.memory === true,
    asked_again: list(o.asked_again),
    still_asked: o.still_asked === true,
    style: list(o.style),
    style_left: o.style_left === true,
  }
}
