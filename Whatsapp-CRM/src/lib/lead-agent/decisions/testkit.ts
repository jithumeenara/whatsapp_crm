/**
 * A tiny in-memory stand-in for the parts of Prisma the decision tests use.
 * Test support only (imported by *.test.ts). updateMany / create are
 * synchronous inside, so two "concurrent" calls behave like two database
 * statements: exactly one conditional update can win.
 */
type Row = Record<string, unknown>

const isDate = (v: unknown): v is Date => v instanceof Date

function cmp(a: unknown, b: unknown): number {
  const x = isDate(a) ? a.getTime() : (a as number)
  const y = isDate(b) ? b.getTime() : (b as number)
  return x < y ? -1 : x > y ? 1 : 0
}

function matchValue(actual: unknown, cond: unknown): boolean {
  if (cond === null) return actual === null || actual === undefined
  if (isDate(cond)) return isDate(actual) && actual.getTime() === cond.getTime()
  if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
    const c = cond as Record<string, unknown>
    if ('in' in c) return (c.in as unknown[]).some((v) => (isDate(v) && isDate(actual) ? v.getTime() === actual.getTime() : v === actual))
    if ('not' in c) return !matchValue(actual, c.not)
    if ('lte' in c || 'lt' in c || 'gt' in c || 'gte' in c) {
      if (actual === null || actual === undefined) return false
      return (!('lte' in c) || cmp(actual, c.lte) <= 0) && (!('lt' in c) || cmp(actual, c.lt) < 0) && (!('gt' in c) || cmp(actual, c.gt) > 0) && (!('gte' in c) || cmp(actual, c.gte) >= 0)
    }
    if ('path' in c && 'equals' in c) {
      let cur: unknown = actual
      for (const k of c.path as string[]) cur = cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[k] : undefined
      return cur === c.equals
    }
    if ('equals' in c) {
      if (c.equals !== null && typeof c.equals === 'object' && c.equals.constructor?.name === 'DbNull') return actual === null || actual === undefined
      return JSON.stringify(actual ?? null) === JSON.stringify(c.equals)
    }
    if ('startsWith' in c) return typeof actual === 'string' && actual.startsWith(c.startsWith as string)
    if ('endsWith' in c) return typeof actual === 'string' && actual.endsWith(c.endsWith as string)
    return false
  }
  return actual === cond
}

function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true
  for (const [k, cond] of Object.entries(where)) {
    if (k === 'AND') { if (!(cond as Row[]).every((w) => matches(row, w))) return false; continue }
    if (k === 'OR') { if (!(cond as Row[]).some((w) => matches(row, w))) return false; continue }
    if (!matchValue(row[k], cond)) return false
  }
  return true
}

let seq = 0
const uuid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`

export class Table {
  rows: Row[] = []
  constructor(readonly name: string, private readonly unique: string[][] = [], private readonly defaults: () => Row = () => ({})) {}

  reset(rows: Row[] = []) { this.rows = rows.map((r) => ({ ...r })) }

  findFirst = async (a: { where?: Row; orderBy?: unknown; select?: unknown } = {}) => this.sorted(this.rows.filter((r) => matches(r, a.where)), a.orderBy)[0] ?? null
  findUnique = async (a: { where: Row }) => this.rows.find((r) => matches(r, a.where)) ?? null
  findMany = async (a: { where?: Row; orderBy?: unknown; take?: number; distinct?: string[]; select?: unknown } = {}) => {
    let out = this.sorted(this.rows.filter((r) => matches(r, a.where)), a.orderBy)
    if (a.distinct?.length) {
      const seen = new Set<string>()
      out = out.filter((r) => { const k = a.distinct!.map((d) => String(r[d])).join('|'); if (seen.has(k)) return false; seen.add(k); return true })
    }
    return a.take ? out.slice(0, a.take) : out
  }
  count = async (a: { where?: Row } = {}) => this.rows.filter((r) => matches(r, a.where)).length
  create = async (a: { data: Row }) => {
    const row: Row = { id: uuid(), created_at: new Date(), updated_at: new Date(), ...this.defaults(), ...a.data }
    for (const cols of this.unique) {
      if (this.rows.some((r) => cols.every((c) => r[c] === row[c]))) {
        const e = new Error('Unique constraint failed') as Error & { code: string }
        e.code = 'P2002'
        throw e
      }
    }
    this.rows.push(row)
    return row
  }
  updateMany = async (a: { where?: Row; data: Row }) => {
    const hit = this.rows.filter((r) => matches(r, a.where))
    for (const r of hit) Object.assign(r, a.data, { updated_at: new Date() })
    return { count: hit.length }
  }

  private sorted(rows: Row[], orderBy: unknown): Row[] {
    const list = Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : []
    if (list.length === 0) return rows
    return [...rows].sort((x, y) => {
      for (const o of list as Array<Record<string, unknown>>) {
        const [key, dir] = Object.entries(o)[0]
        const d = typeof dir === 'object' && dir ? (dir as { sort?: string }).sort : dir
        const c = cmp(x[key], y[key])
        if (c !== 0) return d === 'desc' ? -c : c
      }
      return 0
    })
  }
}

export const db = {
  leadAgentDecision: new Table('leadAgentDecision', [['account_id', 'dedupe_key']], () => ({
    status: 'pending', level: 'owner', urgent: false, lead_id: null, conversation_id: null, contact_id: null, recommendation: null, answer: null,
    decided_by: null, decided_via: null, decided_at: null, snooze_until: null, escalate_at: null, default_at: null, notified_at: null, batch_sent_at: null, reply_ref: null,
  })),
  profile: new Table('profile'),
  lead: new Table('lead'),
  followUp: new Table('followUp'),
  leadActivity: new Table('leadActivity'),
  leadAgentSettings: new Table('leadAgentSettings'),
  adminChatMember: new Table('adminChatMember'),
  conversation: new Table('conversation'),
  message: new Table('message'),
  contact: new Table('contact'),
  call: new Table('call'),
  leadAgentAutoRule: new Table('leadAgentAutoRule', [['account_id', 'grp']], () => ({ status: 'asked', changed_by: null, changed_at: new Date(), note: null })),
}

export function resetDb() {
  rawCalls.length = 0
  for (const t of Object.values(db)) t.reset()
}

/** SQL statements run through $executeRaw (the advisory locks), for tests that check a lock was taken. */
export const rawCalls: string[] = []

let txQueue: Promise<unknown> = Promise.resolve()

/**
 * The tables plus $executeRaw and $transaction. Transactions run one after the other, like transactions that all
 * wait on the same advisory lock (the code under test takes that lock before it reads).
 */
export const fakePrisma: Record<string, unknown> = {
  ...db,
  $executeRaw: async (sql: { strings?: string[] } | TemplateStringsArray) => {
    rawCalls.push(String((sql as { strings?: string[] }).strings?.join('?') ?? (sql as TemplateStringsArray).join('?')))
    return 0
  },
  $transaction: (fn: (tx: Record<string, unknown>) => Promise<unknown>) => {
    const run = txQueue.then(() => fn(fakePrisma))
    txQueue = run.catch(() => undefined)
    return run
  },
}

/** An open decision for tests. */
export function decisionRow(over: Row = {}): Row {
  return {
    id: uuid(), account_id: 'acc', kind: 'make_lead', status: 'pending', level: 'owner', urgent: false,
    lead_id: null, conversation_id: 'cv1', contact_id: 'ct1',
    question: {
      headline: 'Anu wrote on WhatsApp: is this a lead?',
      fields: [{ label: 'Customer', value: 'Anu' }],
      options: [
        { key: 'make_lead', label: 'Make it a lead' }, { key: 'not_lead', label: 'Not a lead' }, { key: 'write_reply', label: 'Write a reply' },
        { key: 'snooze_30', label: 'Snooze 30 min' }, { key: 'snooze_60', label: 'Snooze 1 hour' },
      ],
    },
    recommendation: null, answer: null, decided_by: null, decided_via: null, decided_at: null, snooze_until: null,
    escalate_at: null, default_at: null, notified_at: null, batch_sent_at: null, reply_ref: null,
    dedupe_key: `k-${uuid()}`, created_at: new Date('2026-12-07T09:00:00Z'), updated_at: new Date('2026-12-07T09:00:00Z'),
    ...over,
  }
}
