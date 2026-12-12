import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { clientIpKey } from '@/lib/net/client-ip'
import { FORM_TOKEN, loadPublicForm } from '@/lib/data-store/public-form-server'
import { readPdfLink } from '@/lib/data-store/confirmation-link'
import { langFor, loadLogo, loadRowsByRecord, pdfModelFor } from '@/lib/data-store/confirmation-server'
import { buildConfirmationPdf } from '@/lib/data-store/confirmation-pdf'
import { ensureDataStoreColumns } from '@/lib/data-store/schema'

/**
 * The confirmation PDF, from the signed, expiring link the confirmation
 * page gives. GET only. No login: the link is what grants access, to one
 * saved record of this form, until it expires. Every failure — a bad
 * signature, an old link, a switched-off form, a record that is gone —
 * is the same plain 404, so nothing here tells a stranger what exists.
 *
 * It never carries ID or bank answers (confirmation-data.ts), and what it
 * costs is bounded: per-address limit, at most a few PDFs building at
 * once, a time limit and a size limit on each.
 */

export const dynamic = 'force-dynamic'

const PER_IP = { limit: 20, windowMs: 10 * 60_000 }
const PER_FORM = { limit: 300, windowMs: 60 * 60_000 }
const MAX_AT_ONCE = 3
let building = 0

const NO_STORE = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'X-Content-Type-Options': 'nosniff' }
const notFound = () => new Response('This confirmation is not available. The link may have expired.', { status: 404, headers: { ...NO_STORE, 'Content-Type': 'text/plain; charset=utf-8' } })

export async function GET(req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params
  if (!FORM_TOKEN.test(token)) return notFound()
  const limited = checkRateLimit(`form-pdf:${clientIpKey(req.headers)}`, PER_IP)
  if (!limited.success) return rateLimitResponse(limited)
  const perForm = checkRateLimit(`form-pdf-table:${token}`, PER_FORM)
  if (!perForm.success) return rateLimitResponse(perForm)

  const claim = readPdfLink(token, new URL(req.url).searchParams.get('t'))
  if (!claim) return notFound()

  if (building >= MAX_AT_ONCE) {
    return new Response('Busy right now. Please try again in a moment.', { status: 503, headers: { ...NO_STORE, 'Retry-After': '5', 'Content-Type': 'text/plain; charset=utf-8' } })
  }
  building++
  try {
    await ensureDataStoreColumns().catch(() => {})
    const form = await loadPublicForm(token)
    const cp = form?.config.confirm_page
    if (!form || !form.config.enabled || !cp?.enabled || !cp.allow_pdf) return notFound()

    const rows = await loadRowsByRecord(form, claim.rid, claim.ref)
    if (rows.length === 0) return notFound()

    const lang = langFor(form, new URL(req.url).searchParams.get('lang') ?? claim.lang)
    const [model, logo] = await Promise.all([pdfModelFor(form, rows, claim.ref, lang), loadLogo(form)])
    const bytes = await buildConfirmationPdf(model, logo)
    const name = `confirmation-${claim.ref.replace(/[^0-9A-Z-]/gi, '')}.pdf`
    return new Response(new Uint8Array(bytes), {
      headers: {
        ...NO_STORE,
        'Content-Type': 'application/pdf',
        'Content-Length': String(bytes.length),
        'Content-Disposition': `attachment; filename="${name}"`,
        'Content-Security-Policy': "default-src 'none'",
      },
    })
  } catch (err) {
    console.error('[form-pdf] failed:', err instanceof Error ? err.message : err)
    return new Response('The PDF could not be made. Please try again in a moment.', { status: 500, headers: { ...NO_STORE, 'Content-Type': 'text/plain; charset=utf-8' } })
  } finally {
    building--
  }
}

