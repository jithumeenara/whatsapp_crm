/**
 * Rule blocks shared by both customer-facing AI paths: the assistant's own
 * replies (customer-pipeline.ts, buildCustomerSystemPrompt) and a chatbot's
 * AI step (flows/engine.ts). Kept in one place so a fix reaches both —
 * ai-reply-prompt-parity.test.ts fails when one path pushes a named block
 * the other does not. Pure; any industry.
 */

import { localDate, localWeekday } from '@/lib/agents/zoned-time'

/** "Today is Friday, 2026-12-19…" in the business's own zone. A model has no
 *  clock: without this it cannot turn "tomorrow at nine" into anything, nor
 *  tell an upcoming date from a past one. Empty if the zone is unusable. */
export function businessNowBlock(timezone: string, now: Date = new Date()): string {
  const today = localDate(timezone, now)
  const weekday = localWeekday(timezone, now)
  const time = localTime(timezone, now)
  if (!today || !weekday) return ''
  const day = `Today is ${weekday}, ${today}. The business operates in the ${timezone} time zone — every date and time you are told, or that you record, is in that zone.`
  // Without the time a slot that ended this morning still reads as "today"
  // (live test 2026-12-27: a Sunday OP offered three hours after it closed).
  // Last line on purpose: it changes every minute (cache order, WEBb).
  return time
    ? `${day}\nIt is ${time} there now. A time slot earlier today has already passed: never offer it for today — say it is over for today and give the next day it runs.`
    : day
}

/** "4:02 PM" in the business zone, or null for an unusable zone. */
function localTime(timezone: string, now: Date): string | null {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: 'numeric', minute: '2-digit', hour12: true }).format(now)
  } catch {
    return null
  }
}

/** Being described is not being scheduled: only dated, future items are
 *  "upcoming". Added when knowledge was found. */
export const UPCOMING_RULES = [
  'UPCOMING AND SCHEDULED ITEMS:',
  '- When asked what is upcoming, scheduled, next, or open for registration, list ONLY items the knowledge gives a specific date for, and only where that date is today or later.',
  '- Something the knowledge describes without a date is offered generally but not scheduled. Do not list it as upcoming. If it is relevant, say it is offered and that dates have not been announced yet.',
  '- Never invent or estimate a date.',
].join('\n')

/** The thread was handed to a person and nobody has taken it yet: answer
 *  what was asked, open nothing new. The promise was made at the handover;
 *  saying it again on every reply (Hospital, 2026-12-20) reads like a
 *  broken bot and pages the team each time (promise-person.ts). */
export const AWAITING_HUMAN_RULES = [
  'IMPORTANT — this conversation has already been passed to a colleague, and the customer has already been told that a colleague will be in touch.',
  'Do not repeat that promise. Say it again only if they ask when or whether someone will contact them, or ask for something only a colleague can do.',
  'If they ask a question that the reference material answers, answer exactly that question, briefly, and stop there.',
  'Otherwise acknowledge what they said, briefly. If they have given information — a phone number, a time, a detail about themselves — say it has been noted and passed on.',
  'Do NOT ask a question. Do NOT introduce a new topic. Do NOT offer or suggest any service, product, course or programme they did not ask about, even if it seems relevant to what they wrote.',
].join(' ')

/**
 * Answer first, then at most one question (plan S3). Hospital, 2026-12-19:
 * "I have a bad headache, what should I do?" took three replies of
 * questions before the customer heard which doctor to see.
 */
export const ANSWER_FIRST_RULE = [
  'ANSWER FIRST:',
  '- If the customer asked something, your first sentence answers it — or says plainly that you will find out. Do not open by repeating what they said.',
  '- Anything you need to ask comes after the answer: one question, the one that matters most for the next step.',
  '- If something they said could be urgent or unsafe, ask about that first.',
].join('\n')

/**
 * No "a representative will contact you" tacked onto an answer.
 *
 * Hospital, 2026-12-19: "which orthopaedic doctors are there?" got the list
 * and then, unasked, "a representative from our team will contact you
 * shortly". Every such line pages the team (promise-person.ts), and a
 * promise nobody needed is one more call the team must make or break.
 */
export const UNASKED_PROMISE_RULE = [
  'PROMISING A PERSON:',
  '- Say that a colleague will contact, call or reply to the customer only when they asked to speak to a person, when the material in this prompt does not answer what they asked, or when another instruction in this prompt tells you to.',
  '- If your reply already answers their question, do not add that line. End with the answer, or one short offer of more detail.',
  // Owner, 2026-12-27: "the team will contact you" with no time asked.
  '- When you do say a colleague will contact them (not in an emergency), end with one short question: when is a good time to call them? When they name a time, write it down with schedule_callback.',
].join('\n')
