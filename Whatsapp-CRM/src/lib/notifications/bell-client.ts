/**
 * One bell request shared by every bell on the screen.
 *
 * Bug (seen live on ACSTI, 2026-11-29): the bell is mounted up to three
 * times (mobile header, sidebar open and collapsed), each loaded twice on
 * mount and again on every page change — moving through a few pages hit
 * the route's 30-a-minute limit and the bell showed "Rate limit exceeded".
 * Calls within SHARE_MS reuse the same request; opening the bell forces a
 * fresh one.
 */

export const SHARE_MS = 5_000

type Entry<T> = { at: number; promise: Promise<T> }

export function makeSharedLoader<T>(fetcher: () => Promise<T>, now: () => number = Date.now) {
  let entry: Entry<T> | null = null
  return function load(force = false): Promise<T> {
    const t = now()
    if (!force && entry && t - entry.at < SHARE_MS) return entry.promise
    const promise = fetcher()
    const mine: Entry<T> = { at: t, promise }
    entry = mine
    // A failed request is not reused: the next caller tries again.
    promise.catch(() => { if (entry === mine) entry = null })
    return promise
  }
}
