import { describe, expect, it } from 'vitest'
import { iconText, isImageIcon, optionText } from './label-icon'

// Bug: an uploaded image icon (data:image/...) was printed as its base64
// text inside score badges, score buttons and every lead dropdown.
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk'

describe('label icons as text', () => {
  it('an emoji stays', () => {
    expect(iconText('🔥')).toBe('🔥')
    expect(optionText({ icon: '🌡️', label: 'Warm' })).toBe('🌡️ Warm')
  })

  it('an uploaded image never becomes text', () => {
    expect(isImageIcon(PNG)).toBe(true)
    expect(iconText(PNG)).toBe('')
    expect(optionText({ icon: PNG, label: 'Hot' })).toBe('Hot')
  })

  it('no icon gives just the label', () => {
    expect(optionText({ icon: '', label: 'Cold' })).toBe('Cold')
    expect(optionText({ label: 'Cold' })).toBe('Cold')
    expect(iconText(null)).toBe('')
  })
})
