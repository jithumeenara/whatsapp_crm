import { beforeEach, describe, expect, it } from 'vitest'
import { signButton, verifyButton } from './tokens'

const ID = '6f1c2a40-1111-4b5e-9c3d-000000000001'
beforeEach(() => { process.env.NEXTAUTH_SECRET = 'tokens-review-secret' })

// Review fix L1: the signature covers WHICH person the button means, not only its position in the list.
describe('a button for an agent is bound to that agent', () => {
  it('verifies for the agent it was signed for and not for another', () => {
    const p = signButton({ decisionId: ID, code: 1, recipientKey: '5123456789', optionKey: 'agent:u1' })
    expect(verifyButton(p, ID, '5123456789', 'agent:u1')).toBe(1)
    expect(verifyButton(p, ID, '5123456789', 'agent:u2')).toBeNull()
  })
})
