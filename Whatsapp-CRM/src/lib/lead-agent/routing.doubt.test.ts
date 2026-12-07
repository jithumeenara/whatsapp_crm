import { describe, expect, it } from 'vitest'
import { routeDoubt, type RouteAgent } from './routing'

const ag = (userId: string, over: Partial<RouteAgent> = {}): RouteAgent => ({ userId, role: 'agent', online: true, onShift: true, openConversations: 0, ...over })

describe('when the router would only be guessing', () => {
  it('nobody online and on shift', () => {
    expect(routeDoubt('round_robin', undefined, [ag('a', { online: false }), ag('b', { onShift: false })])).toBe('nobody_available')
    expect(routeDoubt('least_busy', undefined, [ag('a', { online: false })])).toBe('nobody_available')
  })
  it('an owner-only business counts its owners as the team', () => {
    expect(routeDoubt('round_robin', undefined, [ag('o', { role: 'owner' })])).toBeNull()
    expect(routeDoubt('round_robin', undefined, [ag('o', { role: 'owner', online: false })])).toBe('nobody_available')
  })
  it('the chosen person is away', () => {
    expect(routeDoubt('specific', 'a', [ag('a', { online: false }), ag('b')])).toBe('chosen_person_away')
    expect(routeDoubt('specific', 'a', [ag('a'), ag('b')])).toBeNull()
  })
  it('least busy with a tie (each already busy); round robin takes turns so it never ties', () => {
    expect(routeDoubt('least_busy', undefined, [ag('a', { openConversations: 2 }), ag('b', { openConversations: 2 }), ag('c', { openConversations: 5 })])).toBe('tie')
    expect(routeDoubt('least_busy', undefined, [ag('a'), ag('b')])).toBeNull()
    expect(routeDoubt('least_busy', undefined, [ag('a', { openConversations: 1 }), ag('b', { openConversations: 2 })])).toBeNull()
    expect(routeDoubt('round_robin', undefined, [ag('a', { openConversations: 2 }), ag('b', { openConversations: 2 })])).toBeNull()
  })
  it('the pool setting is never in doubt; no people at all is not a doubt (nothing to ask about)', () => {
    expect(routeDoubt('pool', undefined, [])).toBeNull()
    expect(routeDoubt('round_robin', undefined, [])).toBeNull()
  })
})
