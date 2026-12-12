/**
 * Sends a Telegram message that may carry a button (reply_markup) without a
 * rejected button ever costing the alert.
 *
 * Telegram answers 400 when a button's link is refused. Then the same message
 * is sent once more without the button, and the first failure is logged. Any
 * other error (blocked bot, busy Telegram, no network) is rethrown untouched,
 * so the caller's own handling (counts, "blocked" notes) is unchanged.
 *
 * `call` is the actual send, so every send still goes through fetch and
 * APP_ENV=development still stops it. No next/server import.
 */
export async function sendKeepingAlert(
  call: (body: Record<string, unknown>) => Promise<unknown>,
  body: Record<string, unknown>,
): Promise<unknown> {
  try {
    return await call(body)
  } catch (err) {
    const status = (err as { status?: unknown } | null)?.status
    if (!body.reply_markup || status !== 400) throw err
    console.warn('[telegram-alert] button refused, sending the alert without it:', err instanceof Error ? err.message : err)
    const { reply_markup: _dropped, ...withoutButton } = body
    void _dropped
    return call(withoutButton)
  }
}
