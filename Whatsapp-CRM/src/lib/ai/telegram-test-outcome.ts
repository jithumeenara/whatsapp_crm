/**
 * What "Send test alert" (Settings → AI → Telegram alerts) tells the owner.
 *
 * It used to say only "nobody is reachable" — on ACSTI (2026-12-07) the
 * added number had never finished linking and the one Admin Chat admin was
 * outside their hours, and nothing on screen said so. This names the cause
 * and the next step. Pure, so it is testable without a bot.
 */
export interface TestNumber {
  name: string
  verified: boolean
  pending: boolean
}

export function telegramTestMessage(a: { sent: number; numbers: readonly TestNumber[]; botConnected: boolean }): string {
  if (a.sent > 0) return `Test alert sent to ${a.sent} on Telegram.`
  if (!a.botConnected) return 'Not sent: connect a Telegram bot first (Settings → Channels → Telegram).'

  const waiting = a.numbers.filter((n) => !n.verified && n.pending).map((n) => n.name)
  const expired = a.numbers.filter((n) => !n.verified && !n.pending).map((n) => n.name)
  const parts: string[] = []
  if (waiting.length) {
    parts.push(
      `${waiting.join(', ')} ${waiting.length === 1 ? 'is' : 'are'} not linked yet: open the link on that phone's Telegram, tap Start, then share the number with the button.`,
    )
  }
  if (expired.length) parts.push(`${expired.join(', ')}: the link expired — tap "New link" and send it again.`)
  if (parts.length) return `Not sent. ${parts.join(' ')} Until a number is linked, alerts go to Admin Chat admins inside their hours.`
  if (a.numbers.length === 0) {
    return 'Not sent: add a Telegram number below and link it, or switch on Admin Chat alerts for an admin inside their hours.'
  }
  return 'Not sent: nobody is reachable on Telegram right now. Check the bot is connected and the linked number has not blocked it.'
}
