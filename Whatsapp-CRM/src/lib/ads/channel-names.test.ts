import { describe, expect, it } from 'vitest'
import { channelKey } from './performance'

describe('channelKey', () => {
  it('Facebook and Instagram lead ads are lead-form leads', () => {
    expect(channelKey('facebook_lead_ad')).toBe('lead_form')
    expect(channelKey('instagram_lead_ad')).toBe('lead_form')
  })
  it('keeps phone_app and chatbot as their own channels', () => {
    expect(channelKey('phone_app')).toBe('phone_app')
    expect(channelKey('chatbot')).toBe('chatbot')
  })
})
