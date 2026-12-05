import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import { resumeDueAutomationRuns } from '@/lib/automations/resume-due'

// See chatbot/cron/route.ts — reading `request.headers` directly doesn't
// signal Next.js to treat this route as dynamic, so it can get statically
// cached at build time and freeze on whatever response the first request
// got. Force it dynamic so it actually re-runs on every call.
export const dynamic = 'force-dynamic'

/**
 * Drain due `automation_pending_executions` rows on demand. The server
 * already does this every minute (server.ts → lib/automations/resume-due),
 * so this outside trigger is optional. Requires a shared secret via the
 * `x-cron-secret` header to match `AUTOMATION_CRON_SECRET`.
 *
 * The claim step (status = 'running') serves as a simple lock so
 * overlapping invocations don't double-process rows.
 */
export async function GET(request: Request) {
  const expected = process.env.AUTOMATION_CRON_SECRET
  if (!expected) {
    return NextResponse.json({ error: 'cron not configured' }, { status: 503 })
  }
  // Compared in constant time, like the other crons: `!==` stops at the
  // first differing character, which leaks the secret's prefix by timing.
  const supplied = Buffer.from(request.headers.get('x-cron-secret') ?? '')
  const want = Buffer.from(expected)
  if (supplied.length !== want.length || !timingSafeEqual(supplied, want)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const processed = await resumeDueAutomationRuns(new Date())
    return NextResponse.json({ processed })
  } catch (err) {
    console.error('[automations-cron]', err)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
