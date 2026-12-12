/**
 * A real UUID check (8-4-4-4-12 hex), with no next/server import so engine
 * and sweep code can use it too. The loose `[0-9a-f-]{36}` accepted 36
 * dashes, which Postgres then rejected with a 500.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value)
}
