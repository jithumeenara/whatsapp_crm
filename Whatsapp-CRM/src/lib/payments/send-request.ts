import { randomUUID } from 'node:crypto'
import { prisma } from '@/lib/db'
import { decrypt } from '@/lib/whatsapp/encryption'
import { resolveWhatsAppConfig, NoWhatsAppConfigError } from '@/lib/whatsapp/resolve-config'
import { sendOrderDetailsMessage, buildUpiIntentLink } from '@/lib/whatsapp/payments-api'
import { createRazorpayPaymentLink } from '@/lib/whatsapp/payment-gateways/razorpay'
import { sendCtaUrlButton } from '@/lib/whatsapp/meta-api'
import { createPhonePePaymentLink, parsePhonePeCredentials, PhonePeError } from '@/lib/payments/phonepe'
import { emitToAccount } from '@/lib/socket'

/**
 * Sends a WhatsApp payment request (Razorpay order_details invoice, or a
 * PhonePe "Pay" link) for one conversation. Shared by the Inbox's
 * payment dialog (POST /api/whatsapp/send-payment-request) and the Lead AI
 * payment-link card (step 7d-2). The caller checks who may send it and
 * that the conversation belongs to the account; this checks the amount,
 * the number's gateway, and records the WhatsAppPayment + Message rows.
 */

/** How long a PhonePe link stays payable. PhonePe allows up to 45 days;
 *  a week covers "I'll pay tonight" without leaving old links open. */
const PHONEPE_LINK_LIFETIME_MS = 7 * 24 * 60 * 60_000

/** Highest amount one request may ask for (rupees). */
export const MAX_PAYMENT_AMOUNT = 10_000_000

export type SendPaymentResult =
  | { ok: true; referenceId: string; paymentId: string; messageId: string; gateway: 'razorpay' | 'phonepe' }
  | { ok: false; status: number; error: string }

/** A usable rupee amount: finite, above zero, at most two decimals, capped. */
export function validPaymentAmount(amount: unknown): amount is number {
  return typeof amount === 'number' && Number.isFinite(amount) && amount > 0 && amount <= MAX_PAYMENT_AMOUNT
    && Math.abs(amount * 100 - Math.round(amount * 100)) < 1e-6
}

/** The gateway connected to the WhatsApp number this conversation uses, or null. */
export async function paymentGatewayFor(accountId: string, conversationId: string): Promise<'razorpay' | 'phonepe' | null> {
  try {
    const waConfig = await resolveWhatsAppConfig({ accountId, conversationId })
    const g = await prisma.paymentGatewayConfig.findUnique({ where: { whatsapp_config_id: waConfig.id }, select: { gateway: true } })
    return g?.gateway === 'razorpay' || g?.gateway === 'phonepe' ? g.gateway : null
  } catch {
    return null
  }
}

export async function sendPaymentRequest(args: {
  accountId: string
  /** The staff member sending (or approving) it; null is never used today. */
  userId: string
  conversationId: string
  contact: { id: string; phone: string | null; name: string | null }
  amount: number
  description: string
}): Promise<SendPaymentResult> {
  const { accountId, userId, conversationId, amount } = args
  if (!validPaymentAmount(amount)) return { ok: false, status: 400, error: 'Enter an amount above zero, with at most two decimals.' }
  const phone = args.contact.phone
  if (!phone) return { ok: false, status: 400, error: 'Contact has no phone number' }
  const description = (args.description.trim() || 'Payment request').slice(0, 200)

  let waConfig
  try {
    waConfig = await resolveWhatsAppConfig({ accountId, conversationId })
  } catch (err) {
    if (err instanceof NoWhatsAppConfigError) return { ok: false, status: 400, error: 'WhatsApp not configured.' }
    throw err
  }

  const gatewayConfig = await prisma.paymentGatewayConfig.findUnique({ where: { whatsapp_config_id: waConfig.id } })
  if (!gatewayConfig) {
    return { ok: false, status: 400, error: 'No payment gateway connected for this number. Connect one in Settings > Payments first.' }
  }
  if (gatewayConfig.gateway === 'phonepe') {
    return sendPhonePe({
      accountId, userId, conversationId,
      contact: { id: args.contact.id, phone, name: args.contact.name },
      waConfig: { id: waConfig.id, phoneNumberId: waConfig.phone_number_id, accessToken: waConfig.access_token },
      credentialsJson: decrypt(gatewayConfig.credentials as string),
      amount, description,
    })
  }
  if (gatewayConfig.gateway !== 'razorpay') {
    return { ok: false, status: 400, error: `No adapter built for ${gatewayConfig.gateway} yet — only Razorpay can send today.` }
  }

  let keyId: string, keySecret: string
  try {
    const keys = JSON.parse(decrypt(gatewayConfig.credentials as string)) as { key_id?: unknown; key_secret?: unknown }
    if (typeof keys.key_id !== 'string' || typeof keys.key_secret !== 'string' || !keys.key_id || !keys.key_secret) throw new Error('incomplete')
    keyId = keys.key_id
    keySecret = keys.key_secret
  } catch (err) {
    console.error('[payments] razorpay keys unreadable', err instanceof Error ? err.message : err)
    return { ok: false, status: 400, error: 'The saved Razorpay keys could not be read. Save them again in Settings > Payments.' }
  }

  const referenceId = `wa-${randomUUID().slice(0, 12)}`
  const paymentRecord = await prisma.whatsAppPayment.create({
    data: {
      account_id: accountId,
      whatsapp_config_id: waConfig.id,
      conversation_id: conversationId,
      contact_id: args.contact.id,
      wa_order_message_id: `pending-${randomUUID()}`, // replaced once Meta returns a real wamid, below
      reference_id: referenceId,
      amount,
      currency: 'INR',
      status: 'pending',
    },
  })

  let paymentLink: string
  try {
    // Razorpay's own webhook (src/app/api/whatsapp/payments/webhook)
    // identifies this payment by `referenceId` echoed back in the
    // webhook payload — no per-payment callback/webhook URL needed.
    const link = await createRazorpayPaymentLink({
      credentials: { keyId, keySecret },
      amount,
      currency: 'INR',
      referenceId,
      description,
      customerPhone: phone,
    })
    paymentLink = gatewayConfig.vpa
      ? buildUpiIntentLink({ vpa: gatewayConfig.vpa, payeeName: description, amount, referenceId })
      : link.shortUrl
  } catch (err) {
    await prisma.whatsAppPayment.update({ where: { id: paymentRecord.id }, data: { status: 'failed' } })
    console.error('[payments] razorpay link failed', err)
    return { ok: false, status: 502, error: err instanceof Error ? err.message : 'Failed to create the payment link.' }
  }

  let messageId: string
  try {
    const result = await sendOrderDetailsMessage({
      phoneNumberId: waConfig.phone_number_id,
      accessToken: decrypt(waConfig.access_token),
      to: phone,
      referenceId,
      items: [{ retailerId: referenceId, name: description, amount, quantity: 1 }],
      currency: 'INR',
      totalAmount: amount,
      paymentLink,
    })
    messageId = result.messageId
  } catch (err) {
    await prisma.whatsAppPayment.update({ where: { id: paymentRecord.id }, data: { status: 'failed' } })
    const message = err instanceof Error ? err.message : 'Meta rejected the payment request.'
    return {
      ok: false,
      status: 502,
      error: `${message} — if this mentions payments not being enabled, Meta hasn't yet approved the WaBiz payments case for this number.`,
    }
  }

  // It went out. From here a hiccup must never report a failure, or a retry would send the customer a second request.
  try {
    const updated = await prisma.whatsAppPayment.update({
      where: { id: paymentRecord.id },
      data: { wa_order_message_id: messageId },
    })
    emitToAccount(accountId, 'whatsapp_payment', { eventType: 'INSERT', new: updated, old: {} })
    // A Message row so this shows up in the Inbox thread like every other
    // send — the WhatsAppPayment row is this feature's own ledger.
    const preview = `Payment request: ₹${amount.toFixed(2)}${description ? ` — ${description}` : ''}`
    await saveThreadMessage({ accountId, userId, conversationId, contentType: 'payment_order_details', text: preview, preview, messageId })
  } catch (err) {
    console.error('[payments] sent, but the records could not be updated:', err instanceof Error ? err.message : err)
  }
  return { ok: true, referenceId, paymentId: paymentRecord.id, messageId, gateway: 'razorpay' }
}

async function saveThreadMessage(a: {
  accountId: string; userId: string; conversationId: string; contentType: string; text: string; preview: string; messageId: string
}) {
  const savedMsg = await prisma.message.create({
    data: {
      conversation_id: a.conversationId,
      sender_type: 'agent',
      sender_id: a.userId,
      content_type: a.contentType,
      content_text: a.text,
      message_id: a.messageId,
      status: 'sent',
    },
  })
  const lastMessageAt = new Date()
  await prisma.conversation.update({
    where: { id: a.conversationId },
    data: { last_message_text: a.preview, last_message_at: lastMessageAt },
  })
  emitToAccount(a.accountId, 'message', { eventType: 'INSERT', new: savedMsg, old: {} })
  emitToAccount(a.accountId, 'conversation', {
    eventType: 'UPDATE',
    new: { id: a.conversationId, last_message_text: a.preview, last_message_at: lastMessageAt.toISOString() },
    old: {},
  })
}

/**
 * PhonePe: a payment link in an ordinary WhatsApp message, with a "Pay"
 * button. Meta does not take PhonePe for its own in-chat payments, and a
 * link needs no approval from Meta at all — but, being an ordinary
 * message, it can only go within 24 hours of the customer's last message.
 *
 * The link's merchantOrderId is the payment's reference_id, which is how
 * PhonePe's webhook and the status sweep find it again
 * (src/lib/payments/phonepe-reconcile.ts).
 */
async function sendPhonePe(args: {
  accountId: string
  userId: string
  conversationId: string
  contact: { id: string; phone: string; name: string | null }
  waConfig: { id: string; phoneNumberId: string; accessToken: string }
  credentialsJson: string
  amount: number
  description: string
}): Promise<SendPaymentResult> {
  const credentials = parsePhonePeCredentials(args.credentialsJson)
  if (!credentials) {
    return { ok: false, status: 400, error: 'The saved PhonePe keys are incomplete. Save them again in Settings > Payments.' }
  }

  const referenceId = `wa-${randomUUID().slice(0, 12)}`
  const payment = await prisma.whatsAppPayment.create({
    data: {
      account_id: args.accountId,
      whatsapp_config_id: args.waConfig.id,
      conversation_id: args.conversationId,
      contact_id: args.contact.id,
      wa_order_message_id: `pending-${randomUUID()}`, // the real wamid replaces this once Meta accepts the message
      reference_id: referenceId,
      amount: args.amount,
      currency: 'INR',
      status: 'pending',
    },
  })

  let link
  try {
    link = await createPhonePePaymentLink({
      credentials,
      merchantOrderId: referenceId,
      amount: args.amount,
      description: args.description,
      customerPhone: args.contact.phone,
      customerName: args.contact.name ?? undefined,
      expireAt: Date.now() + PHONEPE_LINK_LIFETIME_MS,
    })
  } catch (err) {
    await prisma.whatsAppPayment.update({ where: { id: payment.id }, data: { status: 'failed' } })
    console.error('[payments] phonepe link failed', err)
    return { ok: false, status: 502, error: err instanceof PhonePeError ? err.message : 'Could not reach PhonePe.' }
  }

  const rupees = `₹${args.amount.toFixed(2)}`
  const what = args.description.slice(0, 200)
  const bodyText =
    `Payment request: ${rupees}${what ? ` — ${what}` : ''}\n\n` +
    'Tap Pay to pay securely on PhonePe — UPI, card or net banking. The link is valid for 7 days.'
  const button = `Pay ${rupees}`.length <= 20 ? `Pay ${rupees}` : 'Pay now'

  let messageId: string
  try {
    const result = await sendCtaUrlButton({
      phoneNumberId: args.waConfig.phoneNumberId,
      accessToken: decrypt(args.waConfig.accessToken),
      to: args.contact.phone,
      bodyText,
      displayText: button,
      url: link.paylinkUrl,
      footerText: 'Secured by PhonePe',
    })
    messageId = result.messageId
  } catch (err) {
    await prisma.whatsAppPayment.update({ where: { id: payment.id }, data: { status: 'failed' } })
    const message = err instanceof Error ? err.message : 'WhatsApp did not accept the message.'
    return {
      ok: false,
      status: 502,
      error: `${message} — a payment link is an ordinary message, so it can only be sent within 24 hours of the customer's last message.`,
    }
  }

  // It went out. From here a hiccup must never report a failure, or a retry would send the customer a second link.
  try {
    const updated = await prisma.whatsAppPayment.update({
      where: { id: payment.id },
      data: {
        wa_order_message_id: messageId,
        raw_payload: { gateway: 'phonepe', paylink_order_id: link.orderId, expire_at: link.expireAt },
      },
    })
    emitToAccount(args.accountId, 'whatsapp_payment', { eventType: 'INSERT', new: updated, old: {} })
    // The link is in the thread for the agent too, so it can be read out or
    // re-sent; it is the same link the customer was given, and grants
    // nothing but paying this amount.
    const preview = `Payment request: ${rupees}${what ? ` — ${what}` : ''}`
    await saveThreadMessage({
      accountId: args.accountId, userId: args.userId, conversationId: args.conversationId,
      contentType: 'interactive', text: `${bodyText}\n${link.paylinkUrl}`, preview, messageId,
    })
  } catch (err) {
    console.error('[payments] sent, but the records could not be updated:', err instanceof Error ? err.message : err)
  }
  return { ok: true, referenceId, paymentId: payment.id, messageId, gateway: 'phonepe' }
}
