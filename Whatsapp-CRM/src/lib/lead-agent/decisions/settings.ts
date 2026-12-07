/**
 * Settings for "ask the owner when stuck" (lead_agent_settings, migration 218).
 * Everything is OFF until the owner switches it on. Pure helpers plus one
 * reader; no next/server imports (the sweep that uses this is started from
 * server.ts).
 */
import { prisma } from '@/lib/db'

export const ASK_NEW_CHAT_VALUES = ['off', 'ask', 'auto_confident'] as const
export type AskNewChat = (typeof ASK_NEW_CHAT_VALUES)[number]

export interface DecisionSettings {
  enabled: boolean
  askNewChatLeads: AskNewChat
  askAssignWhenUnsure: boolean
  askUnknownAnswers: boolean
  escalateAfterMinutes: number
  defaultAfterMinutes: number
  batchMinutes: number
  handoverCustomerMessage: boolean
}

export const DECISION_DEFAULTS: DecisionSettings = {
  enabled: false,
  askNewChatLeads: 'off',
  askAssignWhenUnsure: true,
  askUnknownAnswers: true,
  escalateAfterMinutes: 15,
  defaultAfterMinutes: 120,
  batchMinutes: 30,
  handoverCustomerMessage: true,
}

export const LIMITS = {
  escalate: { min: 5, max: 240 },
  defaultAfter: { min: 15, max: 1440 },
  batch: { min: 0, max: 240 },
} as const

const clampInt = (v: unknown, min: number, max: number, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : fallback

/** A settings row (or nothing) as a DecisionSettings: anything unreadable falls back to the safe default. */
export function decisionSettingsFromRow(row: Record<string, unknown> | null | undefined): DecisionSettings {
  if (!row) return { ...DECISION_DEFAULTS }
  const ask = row.ask_new_chat_leads
  return {
    enabled: row.decisions_enabled === true,
    askNewChatLeads: (ASK_NEW_CHAT_VALUES as readonly string[]).includes(ask as string) ? (ask as AskNewChat) : 'off',
    askAssignWhenUnsure: row.ask_assign_when_unsure === undefined ? DECISION_DEFAULTS.askAssignWhenUnsure : row.ask_assign_when_unsure === true,
    askUnknownAnswers: row.ask_unknown_answers === undefined ? DECISION_DEFAULTS.askUnknownAnswers : row.ask_unknown_answers === true,
    escalateAfterMinutes: clampInt(row.escalate_after_minutes, LIMITS.escalate.min, LIMITS.escalate.max, DECISION_DEFAULTS.escalateAfterMinutes),
    defaultAfterMinutes: clampInt(row.default_after_minutes, LIMITS.defaultAfter.min, LIMITS.defaultAfter.max, DECISION_DEFAULTS.defaultAfterMinutes),
    batchMinutes: clampInt(row.batch_minutes, LIMITS.batch.min, LIMITS.batch.max, DECISION_DEFAULTS.batchMinutes),
    handoverCustomerMessage: row.handover_customer_message === undefined ? DECISION_DEFAULTS.handoverCustomerMessage : row.handover_customer_message === true,
  }
}

/** Reads a workspace's settings. A table that is not migrated yet means "off". */
export async function readDecisionSettings(accountId: string): Promise<DecisionSettings> {
  try {
    const row = await prisma.leadAgentSettings.findUnique({ where: { account_id: accountId } })
    return decisionSettingsFromRow(row as unknown as Record<string, unknown> | null)
  } catch (err) {
    console.error('[lead-agent] could not read the decision settings:', err instanceof Error ? err.message : err)
    return { ...DECISION_DEFAULTS }
  }
}

/** The API's field names (the column names), allow-listed one by one. */
export const DECISION_PATCH_FIELDS = [
  'decisions_enabled', 'ask_new_chat_leads', 'ask_assign_when_unsure', 'ask_unknown_answers',
  'escalate_after_minutes', 'default_after_minutes', 'batch_minutes', 'handover_customer_message',
] as const

export type DecisionPatchResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; error: string }

const isInt = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max

/**
 * Validates the decision fields of a PATCH body and copies them one by one.
 * `current` is what is saved now, so "give up after" can be checked against
 * "ask supervisors after" even when only one of them is sent.
 */
export function parseDecisionPatch(body: Record<string, unknown>, current: DecisionSettings): DecisionPatchResult {
  const data: Record<string, unknown> = {}
  const bool = (key: string, label: string): string | null => {
    if (body[key] === undefined) return null
    if (typeof body[key] !== 'boolean') return `${label} must be on or off.`
    data[key] = body[key]
    return null
  }
  const err = bool('decisions_enabled', 'Decisions when stuck') ?? bool('ask_assign_when_unsure', 'Ask who gets a lead') ?? bool('ask_unknown_answers', 'Ask when the AI cannot answer') ?? bool('handover_customer_message', 'Tell the customer who will help')
  if (err) return { ok: false, error: err }

  if (body.ask_new_chat_leads !== undefined) {
    if (typeof body.ask_new_chat_leads !== 'string' || !(ASK_NEW_CHAT_VALUES as readonly string[]).includes(body.ask_new_chat_leads)) {
      return { ok: false, error: 'New chats: choose Off, Ask when unsure, or Create when sure.' }
    }
    data.ask_new_chat_leads = body.ask_new_chat_leads
  }
  if (body.escalate_after_minutes !== undefined) {
    if (!isInt(body.escalate_after_minutes, LIMITS.escalate.min, LIMITS.escalate.max)) {
      return { ok: false, error: `Ask supervisors after must be a whole number of minutes from ${LIMITS.escalate.min} to ${LIMITS.escalate.max}.` }
    }
    data.escalate_after_minutes = body.escalate_after_minutes
  }
  if (body.default_after_minutes !== undefined) {
    if (!isInt(body.default_after_minutes, LIMITS.defaultAfter.min, LIMITS.defaultAfter.max)) {
      return { ok: false, error: `Give up after must be a whole number of minutes from ${LIMITS.defaultAfter.min} to ${LIMITS.defaultAfter.max}.` }
    }
    data.default_after_minutes = body.default_after_minutes
  }
  if (body.batch_minutes !== undefined) {
    if (!isInt(body.batch_minutes, LIMITS.batch.min, LIMITS.batch.max)) {
      return { ok: false, error: `Batch every must be a whole number of minutes from ${LIMITS.batch.min} to ${LIMITS.batch.max}.` }
    }
    data.batch_minutes = body.batch_minutes
  }
  const esc = (data.escalate_after_minutes as number | undefined) ?? current.escalateAfterMinutes
  const def = (data.default_after_minutes as number | undefined) ?? current.defaultAfterMinutes
  if ((data.escalate_after_minutes !== undefined || data.default_after_minutes !== undefined) && def <= esc) {
    return { ok: false, error: 'Give up after must be longer than Ask supervisors after, so supervisors get a chance to answer.' }
  }
  return { ok: true, data }
}
