/** The stored half of reply-acts.ts: no model, safe for history.ts to load. */

export interface ReplyActs {
  /** Invites them to book / order / visit / enrol / buy, or asks for what that needs. */
  offers: boolean
  /** Says someone will contact, call, reply, or check and let them know later. */
  promises: boolean
  /** Asks when to call them. */
  asksTime: boolean
  by: 'model'
}

/** Read back from stored ai_meta; anything malformed is "not read". */
export function actsFromMeta(meta: unknown): ReplyActs | null {
  const a = meta && typeof meta === 'object' ? (meta as { acts?: unknown }).acts : null
  if (!a || typeof a !== 'object' || Array.isArray(a)) return null
  const o = a as Record<string, unknown>
  if (typeof o.offers !== 'boolean' || typeof o.promises !== 'boolean' || typeof o.asksTime !== 'boolean') return null
  return { offers: o.offers, promises: o.promises, asksTime: o.asksTime, by: 'model' }
}
