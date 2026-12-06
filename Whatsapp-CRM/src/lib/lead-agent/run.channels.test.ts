import { describe, expect, it, vi } from 'vitest'
import { runLead, type RunDeps } from './run'
import type { LeadFacts } from './plan'
import type { SendFacts } from './limits'

const facts: LeadFacts = {
  status: 'new', assignedTo: 'u1', lost: false, won: false, score: 'warm', hoursUntouched: 30, slaWarnHours: 24, slaBreachHours: 72,
  hasPendingFollowUp: true, customerMessages: 3, lastSender: 'agent', hoursSinceLastMessage: 30, qualifiedRecently: true,
}
const base: Omit<SendFacts, 'mode'> = {
  optInStatus: 'opted_in', doNotDisturb: false, leadStatus: 'new', leadLost: false, leadWon: false, inWorkingHours: true,
  windowOpen: true, kind: 'text', hasApprovedTemplate: false, lastSender: 'agent', humanActiveRecently: false,
  customerRepliedSinceAuto: false, sentToLeadLast24h: 0, sentToLeadLast7d: 0, sentTodayInWorkspace: 0, dailyCap: 50,
}

function deps(channel: string, sendFacts: Omit<SendFacts, 'mode'>) {
  return {
    channel,
    claim: vi.fn(async (a: { action: string }) => `id-${a.action}`),
    finish: vi.fn(async () => {}),
    assess: vi.fn(async () => ({ score: 'warm' as const, reason: 'ok', language: 'English', draft: 'Hi, checking in.' })),
    assign: vi.fn(), setScore: vi.fn(), createFollowUp: vi.fn(), nudge: vi.fn(),
    timeline: vi.fn(async () => {}),
    sendFacts: vi.fn(async () => sendFacts),
    send: vi.fn(async () => {}),
    outwardOpen: vi.fn(async () => true),
    heldDraft: vi.fn(async () => null),
    claimDraft: vi.fn(async () => true),
    followUpTemplate: vi.fn(async () => ({ ok: false as const, reason: 'Instagram only allows a reply within 24 hours.' })),
  } as unknown as RunDeps & Record<string, ReturnType<typeof vi.fn>>
}

describe('the channel is recorded in the action payloads', () => {
  it('a Telegram send records telegram in the draft, the send claim and the sent record', async () => {
    const d = deps('telegram', { ...base, channel: 'telegram', customerStarted: true })
    await runLead('autopilot', facts, d)
    expect(d.send).toHaveBeenCalledWith('text', 'Hi, checking in.')
    expect(d.claim).toHaveBeenCalledWith(expect.objectContaining({ action: 'draft_message', payload: { channel: 'telegram' } }))
    expect(d.claim).toHaveBeenCalledWith(expect.objectContaining({ action: 'send_message', payload: expect.objectContaining({ channel: 'telegram' }) }))
    expect(d.finish).toHaveBeenCalledWith('id-draft_message', 'sent', expect.any(String), expect.objectContaining({ channel: 'telegram' }))
  })

  it('no channel given: WhatsApp', async () => {
    const d = deps('whatsapp', base)
    delete (d as { channel?: string }).channel
    await runLead('autopilot', facts, d)
    expect(d.claim).toHaveBeenCalledWith(expect.objectContaining({ action: 'send_message', payload: expect.objectContaining({ channel: 'whatsapp' }) }))
  })

  it('Instagram outside 24 hours: the draft is skipped with the reason, nothing is sent, the channel stays on the row', async () => {
    const d = deps('instagram', { ...base, channel: 'instagram', windowOpen: false })
    const r = await runLead('autopilot', facts, d)
    expect(d.send).not.toHaveBeenCalled()
    expect(r.logged).toContainEqual({ action: 'draft_message', status: 'skipped' })
    expect(d.finish).toHaveBeenCalledWith('id-draft_message', 'skipped', 'Instagram only allows a reply within 24 hours.')
    expect(d.claim).toHaveBeenCalledWith(expect.objectContaining({ action: 'draft_message', payload: { channel: 'instagram' } }))
  })
})
