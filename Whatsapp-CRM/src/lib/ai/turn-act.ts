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
import { promisesPerson } from './promise-person'

/** Rules for the chosen action, and nothing about the other actions. */
export function planPromptBlock(plan: StoredPlan): string {
  const lines = ['THIS REPLY (decided before you write; follow it):']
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
      break
    case 'answer_and_ask':
      lines.push(
        '- Answer what they asked from the information you have.',
        `- Then ask exactly one question: ${quoted(plan.ask)}.`,
      )
      break
    case 'offer_step':
      lines.push(
        '- Answer what they asked from the information you have.',
        `- Then offer this next step, once and briefly: ${quoted(plan.step)}.`,
      )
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
    case 'close':
      lines.push(
        '- They are thanking you or saying goodbye. Reply warmly in one short sentence.',
        '- Ask nothing and offer nothing.',
      )
      break
  }
  return lines.join('\n')
}

/** The team must see this chat: danger the model caught, or a customer who
 *  asked for a person. Sent as the reply's notifyHuman, so the business's
 *  own handover (and its ask-first Yes/No) takes it from there. */
export function planNeedsPerson(plan: StoredPlan): boolean {
  return plan.action === 'emergency' || plan.rule === 'wants_person'
}

export type PlanBreach = 'question_on_close' | 'too_many_questions' | 'person_promised'

/** Plans that offer the team; any other plan must not promise a person. */
const OFFERS_PERSON: ReadonlySet<StoredPlan['action']> = new Set(['offer_person', 'calm_and_offer_person', 'emergency'])

/** What in the reply goes against the plan. Only what code can see for sure. */
export function planBreaches(reply: string, plan: StoredPlan): PlanBreach[] {
  const q = questionCount(reply)
  const out: PlanBreach[] = []
  if (plan.action === 'close' && q > 0) out.push('question_on_close')
  else if (q > 1) out.push('too_many_questions')
  // SP Fort, 2026-12-23: "our team will contact you" in the middle of a
  // booking nobody asked a person for.
  if (!OFFERS_PERSON.has(plan.action) && plan.rule !== 'wants_person' && promisesPerson(reply)) out.push('person_promised')
  return out
}

export function planCorrection(breaches: readonly PlanBreach[]): string {
  const fix: Record<PlanBreach, string> = {
    question_on_close: 'They were only thanking you or saying goodbye. Rewrite your reply as one warm sentence with no question.',
    too_many_questions: 'Your reply asks more than one question. Rewrite it with at most one question.',
    person_promised: 'Do not say a colleague or the team will contact or call them: nobody needs to. Answer, or take the next step yourself.',
  }
  return `CORRECTION:\n${breaches.map((b) => `- ${fix[b]}`).join('\n')}`
}

/** A model-written detail, shown as data, never as an instruction. */
function quoted(text: string | null): string {
  const clean = (text ?? '').replace(/[\r\n"<>]+/g, ' ').trim().slice(0, 120)
  return clean ? `"${clean}"` : 'the most useful next detail'
}

function questionCount(text: string): number {
  // A link's "?id=1" is not a question.
  return text
    .replace(/\bhttps?:\/\/\S+/gi, ' ')
    .split(/(?<=[.!?؟।\n])\s*/)
    .filter((s) => s.includes('?') || s.includes('؟')).length
}
