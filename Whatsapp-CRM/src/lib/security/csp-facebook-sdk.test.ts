import { describe, expect, it } from 'vitest'
import { strictCsp } from './csp'

/**
 * Bug (seen live on ACSTI, 2026-11-29): Settings → Channels logged two CSP
 * errors — Meta's SDK (loaded from connect.facebook.net, which script-src
 * allows) fetches its app config from the same host, and connect-src did
 * not allow it. "Connect with Facebook" (Embedded Signup) depends on it.
 */
describe('CSP lets the Facebook SDK load its config', () => {
  it('connect-src allows https://connect.facebook.net', () => {
    const connect = strictCsp('n').split('; ').find((d) => d.startsWith('connect-src')) ?? ''
    expect(connect.split(' ')).toContain('https://connect.facebook.net')
  })
})
