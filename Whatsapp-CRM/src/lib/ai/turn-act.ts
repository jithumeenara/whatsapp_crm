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
import { promisesCall } from './promise-person'

/** Rules for the chosen action, and nothing about the other actions. */
export function planPromptBlock(plan: StoredPlan, earlierReplies: readonly string[] = []): string {
  const lines = ['THIS REPLY (decided before you write; follow it):']
  // SP Fort, Jikku, 2026-12-27: a booking offer at the end of every reply.
  // Said before writing, not blocked after: only the model sees whether they
  // just said yes, and then the next step of it must go on (review).
  // Read after each reply was sent (reply-acts.ts), or by words for older ones.
  const offered = plan.offeredBefore === true || offeredRecently(earlierReplies)
  const noReoffer = '- One of your last replies already offered the next step (booking, order, visit, enrolment…). Do not offer it again unless they have just said yes or asked for it; if they did, carry on with it.'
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
        offered ? noReoffer : `- Then offer this next step, once and briefly: ${quoted(plan.step)}.`,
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
  if (offered && (plan.action === 'answer' || plan.action === 'answer_and_ask')) lines.push(noReoffer)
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

export type PlanBreach = 'question_on_close' | 'too_many_questions' | 'no_fit_question' | 'repeat_apology' | 'mentions_test' | 'repeat_question' | 'no_time_question'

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
  // The first breach only; allBreaches holds the one list of rules.
  return [...allBreaches(reply, plan, earlierReplies)].slice(0, 1)
}

/** A promised call names its time already: "at 10:30 am", "10 മണിക്ക്". */
const NAMES_TIME = /\b\d{1,2}(?::\d{2})?\s*(?:(?:am|pm)\b|a\.m\.|p\.m\.|mani)|\d{1,2}(?::\d{2})?\s*മണി/iu
/** A question about when (owner, 2026-12-27: a promise must ask when suits them). */
const TIME_ASK = /\b(when|what time|which time|good time|best time|suitable time|convenient)|എപ്പോ|സമയ|സൗകര്യ|ഫ്രീ|eppo|samay|sowkary|soukary/iu

/** The question a reply ends on, or null. */
function lastQuestion(text: string): string | null {
  const qs = text
    .replace(/\bhttps?:\/\/\S+/gi, ' ')
    // "Dr. Anil" is one name, not the end of a question (review).
    .replace(/\b(Dr|Mr|Mrs|Ms|Prof|Smt|Sri)\.\s/gi, '$1 ')
    .split(/(?<=[.!?؟।])\s+|\n/)
    .filter((s) => s.includes('?') || s.includes('؟'))
  return qs.length ? qs[qs.length - 1].trim() : null
}

/** Words that make a question a question, not what it is about (review
 *  2026-12-27: "which date would you like…" matched "which doctor would you like…"). */
const FILLER = new Set(['what', 'which', 'when', 'where', 'who', 'whom', 'how', 'would', 'could', 'can', 'will', 'shall', 'should', 'you', 'your', 'like', 'the', 'is', 'are', 'was', 'do', 'does', 'did', 'for', 'with', 'of', 'in', 'on', 'at', 'me', 'my', 'we', 'our', 'us', 'please', 'want', 'need', 'be', 'it', 'this', 'that', 'there', 'any', 'some', 'and', 'or', 'to', 'an', 'a', 'i', 'have', 'has', 'get', 'tell', 'let', 'know', 'any'])

/** Word stems that survive Malayalam endings ("ചെയ്യണോ" / "ചെയ്യണമെന്നുണ്ടോ"):
 *  the first three letters of each word of three or more letters, filler dropped. */
function stems(text: string): Set<string> {
  const out = new Set<string>()
  for (const w of text.toLowerCase().split(/[^\p{L}\p{M}]+/u)) {
    const letters = [...w]
    if (letters.length >= 3 && !FILLER.has(w.replace(/['’]s$/, ''))) out.add(letters.slice(0, 3).join(''))
  }
  return out
}

/**
 * The reply ends on the question one of the last replies already asked
 * (SP Fort, 2026-12-27: the same booking offer three replies running while
 * the customer asked about other things). Most of the shorter question's
 * content stems in the other one counts as the same question; one
 * differing detail (date vs doctor, name vs age) does not.
 */
function asksAgain(reply: string, lastReplies: readonly string[]): boolean {
  const q = lastQuestion(reply)
  if (!q) return false
  const a = stems(q)
  if (a.size < 2) return false
  return lastReplies.some((earlier) => {
    const e = lastQuestion(earlier)
    if (!e) return false
    const b = stems(e)
    if (b.size < 2) return false
    let shared = 0
    for (const x of a) if (b.has(x)) shared++
    return shared / Math.min(a.size, b.size) >= 0.75
  })
}

/** The next step a business offers: book, enrol, order, visit… (any industry). */
const OFFER_WORD = /\b(?:book|booking|appointment|reserve|reservation|enrol|enroll|enrolment|register|registration|admission|order|visit|demo|test\s+drive)\b|ബുക്ക|ബുക്കി|അപ്പോയി|രജിസ്റ്റ|അഡ്മിഷ|ഓർഡ|സന്ദർശ/iu
/** Asked as "do you want it?", not as a step of it ("which date…?"). */
const WANT_FORM = /\b(?:would you like|do you want|shall i|should i|can i help|want me to|interested in|like me to)\b|ണമെന്നുണ്ടോ|ണോ\?|താല്പര്യമുണ്ടോ|താൽപ്പര്യമുണ്ടോ|താൽപര്യമുണ്ടോ|സഹായിക്കേണ്ടതുണ്ടോ|സഹായിക്കട്ടെ|സഹായിക്കണോ|ചെയ്യട്ടെ|ആഗ്രഹിക്കുന്നുണ്ടോ|\bsahay|\bcheyyatte\b|\bvenno\b/iu
const WH_WORD = /\b(?:which|what|when|where|who|whom|how)\b|ഏത|എന്ത|എപ്പോ|എവിടെ|ആര[ുെ]|എത്ര|എങ്ങനെ|പേര|വയസ്സ/iu
/** Ends by asking whether they want it, whatever comes before (live test
 *  2026-12-28: "ഇവരിൽ ആരെയാണ് കാണേണ്ടത്, …ബുക്ക് ചെയ്യണമെന്നുണ്ടോ?",
 *  "…ബുക്ക് ചെയ്യണോ സാർ/മാഡം?"). */
// Not a bare "ണോ": "…നാളെ ആണോ?" (is it tomorrow?) is a step, not an offer (review).
// An emoji, WhatsApp bold or "??" may follow the mark.
const ENDS_ASKING_WANT = /(?:ണമെന്നുണ്ടോ|വേണോ|ചെയ്യണോ|ട്ടെ|താല്പര്യമുണ്ടോ|താൽപ്പര്യമുണ്ടോ|താൽപര്യമുണ്ടോ|ആവശ്യമുണ്ടോ)(?:\s|സാർ|സർ|മാഡം|\/)*\?+[\s*_~\p{Extended_Pictographic}]*$/u
const OFFERS_TO_DO_IT = /\b(?:shall i|should i|would you like me to|do you want me to|want me to)\s+(?:book|reserve|register|enrol|enroll|arrange|place|schedule|confirm)\b/i
function offers(question: string | null): boolean {
  if (!question || !OFFER_WORD.test(question)) return false
  return (WANT_FORM.test(question) && !WH_WORD.test(question)) || ENDS_ASKING_WANT.test(question) || OFFERS_TO_DO_IT.test(question)
}

/**
 * One of the last two replies ended by offering the next step, in any words
 * (SP Fort, Jikku, 2026-12-27: "ബുക്ക് ചെയ്യണമെന്നുണ്ടോ?", then
 * "ബുക്കിംഗുമായി ബന്ധപ്പെട്ട് സഹായിക്കേണ്ടതുണ്ടോ?", then "ബുക്കിംഗുമായി
 * മുന്നോട്ട് പോകാൻ താല്പര്യമുണ്ടോ?" while the customer asked other things).
 */
export function offeredRecently(earlierReplies: readonly string[]): boolean {
  return earlierReplies.slice(-2).some((e) => offers(lastQuestion(e)))
}

/** Every breach, not only the first (planBreaches stops at the first). */
function allBreaches(reply: string, plan: StoredPlan, earlierReplies: readonly string[]): Set<PlanBreach> {
  const q = questionCount(reply)
  const out = new Set<PlanBreach>()
  if (plan.action === 'close' && q > 0) out.add('question_on_close')
  if (q > 1) out.add('too_many_questions')
  if (plan.action === 'check_fit' && q === 0) out.add('no_fit_question')
  if (TEST_TALK.test(reply)) out.add('mentions_test')
  if (plan.action !== 'emergency' && apologises(reply) && earlierReplies.some(apologises)) out.add('repeat_apology')
  if (plan.action !== 'emergency' && plan.action !== 'close' && promisesCall(reply) && !NAMES_TIME.test(reply) && !TIME_ASK.test(lastQuestion(reply) ?? '')) out.add('no_time_question')
  if (plan.action !== 'emergency' && asksAgain(reply, earlierReplies.slice(-2))) out.add('repeat_question')
  return out
}

/**
 * The plan rewrite fixed at least one breach and added none (live test
 * 2026-12-27: a better second draft was dropped because it was not
 * perfect, and the worse first one went out). Same rule as the style check.
 */
export function betterRewrite(second: string, reply: string, plan: StoredPlan, earlierReplies: readonly string[] = []): boolean {
  const before = allBreaches(reply, plan, earlierReplies)
  const after = allBreaches(second, plan, earlierReplies)
  return after.size < before.size && [...after].every((b) => before.has(b))
}

/** A rewrite (for an invented claim) adds no breach the reply did not have. */
export function noNewBreach(second: string, reply: string, plan: StoredPlan, earlierReplies: readonly string[] = []): boolean {
  // Every breach, not only the first (review: a kept draft with one breach
  // let a second one through).
  const before = allBreaches(reply, plan, earlierReplies)
  return [...allBreaches(second, plan, earlierReplies)].every((b) => before.has(b))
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
    no_time_question: 'You told them a colleague will contact them. End your reply with one short question: when is a good time to call them? Ask no other question.',
    repeat_question: 'You already asked that question in your last reply and they moved on. Rewrite your reply: answer what they asked now and do not ask that question again.',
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
