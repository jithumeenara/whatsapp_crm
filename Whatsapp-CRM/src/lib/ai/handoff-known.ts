/**
 * What the conversation has already established, for the handover note
 * (conversation-intelligence plan, S7): the requirement, the details the
 * customer gave, what was already shown, their concerns, the lead
 * temperature and the suggested next step. A person picking the chat up
 * reads it instead of asking the customer again.
 *
 * Loaded only when a handover happens, from whatever is switched on (S2
 * memory, S5 temperature, S6 next step — any mode but off). Never throws:
 * a handover must not be lost to a failed read.
 */

import type { ConversationMemory } from './conversation-memory'

export interface HandoffKnown {
  want: string | null
  facts: Array<{ label: string; value: string }>
  shown: string[]
  objections: string[]
  stage: string | null
  nextStep: string | null
}

/** "learner_name" → "Learner name". */
function labelOf(key: string): string {
  const words = key.replace(/[_-]+/g, ' ').trim()
  return words ? words[0].toUpperCase() + words.slice(1) : key
}

/** Pure: null when there is nothing worth a line. */
export function knownFromSources(s: { memory?: ConversationMemory | null; stageLabel?: string | null; nextStepText?: string | null }): HandoffKnown | null {
  const m = s.memory
  const known: HandoffKnown = {
    want: m?.want?.trim() || null,
    facts: (m?.facts ?? []).filter((f) => f.key && f.value?.trim()).map((f) => ({ label: labelOf(f.key), value: f.value.trim() })),
    shown: (m?.shown ?? []).filter((x) => x?.trim()),
    objections: (m?.objections ?? []).filter((x) => x?.trim()),
    stage: s.stageLabel?.trim() || null,
    nextStep: s.nextStepText?.trim() || null,
  }
  const empty = !known.want && !known.facts.length && !known.shown.length && !known.objections.length && !known.stage && !known.nextStep
  return empty ? null : known
}

/** From the database, for one conversation of this account. */
export async function handoffKnownFor(accountId: string, conversationId: string | null | undefined): Promise<HandoffKnown | null> {
  if (!conversationId) return null
  try {
    const [memoryStore, temperatureStore, nextStepStore, { STAGE_LABEL }, { describeNextStep }] = await Promise.all([
      import('./conversation-memory-store'),
      import('./temperature-store'),
      import('./next-step-store'),
      import('./temperature'),
      import('./next-step'),
    ])
    const [memMode, tempMode, stepMode] = await Promise.all([
      memoryStore.memorySettingsFor(accountId).then((x) => x.mode).catch(() => 'off'),
      temperatureStore.temperatureSettingsFor(accountId).then((x) => x.mode).catch(() => 'off'),
      nextStepStore.nextStepSettingsFor(accountId).then((x) => x.mode).catch(() => 'off'),
    ])
    const [stored, stage, step] = await Promise.all([
      memMode === 'off' ? null : memoryStore.loadMemory(accountId, conversationId).catch(() => null),
      tempMode === 'off' ? null : temperatureStore.loadStage(accountId, conversationId),
      stepMode === 'off' ? null : nextStepStore.loadNextStep(accountId, conversationId),
    ])
    return knownFromSources({
      memory: stored?.memory ?? null,
      stageLabel: stage ? STAGE_LABEL[stage.stage] : null,
      nextStepText: step ? describeNextStep(step) : null,
    })
  } catch (err) {
    console.error('[handoff-known] not loaded:', err instanceof Error ? err.message : err)
    return null
  }
}
