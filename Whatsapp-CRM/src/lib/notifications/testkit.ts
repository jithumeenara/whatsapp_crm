/* eslint-disable @typescript-eslint/no-explicit-any -- a loose in-memory stand-in for Prisma, for tests only */
/**
 * A tiny in-memory stand-in for the Prisma tables behind member alerts, for
 * tests. It understands the where-shapes the code uses: plain equality,
 * { gt, lt, not }, NOT and OR. It is a test helper, never imported by the app.
 */
import { Prisma } from '@prisma/client'
import { randomUUID } from 'node:crypto'

type Row = Record<string, any>

function cmp(value: any, cond: any): boolean {
  if (cond !== null && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond)) {
    if ('gt' in cond && !(value != null && value > cond.gt)) return false
    if ('lt' in cond && !(value != null && value < cond.lt)) return false
    if ('not' in cond) {
      if (cond.not === null ? value == null : value === cond.not) return false
    }
    if ('in' in cond && !cond.in.includes(value)) return false
    return true
  }
  if (cond instanceof Date) return value instanceof Date && value.getTime() === cond.getTime()
  return value === cond
}

export function matches(row: Row, where: any): boolean {
  if (!where) return true
  for (const [k, cond] of Object.entries(where)) {
    if (k === 'OR') {
      if (!(cond as any[]).some((w) => matches(row, w))) return false
    } else if (k === 'NOT') {
      if (matches(row, cond)) return false
    } else if (k === 'AND') {
      if (!(cond as any[]).every((w) => matches(row, w))) return false
    } else if (!cmp(row[k], cond)) return false
  }
  return true
}

function dup() {
  return new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' })
}

function table(name: string, defaults: () => Row, unique: string[][]) {
  const rows: Row[] = []
  const api = {
    rows,
    async findFirst({ where, orderBy }: any = {}) {
      const found = rows.filter((r) => matches(r, where))
      if (orderBy?.updated_at === 'desc') found.sort((a, b) => b.updated_at - a.updated_at)
      return found[0] ?? null
    },
    async findUnique({ where }: any) {
      const flat: Row = {}
      for (const [k, v] of Object.entries(where)) {
        if (v && typeof v === 'object' && !(v instanceof Date)) Object.assign(flat, v)
        else flat[k] = v
      }
      return rows.find((r) => matches(r, flat)) ?? null
    },
    async findMany({ where, take, orderBy }: any = {}) {
      let found = rows.filter((r) => matches(r, where))
      if (Array.isArray(orderBy)) found = found.sort((a, b) => b.created_at - a.created_at)
      return found.slice(0, take ?? 10_000)
    },
    async count({ where }: any = {}) {
      return rows.filter((r) => matches(r, where)).length
    },
    async create({ data }: any) {
      const row = { ...defaults(), ...data }
      for (const cols of unique) {
        if (rows.some((r) => cols.every((c) => r[c] != null && r[c] === row[c]))) throw dup()
      }
      rows.push(row)
      return row
    },
    async updateMany({ where, data }: any) {
      let count = 0
      for (const r of rows) {
        if (!matches(r, where)) continue
        const next = { ...r, ...data }
        for (const cols of unique) {
          if (rows.some((o) => o !== r && cols.every((c) => next[c] != null && next[c] === o[c]))) throw dup()
        }
        Object.assign(r, data, { updated_at: new Date() })
        count++
      }
      return { count }
    },
    async deleteMany({ where }: any) {
      let count = 0
      for (let i = rows.length - 1; i >= 0; i--) {
        if (matches(rows[i], where)) {
          rows.splice(i, 1)
          count++
        }
      }
      return { count }
    },
    async upsert({ where, create, update }: any) {
      const existing = await api.findUnique({ where })
      if (existing) {
        Object.assign(existing, update, { updated_at: new Date() })
        return existing
      }
      return api.create({ data: create })
    },
  }
  void name
  return api
}

export function makeFakeDb() {
  const links = table('link', () => ({ id: randomUUID(), kinds: {}, quiet_outside_hours: false, telegram_user_id: null, telegram_chat_id: null, telegram_name: null, code_hash: null, code_expires_at: null, verified_at: null, last_failed_at: null, last_error: null, created_at: new Date(), updated_at: new Date() }), [['account_id', 'user_id'], ['account_id', 'telegram_user_id']])
  const notifications = table('note', () => ({ id: randomUUID(), read_at: null, link: null, lead_id: null, conversation_id: null, urgent: false, body: '', telegram_status: 'skipped', created_at: new Date(Date.now() + Math.random()) }), [['account_id', 'user_id', 'dedupe_key']])
  const profiles = table('profile', () => ({ account_role: 'agent', full_name: null, working_hours: null }), [])
  const bots = table('bot', () => ({ status: 'connected' }), [])
  const companies = table('company', () => ({}), [])
  const accounts = table('account', () => ({}), [])
  // The alert list's one raw query: [account, user, (cursor time, cursor id)?, limit + 1].
  const queryRaw = async (q: { sql: string; values: any[] }) => {
    if (!/FROM member_notifications/.test(q.sql)) throw new Error('unexpected raw query in the fake database')
    const [account, user, ...rest] = q.values
    const limit = rest[rest.length - 1] as number
    const cursor = rest.length === 3 ? { at: rest[0] as string, id: rest[1] as string } : null
    const micro = (d: Date) => d.toISOString().replace('Z', '000Z')
    return notifications.rows
      .filter((r) => r.account_id === account && r.user_id === user)
      .map((r): Row => ({ ...r, cursor_at: micro(r.created_at) }))
      .filter((r) => !cursor || r.cursor_at < cursor.at || (r.cursor_at === cursor.at && r.id < cursor.id))
      .sort((x, y) => (x.cursor_at === y.cursor_at ? (x.id < y.id ? 1 : -1) : x.cursor_at < y.cursor_at ? 1 : -1))
      .slice(0, limit)
  }
  const prisma = {
    $queryRaw: queryRaw,
    memberTelegramLink: links,
    memberNotification: notifications,
    profile: profiles,
    telegramBot: bots,
    companyProfile: companies,
    account: accounts,
  }
  return { prisma, links, notifications, profiles, bots, companies, accounts }
}

export const ACC = '11111111-1111-4111-8111-111111111111'
export const ACC2 = '22222222-2222-4222-8222-222222222222'
export const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
export const USER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
