import { NextResponse } from 'next/server'
import { requirePageAccess } from '@/lib/auth/account'
import { commentedPosts } from '@/lib/meta/giveaway'
import { giveawayError } from '../respond'

/** GET — this workspace's posts that have comments, to run a giveaway on (viewer+). */
export async function GET() {
  try {
    const ctx = await requirePageAccess('/comments', 'viewer')
    return NextResponse.json({ posts: await commentedPosts(ctx.accountId) })
  } catch (err) {
    return giveawayError(err, 'posts')
  }
}
