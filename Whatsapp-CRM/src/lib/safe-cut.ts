/**
 * Cuts text to a length without breaking an emoji in half.
 *
 * `"😀".slice(0, 1)` leaves half of the emoji (a "lone surrogate"), which
 * shows as a broken box and is rejected by some APIs. This counts characters
 * as a person does (code points) and also drops a half-emoji that was already
 * in the text. Pure.
 */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

export function cutText(v: string, max: number): string {
  const whole = String(v ?? '').replace(LONE_SURROGATE, '')
  const chars = Array.from(whole)
  return chars.length <= max ? whole : chars.slice(0, Math.max(0, max)).join('')
}
