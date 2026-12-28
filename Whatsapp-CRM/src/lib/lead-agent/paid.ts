/**
 * Step 7d-3: a payment link sent from the Lead AI card was paid.
 *
 * The lead gets a note, its owner is told (owners and admins when nobody
 * owns it), and the card offers a one-click "Mark won". The lead is never
 * marked won here: a payment is not always the sale (an advance, a fee for
 * one part), so a person decides. Called by the Razorpay webhook and the
 * PhonePe reconcile once a payment turns completed; it never throws.
 */
import { prisma } from '@/lib/db'
import { claimAction, getAgentSettings } from './store'

export const MARK_WON_ACTION = 'mark_won'

const rupees = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`

export async function onPaymentCompleted(paymentId: string): Promise<void> {
  try {
    const payment = await prisma.whatsAppPayment.findFirst({
      where: { id: paymentId },
      select: { id: true, account_id: true, amount: true, reference_id: true, status: true },
    })
    if (!payment || payment.status !== 'completed') return
    const accountId = payment.account_id
    // Only a payment the Lead AI card sent (the card records the payment it made).
    const card = await prisma.leadAgentAction.findFirst({
      where: { account_id: accountId, action: 'payment_link', status: 'sent', payload: { path: ['payment_id'], equals: payment.id } },
      select: { id: true, lead_id: true, payload: true },
    })
    if (!card?.lead_id) return
    const lead = await prisma.lead.findFirst({
      where: { id: card.lead_id, account_id: accountId },
      select: { id: true, title: true, status: true, converted_at: true, lost_at: true, contact_id: true, assigned_to: true },
    })
    if (!lead) return

    const cardPayload = (card.payload ?? {}) as Record<string, unknown>
    const amount = Number(payment.amount)
    const what = typeof cardPayload.description === 'string' && cardPayload.description.trim() ? cardPayload.description.trim().slice(0, 80) : 'the payment link'
    const alreadyWon = Boolean(lead.converted_at)
    // The card (and its button) shows only while the Lead AI is on; then nobody is asked to mark it won.
    const agentOn = await getAgentSettings(accountId).then((st) => st.mode !== 'off').catch(() => false)
    const ask = !alreadyWon && agentOn
    const reason = alreadyWon
      ? `Paid ${rupees(amount)} for ${what}. The lead is already won.`
      : lead.lost_at
        ? `Paid ${rupees(amount)} for ${what}. This lead is closed as lost: mark it won only if this payment is the sale.`
        : `Paid ${rupees(amount)} for ${what}. If this completes the sale, mark the lead won.`

    // Once per payment: the claim is the lock (a fixed key, not one per day), so a second report of the same payment does nothing more.
    const id = await claimAction({
      accountId, leadId: lead.id, action: MARK_WON_ACTION, status: ask ? 'suggested' : 'done', reason,
      dayKey: 'paid', dedupe: payment.id,
      payload: { payment_id: payment.id, amount, description: what, reference_id: payment.reference_id, card_id: card.id },
    })
    if (!id) return

    await prisma.leadAgentAction.updateMany({
      where: { id: card.id, account_id: accountId },
      data: { payload: { ...cardPayload, paid: true, paid_at: new Date().toISOString() } },
    })
    await prisma.leadActivity.create({
      data: {
        account_id: accountId, lead_id: lead.id, contact_id: lead.contact_id, user_id: null, type: 'note',
        title: `Payment received: ${rupees(amount)}`,
        description: `For ${what}, paid through the link sent from the Lead AI card (reference ${payment.reference_id}).`,
        metadata: { source: 'lead_agent', payment_id: payment.id },
      },
    })

    const { notifyMember } = await import('@/lib/notifications/notify-member')
    const tell = (userId: string) =>
      notifyMember({
        accountId, userId, kind: 'lead_ai_decision',
        title: `Payment received: ${rupees(amount)}`,
        body: `${lead.title}: paid for ${what}.${ask ? ' Mark the lead won if this completes the sale.' : ''}`.slice(0, 180),
        link: `/leads/${lead.id}`, leadId: lead.id, dedupeKey: `payment_paid:${payment.id}`,
      }).then((r) => r.stored).catch(() => false)
    // The lead's owner; if nobody owns it, or they could not be told (no longer a member), the owners and admins.
    const toldOwner = lead.assigned_to ? await tell(lead.assigned_to) : false
    if (!toldOwner) {
      const admins = await prisma.profile.findMany({ where: { account_id: accountId, account_role: { in: ['owner', 'admin'] } }, select: { user_id: true } })
      await Promise.all(admins.filter((a) => a.user_id !== lead.assigned_to).map((a) => tell(a.user_id)))
    }
  } catch (err) {
    console.error('[lead-agent] paid payment link follow-up failed:', err instanceof Error ? err.message : err)
  }
}
