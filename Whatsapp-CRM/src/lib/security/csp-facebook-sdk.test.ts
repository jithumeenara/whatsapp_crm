import { describe, expect, it } from 'vitest'
import { strictCsp } from './csp'

/**
 * Bug (seen live on ACSTI, 2026-11-29): Settings → Channels logged two CSP
 * errors — Meta's SDK (loaded from connect.facebook.net, which script-src
 * allows) fetches its app config from the same host, and connect-src did
 * not allow it. "Connect with Facebook" (Embedded Signup) depends on it.
 */
describe('the ENFORCED policy (next.config.ts) lets the Facebook SDK load its config', () => {
  // 4d85546 fixed only strictCsp, which is sent as Report-Only; the
  // policy browsers enforce comes from next.config.ts headers(), and the
  // error stayed on both servers after deploy.
  it('connect-src allows https://connect.facebook.net', async () => {
    const config = (await import('../../../next.config')).default
    const rules = (await config.headers?.()) ?? []
    const csp = rules.flatMap((r) => r.headers).find((h) => h.key === 'Content-Security-Policy')?.value ?? ''
    const connect = csp.split(';').map((d) => d.trim()).find((d) => d.startsWith('connect-src')) ?? ''
    expect(connect.split(' ')).toContain('https://connect.facebook.net')
  })
})

describe('CSP lets the Facebook SDK load its config', () => {
  it('connect-src allows https://connect.facebook.net', () => {
    const connect = strictCsp('n').split('; ').find((d) => d.startsWith('connect-src')) ?? ''
    expect(connect.split(' ')).toContain('https://connect.facebook.net')
  })
})
