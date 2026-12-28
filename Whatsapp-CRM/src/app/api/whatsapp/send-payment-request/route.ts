import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { prisma } from '@/lib/db'
import { sendPaymentRequest } from '@/lib/payments/send-request'
import { audit, auditCtx } from '@/lib/audit'

/**
 * POST /api/whatsapp/send-payment-request
 * Body: { conversation_id, amount, description? }
 *
 * Sends a payment request for one conversation: a Razorpay order_details
 * invoice or a PhonePe "Pay" link, through the gateway connected to the
 * conversation's WhatsApp number (src/lib/payments/send-request.ts, shared
 * with the Lead AI payment-link card). Agents may only send in
 * conversations assigned to them.
 */
export async function POST(request: Request) {
  try {
    const ctx = await requireRole('agent')
    const body = await request.json().catch(() => ({}))
    const conversationId = typeof body?.conversation_id === 'string' ? body.conversation_id : undefined
    const amount = typeof body?.amount === 'number' ? body.amount : undefined
    const description = typeof body?.description === 'string' ? body.description : 'Payment request'

    if (!conversationId || !amount || amount <= 0) {
      return NextResponse.json({ error: 'conversation_id and a positive amount are required.' }, { status: 400 })
    }

    const conversation = await prisma.conversation.findFirst({
      where: {
        id: conversationId,
        account_id: ctx.accountId,
        ...(ctx.role === 'agent' ? { assigned_agent_id: ctx.userId } : {}),
      },
      include: { contact: { select: { id: true, phone: true, name: true } } },
    })
    if (!conversation) return NextResponse.json({ error: 'Conversation not found' }, { status: 404 })
    if (!conversation.contact?.phone) return NextResponse.json({ error: 'Contact has no phone number' }, { status: 400 })

    const sent = await sendPaymentRequest({
      accountId: ctx.accountId,
      userId: ctx.userId,
      conversationId,
      contact: conversation.contact,
      amount,
      description,
    })
    if (!sent.ok) return NextResponse.json({ error: sent.error }, { status: sent.status })

    await audit(auditCtx(request, ctx), {
      action: 'payment.link_created',
      target: { type: 'payment', id: sent.paymentId, label: sent.referenceId },
      meta: { gateway: sent.gateway, amount, currency: 'INR', conversation_id: conversationId, contact_id: conversation.contact.id },
    })
    return NextResponse.json({
      success: true,
      whatsapp_message_id: sent.messageId,
      reference_id: sent.referenceId,
      ...(sent.gateway === 'phonepe' ? { gateway: 'phonepe' } : {}),
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}
