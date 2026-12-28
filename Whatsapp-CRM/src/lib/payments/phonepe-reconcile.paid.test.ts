import { describe, expect, it, vi } from 'vitest'

// Step 7d-3: a PhonePe payment settled as paid tells the Lead AI once.
const h = vi.hoisted(() => ({
  payment: { id: 'p1', reference_id: 'ref-1', status: 'pending', whatsapp_config_id: 'w1', account_id: 'a1', conversation_id: null, contact_id: null, amount: 500, gateway_transaction_id: null } as Record<string, unknown>,
  state: 'COMPLETED',
  paid: vi.fn(async () => {}),
}))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => v }))
vi.mock('@/lib/whatsapp/meta-api', () => ({ sendTextMessage: async () => ({ messageId: 'm' }) }))
vi.mock('@/lib/socket', () => ({ emitToAccount: () => {} }))
vi.mock('@/lib/audit/actors', () => ({ jobFailed: () => {}, jobWrote: () => {}, paymentPaid: () => Promise.resolve() }))
vi.mock('@/lib/lead-agent/paid', () => ({ onPaymentCompleted: h.paid }))
vi.mock('./phonepe', () => ({
  parsePhonePeCredentials: () => ({ clientId: 'c' }),
  getPhonePeLinkStatus: async () => ({ state: h.state, amount: 50000, transactionId: 't1', paymentMode: 'UPI' }),
  paymentStatusFor: (s: string) => (s === 'COMPLETED' ? 'completed' : s === 'FAILED' ? 'failed' : 'pending'),
  toPaise: (n: number) => Math.round(n * 100),
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    whatsAppPayment: {
      findUnique: async () => ({ ...h.payment }),
      update: async () => ({}),
      updateMany: async (a: { where: { status?: string }; data: Record<string, unknown> }) => {
        if (a.where.status && h.payment.status !== a.where.status) return { count: 0 }
        Object.assign(h.payment, a.data)
        return { count: 1 }
      },
    },
    paymentGatewayConfig: { findUnique: async () => ({ gateway: 'phonepe', credentials: '{}' }) },
  },
}))

import { reconcilePhonePePayment } from './phonepe-reconcile'

describe('PhonePe paid -> Lead AI', () => {
  it('completed: told once, even when the webhook and the sweep both check', async () => {
    expect(await reconcilePhonePePayment('p1', 'webhook')).toBe('completed')
    expect(await reconcilePhonePePayment('p1', 'sweep')).toBe('skipped')
    await new Promise((r) => setTimeout(r, 20))
    expect(h.paid).toHaveBeenCalledTimes(1)
    expect(h.paid).toHaveBeenCalledWith('p1')
  })
  it('failed: not told', async () => {
    h.paid.mockClear(); h.payment.status = 'pending'; h.state = 'FAILED'
    await reconcilePhonePePayment('p1')
    await new Promise((r) => setTimeout(r, 20))
    expect(h.paid).not.toHaveBeenCalled()
  })
})
