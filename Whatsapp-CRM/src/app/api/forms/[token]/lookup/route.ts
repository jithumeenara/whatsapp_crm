import { NextResponse } from 'next/server'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { clientIpKey64 } from '@/lib/net/client-ip'
import { FORM_TOKEN, loadPublicForm } from '@/lib/data-store/public-form-server'
import { PDF_LINK_TTL_MS, signPdfLink } from '@/lib/data-store/confirmation-link'
import { lastFourFromInput, lookupScope, refFromInput } from '@/lib/data-store/confirmation-lookup'
import { isLocked, recordFailure } from '@/lib/data-store/confirmation-lockout'
import { groupKeysOf, langFor, loadRowsByRef, lookupPayload } from '@/lib/data-store/confirmation-server'
import { ensureDataStoreColumns } from '@/lib/data-store/schema'
import { publicConfirmationFound } from '@/lib/audit/actors'

/**
 * A person finds their confirmation again: the reference they were given
 * AND the last four digits of the phone number they entered on the form.
 * POST only, no login, and off unless the form's owner switched it on.
 *
 * Against guessing:
 *  - the reference alone shows nothing; the digits from the form must match,
 *    and a record whose form had no phone number cannot be found this way;
 *  - limits per address (an IPv6 network counts as one), per reference and
 *    per form, counted on every try whether or not the reference exists, and
 *    a durable count of wrong tries per reference in the database (migration
 *    224) that locks it for 24 hours after ten, right digits included;
 *  - one group member's digits open that member only; the submitter's open
 *    the batch; phones, emails, addresses and birth dates are masked;
 *  - every failure — malformed input, a form without the lookup, an unknown
 *    reference, wrong digits — is the same answer, and every try does the
 *    same work (one query, the same comparison) and takes at least as long
 *    as the floor below, so neither the words nor the clock say which it was.
 */

export const dynamic = 'force-dynamic'

const PER_IP = { limit: 10, windowMs: 10 * 60_000 }
const PER_REF = { limit: 5, windowMs: 60 * 60_000 }
const PER_FORM = { limit: 200, windowMs: 60 * 60_000 }
const MAX_BODY_BYTES = 2 * 1024
const MIN_MS = 350
const NIL = '00000000-0000-0000-0000-000000000000'
const DUMMY_REF = 'ZZZZ-ZZZZ-ZZZZ'
const NOT_FOUND = 'We could not find a confirmation with those details. Check them and try again.'

const headers = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' }
const reply = (body: Record<string, unknown>, status = 200) => NextResponse.json(body, { status, headers })
const notFound = () => reply({ ok: false, error: NOT_FOUND }, 404)
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

export async function POST(req: Request, { params }: { params: Promise<{ token: string }> }) {
  const started = Date.now()
  const { token } = await params
  // Pads every answer to the same floor, so a quick miss and a slow hit look alike.
  const finish = async (res: NextResponse) => {
    const left = MIN_MS - (Date.now() - started)
    if (left > 0) await sleep(left)
    return res
  }

  if (!FORM_TOKEN.test(token)) return finish(notFound())
  const ip = clientIpKey64(req.headers)
  const perIp = checkRateLimit(`form-lookup:${ip}`, PER_IP)
  if (!perIp.success) return rateLimitResponse(perIp)
  const perForm = checkRateLimit(`form-lookup-table:${token}`, PER_FORM)
  if (!perForm.success) return rateLimitResponse(perForm)

  let body: { ref?: unknown; last4?: unknown; lang?: unknown } = {}
  try {
    // A declared size over the limit is not read at all.
    if (Number(req.headers.get('content-length') ?? '0') > MAX_BODY_BYTES) throw new Error('too large')
    const raw = await req.text()
    if (Buffer.byteLength(raw, 'utf8') <= MAX_BODY_BYTES) {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed
    }
  } catch {
    // an unreadable body is a miss like any other
  }

  const ref = refFromInput(body.ref)
  const lastFour = lastFourFromInput(body.last4)
  // Counted on every try, found or not, valid or not.
  const perRef = checkRateLimit(`form-lookup-ref:${token}:${ref ?? 'invalid'}`, ref ? PER_REF : { limit: 30, windowMs: 60 * 60_000 })
  if (!perRef.success) return rateLimitResponse(perRef)

  try {
    await ensureDataStoreColumns().catch(() => {})
    const form = await loadPublicForm(token)
    const cp = form?.config.confirm_page
    const on = !!form && form.config.enabled && !!cp?.enabled && cp.lookup
    // The same single query whatever the outcome: against this form when it is on, against nothing when it is not.
    const target = on && form ? form : { tableId: NIL, accountId: NIL }
    const [rows, locked] = await Promise.all([loadRowsByRef(target, ref ?? DUMMY_REF), isLocked(target.tableId, ref ?? DUMMY_REF)])
    const scope = on && form ? lookupScope(form.fields, groupKeysOf(form), rows.map((r) => r.data), lastFour) : null
    if (!on || !form || !ref || !lastFour || rows.length === 0 || locked || !scope) {
      // Only a wrong guess at a real, unlocked reference is counted; unknown references write nothing.
      if (on && form && ref && rows.length > 0 && !locked) await recordFailure(form.tableId, ref)
      return finish(notFound())
    }

    void publicConfirmationFound(form.accountId, req, { table_id: form.tableId, ref })
    const lang = langFor(form, body.lang)
    const payload = await lookupPayload(form, rows, ref, lang, scope)
    // The PDF is the whole batch, so only the submitter's digits get one; its personal details are masked.
    const pdf = cp.allow_pdf && scope.kind === 'all'
      ? `/api/forms/${token}/pdf?t=${encodeURIComponent(signPdfLink(token, { rid: rows[0].id, ref, exp: Date.now() + PDF_LINK_TTL_MS, lang, masked: true }))}`
      : null
    return finish(reply({ ok: true, ...payload, pdf }))
  } catch (err) {
    console.error('[form-lookup] failed:', err instanceof Error ? err.message : err)
    // A server fault looks like a miss too: the person is told the same and may try again.
    return finish(notFound())
  }
}
