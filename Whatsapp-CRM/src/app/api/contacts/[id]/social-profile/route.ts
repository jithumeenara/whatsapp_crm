import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { prisma } from '@/lib/db'
import { channelAuth } from '@/lib/meta/social-comments'
import { socialProfile, type SocialProfile } from '@/lib/meta/social-profile'
import { checkRateLimit } from '@/lib/rate-limit'

/**
 * GET /api/contacts/[id]/social-profile — what Meta shows about this
 * contact on Instagram and Messenger (lib/meta/social-profile.ts), read
 * live with the workspace's own token. Contacts of this workspace only;
 * no token is ever returned. Read-only, so no audit entry.
 */
export const dynamic = 'force-dynamic'

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireRole('viewer')
    if (!checkRateLimit(`social-profile:${ctx.userId}`, { limit: 60, windowMs: 60_000 }).success) {
      return NextResponse.json({ error: 'Too many requests. Try again in a minute.' }, { status: 429 })
    }
    const { id } = await params
    const contact = await prisma.contact.findFirst({
      where: { id, account_id: ctx.accountId },
      select: { instagram_id: true, facebook_id: true },
    })
    if (!contact) return NextResponse.json({ error: 'Not found' }, { status: 404 })
    const out: { instagram: SocialProfile | null; facebook: SocialProfile | null } = { instagram: null, facebook: null }
    if (contact.instagram_id) {
      const auth = await channelAuth(ctx.accountId, 'instagram')
      if (auth) out.instagram = await socialProfile('instagram', contact.instagram_id, auth.token)
    }
    if (contact.facebook_id) {
      const auth = await channelAuth(ctx.accountId, 'facebook')
      if (auth) out.facebook = await socialProfile('facebook', contact.facebook_id, auth.token)
    }
    return NextResponse.json(out)
  } catch (err) {
    return toErrorResponse(err)
  }
}
