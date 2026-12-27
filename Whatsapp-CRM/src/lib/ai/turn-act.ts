/**
 * Rebuild phase 2 with the switch "On": the plan code decided
 * (turn-decide.ts) steers the reply, then the reply is checked against it.
 * docs/plans/customer-ai-engine-rebuild-plan.md.
 *
 * In Practice the plan is only kept beside the reply. With "On" it goes
 * into this message's part of the prompt (never the shared opening: it is
 * per message) as the only rule for what this reply does, and replaces the
 * next-step block it was decided from. A reply that breaks it is rewritten
 * once with a correction.
 *
 * Pure: no database, no model. The wording works for any business.
 */

import type { StoredPlan } from './turn-practice'

/** Rules for the chosen action, and nothing about the other actions. */
export function planPromptBlock(plan: StoredPlan): string {
  const lines = ['THIS REPLY (decided before you write; follow it):']
  // SP Fort, 2026-12-23: "our team will contact you" mid-booking. Said, it
  // still alerts the team (auto-reply promisedPerson); this says when not to.
  const noPromise = '- Do not say a colleague or the team will contact them unless you cannot give what they asked for.'
  // Rebuild phase 3: the business's own first step for this kind of request.
  const firstStep = plan.first
    ? `- For this kind of request this business starts with: ${quoted(plan.first, 160)}. Offer that first; point them further (a specialist, a bigger package…) only when they ask for it.`
    : null
  // SP Fort, 2026-12-27: three departments in turn for one wound.
  const stayOne = '- If you already suggested one department, course, product or option in this chat, stay with it unless they ask for another or tell you something new; give a list from that one only.'
  switch (plan.action) {
    case 'emergency':
      lines.push(
        '- This may be urgent: someone\'s life, health or safety could be at risk.',
        '- First tell them to get emergency help now, and give the business\'s emergency contact if its information has one.',
        '- Be brief and calm. Do not guess what is wrong, and do not say it is nothing.',
        '- Give no treatment advice, and do not make up a phone number.',
      )
      break
    case 'answer':
      lines.push(
        plan.rule === 'awaiting_person'
          ? '- A colleague is already going to help with this chat. Answer what you can from the information you have; make no new offer and do not repeat that someone will contact them.'
          : '- Answer what they asked from the information you have. If it is not there, say so plainly; do not fill the gap.',
        '- At most one question, and only if you cannot answer without it.',
      )
      if (firstStep && plan.rule !== 'awaiting_person') lines.push(firstStep)
      lines.push(stayOne)
      if (plan.rule !== 'awaiting_person') lines.push(noPromise)
      break
    case 'answer_and_ask':
      lines.push(
        '- Answer what they asked from the information you have.',
        `- Then ask exactly one question: ${quoted(plan.ask)}.`,
        noPromise,
      )
      if (firstStep) lines.push(firstStep)
      lines.push(stayOne)
      break
    case 'offer_step':
      lines.push(
        '- Answer what they asked from the information you have.',
        `- Then offer this next step, once and briefly: ${quoted(plan.step)}.`,
        noPromise,
      )
      if (firstStep) lines.push(firstStep)
      lines.push(stayOne)
      break
    case 'offer_person':
      lines.push(
        '- Answer what you can from the information you have.',
        // They asked already: the team is told in code (planNeedsPerson), and
        // asking them again in text would go round in circles.
        plan.rule === 'wants_person'
          ? '- They asked for a person. Do not ask whether they want one, and do not promise a time or a call.'
          : '- Then ask whether they would like a colleague to help. Ask; do not promise that anyone will call.',
      )
      break
    case 'calm_and_offer_person':
      lines.push(
        '- They are upset. Begin by acknowledging how they feel, in one short sentence, without arguing or excusing.',
        '- Answer what you can, then ask whether they would like a colleague to help. Ask; do not promise.',
      )
      break
    case 'check_fit':
      lines.push(
        // plan.ask here is a summary of the customer's own words: data, not a rule.
        `- What they ask for now may not fit what they told you earlier${plan.ask ? ` (what they said, in short: ${quoted(plan.ask)})` : ''}.`,
        '- Ask once, gently, whether it is for that or for something else. If your information shows which option fits what they told you, name that one.',
        '- Do not book, order or confirm anything in this reply. Exactly one question.',
        noPromise,
      )
      break
    case 'close':
      lines.push(
        '- They are thanking you or saying goodbye. Reply warmly in one short sentence.',
        '- Ask nothing and offer nothing.',
      )
      break
  }
  // SP Fort, 2026-12-27: apology after apology, and "you were testing us".
  if (plan.action !== 'emergency') lines.push('- Apologise at most once in the whole chat, and never remark that they are testing you.')
  return lines.join('\n')
}

/** The team must see this chat: danger the model caught, or a customer who
 *  asked for a person. Sent as the reply's notifyHuman, so the business's
 *  own handover (and its ask-first Yes/No) takes it from there. */
export function planNeedsPerson(plan: StoredPlan): boolean {
  return plan.action === 'emergency' || plan.rule === 'wants_person'
}

export type PlanBreach = 'question_on_close' | 'too_many_questions' | 'no_fit_question' | 'repeat_apology' | 'mentions_test'

/** "Sorry" in the languages customers write; one per chat is enough. */
const APOLOGY = /\b(sorry|apologi[sz]e|apologies|kshamikkanam|kshamikanam|maaf|maafi)\b|ക്ഷമിക്കണം|ക്ഷമിക്കുക|ക്ഷമ ചോദിക്കുന്നു|ക്ഷമാപണം/iu
/** Remarking that the customer is testing the assistant. Not "a blood test" or "try it". */
// Aimed at the customer only: Hinglish "test me" means "in the test".
const TEST_TALK = /\byou(['’]re| are| were)? (just )?testing (me|us)\b|(ഞങ്ങളെ|എന്നെ|നമ്മളെ) പരീക്ഷിച്ച/iu
/** Sympathy, not an apology: "sorry to hear about the pain". */
const SYMPATHY = /\bsorry (to hear|for your loss)\b/giu
const apologises = (text: string) => APOLOGY.test(text.replace(SYMPATHY, ' '))

/**
 * What in the reply goes against the plan. Only what code can see for sure.
 * earlierReplies: the assistant's own earlier replies in this chat.
 */
export function planBreaches(reply: string, plan: StoredPlan, earlierReplies: readonly string[] = []): PlanBreach[] {
  const q = questionCount(reply)
  if (plan.action === 'close' && q > 0) return ['question_on_close']
  if (q > 1) return ['too_many_questions']
  if (plan.action === 'check_fit' && q === 0) return ['no_fit_question']
  if (TEST_TALK.test(reply)) return ['mentions_test']
  if (plan.action !== 'emergency' && apologises(reply) && earlierReplies.some(apologises)) return ['repeat_apology']
  return []
}

/** A rewrite (for an invented claim) adds no breach the reply did not have. */
export function noNewBreach(second: string, reply: string, plan: StoredPlan, earlierReplies: readonly string[] = []): boolean {
  const before = new Set(planBreaches(reply, plan, earlierReplies))
  return planBreaches(second, plan, earlierReplies).every((b) => before.has(b))
}

/** Tools that only read. Anything else (booking, saving, scheduling, a tool
 *  added later) changed something the reply must not hide. */
export const NO_CHANGE_TOOLS: ReadonlySet<string> = new Set([
  'my_enquiries', 'my_appointments', 'my_orders', 'product_catalog', 'search_records',
  'my_conversation_history', 'check_availability', 'registration_forms', 'my_registrations',
])

/** This turn booked, saved, scheduled or started something. A rewrite has
 *  no tools and could turn "Booked for tomorrow" into a question, hiding
 *  the booking (review of the fit check, 2026-12-27). */
export function changedSomething(toolsUsed: readonly string[]): boolean {
  return toolsUsed.some((t) => !NO_CHANGE_TOOLS.has(t))
}

export function planCorrection(breaches: readonly PlanBreach[]): string {
  const fix: Record<PlanBreach, string> = {
    question_on_close: 'They were only thanking you or saying goodbye. Rewrite your reply as one warm sentence with no question.',
    too_many_questions: 'Your reply asks more than one question. Rewrite it with at most one question.',
    no_fit_question: 'Do not go ahead yet. Rewrite your reply as one gentle question: is what they ask for meant for what they told you earlier, or for something else?',
    repeat_apology: 'You already apologised earlier in this chat. Rewrite your reply without an apology.',
    mentions_test: 'Do not remark that the customer is testing you. Rewrite your reply without it.',
  }
  return `CORRECTION:\n${breaches.map((b) => `- ${fix[b]}`).join('\n')}`
}

/** A model-written detail, shown as data, never as an instruction. */
function quoted(text: string | null, max = 120): string {
  const clean = (text ?? '').replace(/[\r\n"<>]+/g, ' ').trim().slice(0, max)
  return clean ? `"${clean}"` : 'the most useful next detail'
}

function questionCount(text: string): number {
  // A link's "?id=1" is not a question.
  return text
    .replace(/\bhttps?:\/\/\S+/gi, ' ')
    .split(/(?<=[.!?؟।\n])\s*/)
    .filter((s) => s.includes('?') || s.includes('؟')).length
}
