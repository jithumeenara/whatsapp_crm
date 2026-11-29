import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/db', () => ({ prisma: {} }))

import { whatsappAlertProblem } from './alert-status'

// "AI handover alerts are not arriving": a setup that can never deliver
// must say so on the settings screen, not fail quietly at send time.

const OK = { enabled: true, numbers: ['919800000001'], template: 'staff_alert', templateApproved: true, hasWhatsAppNumber: true }

describe('whatsappAlertProblem', () => {
  it('is quiet when alerts can be sent, or are switched off', () => {
    expect(whatsappAlertProblem(OK)).toBeNull()
    expect(whatsappAlertProblem({ ...OK, enabled: false, numbers: [] })).toBeNull()
  })

  it('says when no numbers are set', () => {
    expect(whatsappAlertProblem({ ...OK, numbers: [] })).toMatch(/^No numbers set — WhatsApp alerts cannot be sent/)
    expect(whatsappAlertProblem({ ...OK, numbers: ['12'] })).toMatch(/^No numbers set/)
  })

  it('says when the chosen template is not approved', () => {
    expect(whatsappAlertProblem({ ...OK, templateApproved: false })).toMatch(/Template "staff_alert" is not approved .* cannot be sent/)
  })

  it('says when no WhatsApp number is connected', () => {
    expect(whatsappAlertProblem({ ...OK, hasWhatsAppNumber: false })).toMatch(/^No WhatsApp number connected/)
  })
})
