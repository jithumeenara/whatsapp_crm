import { describe, expect, it, vi } from 'vitest'

// Step 7d-3: a Razorpay "paid" tells the Lead AI once (note, owner told, Mark won offered).
const h = vi.hoisted(() => ({
  payment: {
    id: 'p1', reference_id: 'ref-1', status: 'pending', whatsapp_config_id: 'w1', account_id: 'a1',
    conversation_id: null, contact_id: 'k1', gateway_transaction_id: null as string | null, amount: 500,
  } as Record<string, unknown>,
  paid: vi.fn(async () => {}),
}))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => v }))
vi.mock('@/lib/whatsapp/payment-gateways/razorpay', () => ({ verifyRazorpayWebhookSignature: () => true }))
vi.mock('@/lib/whatsapp/payments-api', () => ({ sendOrderStatusMessage: async () => {} }))
vi.mock('@/lib/socket', () => ({ emitToAccount: () => {} }))
vi.mock('@/lib/lead-agent/paid', () => ({ onPaymentCompleted: h.paid }))
vi.mock('@/lib/db', () => ({
  prisma: {
    whatsAppPayment: {
      findUnique: async () => ({ ...h.payment }),
      updateMany: async (a: { where: { status?: { not?: string } }; data: Record<string, unknown> }) => {
        if (a.where.status?.not !== undefined && h.payment.status === a.where.status.not) return { count: 0 }
        Object.assign(h.payment, a.data)
        return { count: 1 }
      },
      findFirst: async () => ({ ...h.payment }),
    },
    paymentGatewayConfig: { findUnique: async () => ({ gateway: 'razorpay', credentials: JSON.stringify({ key_id: 'k', key_secret: 's' }) }) },
  },
}))

import { POST } from './route'

const body = (status: string) => JSON.stringify({
  event: 'payment_link.paid',
  payload: { payment_link: { entity: { reference_id: 'ref-1', status } }, payment: { entity: { id: 'pay_X' } } },
})
const deliver = (status = 'paid') => POST(new Request('http://x/api/whatsapp/payments/webhook', { method: 'POST', body: body(status), headers: { 'x-razorpay-signature': 'sig' } }))

describe('Razorpay paid -> Lead AI', () => {
  it('paid, delivered twice: the Lead AI is told once, for this payment', async () => {
    await deliver(); await deliver()
    await new Promise((r) => setTimeout(r, 20))
    expect(h.paid).toHaveBeenCalledTimes(1)
    expect(h.paid).toHaveBeenCalledWith('p1')
  })
  it('expired: not told', async () => {
    h.paid.mockClear(); h.payment.status = 'pending'
    await deliver('expired')
    await new Promise((r) => setTimeout(r, 20))
    expect(h.paid).not.toHaveBeenCalled()
  })
})
