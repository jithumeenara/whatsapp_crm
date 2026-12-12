import { describe, expect, it, vi } from 'vitest'
import { sendKeepingAlert } from './telegram-send'

const markup = { inline_keyboard: [[{ text: 'Open', url: 'https://crm.example.com/x' }]] }

describe('sendKeepingAlert', () => {
  it('sends once when Telegram accepts the button', async () => {
    const call = vi.fn(async () => ({ ok: true }))
    await sendKeepingAlert(call, { chat_id: '1', text: 'hi', reply_markup: markup })
    expect(call).toHaveBeenCalledTimes(1)
  })

  it('on a 400 retries once without the button, so the alert is not lost, and logs the first failure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const call = vi.fn(async (b: Record<string, unknown>) => {
      if (b.reply_markup) throw Object.assign(new Error('BUTTON_URL_INVALID'), { status: 400 })
      return { ok: true }
    })
    await sendKeepingAlert(call, { chat_id: '1', text: 'hi', reply_markup: markup })
    expect(call).toHaveBeenCalledTimes(2)
    expect(call.mock.calls[1][0]).toEqual({ chat_id: '1', text: 'hi' })
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('does not retry other errors (blocked bot, busy Telegram)', async () => {
    const call = vi.fn(async () => { throw Object.assign(new Error('forbidden'), { status: 403 }) })
    await expect(sendKeepingAlert(call, { chat_id: '1', text: 'hi', reply_markup: markup })).rejects.toThrow('forbidden')
    expect(call).toHaveBeenCalledTimes(1)
  })

  it('a 400 with no button is not retried', async () => {
    const call = vi.fn(async () => { throw Object.assign(new Error('bad'), { status: 400 }) })
    await expect(sendKeepingAlert(call, { chat_id: '1', text: 'hi' })).rejects.toThrow('bad')
    expect(call).toHaveBeenCalledTimes(1)
  })
})
