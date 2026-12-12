import { describe, expect, it } from 'vitest'
import { clientIpKey64, ipv6Group64 } from './client-ip'

describe('limits by IPv6 /64 (a rotating address inside one network must not get fresh guesses)', () => {
  it('addresses in the same /64 share a key, however they are written', () => {
    const a = ipv6Group64('2001:db8:abcd:12::1')
    expect(a).toBe(ipv6Group64('2001:0db8:abcd:0012:ffff:eeee:dddd:cccc'))
    expect(a).toBe(ipv6Group64('2001:DB8:ABCD:12:0:0:0:99'))
    expect(a).toBe('2001:db8:abcd:12::/64')
  })

  it('a different /64 is a different key', () => {
    expect(ipv6Group64('2001:db8:abcd:13::1')).not.toBe(ipv6Group64('2001:db8:abcd:12::1'))
  })

  it('compressed forms expand correctly', () => {
    expect(ipv6Group64('::1')).toBe('0:0:0:0::/64')
    expect(ipv6Group64('fe80::1234:5678')).toBe('fe80:0:0:0::/64')
    expect(ipv6Group64('2001:db8::')).toBe('2001:db8:0:0::/64')
  })

  it('IPv4, IPv4-mapped, unknown and junk are left alone', () => {
    expect(ipv6Group64('203.0.113.9')).toBe('203.0.113.9')
    expect(ipv6Group64('::ffff:203.0.113.9')).toBe('::ffff:203.0.113.9')
    expect(ipv6Group64('unknown')).toBe('unknown')
    expect(ipv6Group64('not:an:ip:::::::')).toBe('not:an:ip:::::::')
    expect(ipv6Group64('')).toBe('')
  })

  it('reads the key from the request headers', () => {
    expect(clientIpKey64(new Headers({ 'x-real-ip': '2001:db8:1:2:3:4:5:6' }))).toBe('2001:db8:1:2::/64')
    expect(clientIpKey64(new Headers())).toBe('unknown')
  })
})
