import { beforeEach, describe, expect, it, vi } from 'vitest'

// Per-number team: a new chat goes to the next teammate in turn, only to
// someone still in this workspace, and only when nobody is assigned yet.

const A = '11111111-1111-1111-1111-111111111111'
const B = '22222222-2222-2222-2222-222222222222'
const GONE = '33333333-3333-3333-3333-333333333333'

const h = vi.hoisted(() => ({ idx: -1, mode: 'round_robin', team: [] as string[], members: [] as string[], updates: [] as Array<{ where: unknown; data: unknown }>, assigned: false }))

vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: async (s: TemplateStringsArray, ...v: unknown[]) => {
      const sql = s.join('?')
      if (sql.includes('SELECT assign_mode')) return [{ assign_mode: h.mode, team_user_ids: h.team, ai_persona: 'Admissions desk' }]
      if (sql.includes('UPDATE whatsapp_number_settings')) { const len = Number(v[0]); h.idx = (h.idx + 1) % len; return [{ idx: h.idx }] }
      if (sql.includes('JOIN whatsapp_number_settings')) return [{ ai_persona: '  Admissions desk, Malayalam first  ' }]
      return []
    },
    profile: { findMany: async () => h.members.map((user_id) => ({ user_id })) },
    conversation: { updateMany: async (a: { where: unknown; data: unknown }) => { h.updates.push(a); return { count: h.assigned ? 0 : 1 } } },
  },
}))

import { assignByNumber, personaForConversation } from './number-settings'

beforeEach(() => { h.idx = -1; h.mode = 'round_robin'; h.team = [A, GONE, B]; h.members = [A, B]; h.updates = []; h.assigned = false })

describe('assignByNumber', () => {
  it('takes turns among teammates still in the workspace', async () => {
    expect(await assignByNumber('acc', 'cfg', 'c1')).toBe(A)
    expect(await assignByNumber('acc', 'cfg', 'c2')).toBe(B)
    expect(await assignByNumber('acc', 'cfg', 'c3')).toBe(A)
  })
  it('only when nobody is assigned yet, and scoped to the workspace', async () => {
    h.assigned = true
    expect(await assignByNumber('acc', 'cfg', 'c1')).toBeNull()
    expect(h.updates[0]).toMatchObject({ where: { id: 'c1', account_id: 'acc', assigned_agent_id: null } })
  })
  it('does nothing when the number is not set to take turns', async () => {
    h.mode = 'none'
    expect(await assignByNumber('acc', 'cfg', 'c1')).toBeNull()
    expect(h.updates).toEqual([])
  })
  it('the persona for the chat’s number, trimmed', async () => {
    expect(await personaForConversation('acc', 'c1')).toBe('Admissions desk, Malayalam first')
  })
})
