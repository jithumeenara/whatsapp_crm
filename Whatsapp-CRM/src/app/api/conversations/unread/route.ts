import { NextResponse } from "next/server";
import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { canOpenPath } from "@/lib/auth/page-access";
import { prisma } from "@/lib/db";

/**
 * GET /api/conversations/unread — the sidebar badges.
 *
 *   { total, by_channel: { whatsapp: 3, instagram: 2, … }, comments }
 *
 * total / by_channel: conversations with unread customer messages, counted
 * with the SAME visibility rule as the Inbox list (/api/conversations): an
 * agent sees only chats assigned to them, and archived contacts' chats are
 * left out. Before this the badge counted every chat in the workspace, so
 * it never matched what the person could open.
 *
 * comments: open (awaiting reply) Instagram/Facebook comments, only for
 * someone who may open the Comments page; null otherwise.
 *
 * Refreshed by the sidebar on socket events (real time) with a slow poll
 * as a fallback.
 */
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const ctx = await requireRole("viewer");

    const where = {
      account_id: ctx.accountId,
      unread_count: { gt: 0 },
      ...(ctx.role === "agent" ? { assigned_agent_id: ctx.userId } : {}),
      NOT: { contact: { archived_at: { not: null } } },
    };
    const groups = await ctx.db.conversation.groupBy({ by: ["channel"], where, _count: { _all: true } });
    const by_channel: Record<string, number> = {};
    let total = 0;
    for (const g of groups as Array<{ channel: string | null; _count: { _all: number } }>) {
      const n = g._count._all;
      total += n;
      const key = g.channel || "whatsapp";
      by_channel[key] = (by_channel[key] ?? 0) + n;
    }

    let comments: number | null = null;
    if (canOpenPath(ctx.role, ctx.pageAccess, "/comments")) {
      const rows = await prisma.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM social_comments
        WHERE account_id = ${ctx.accountId}::uuid AND deleted_at IS NULL AND status = 'open' AND is_hidden = false`.catch(() => [] as Array<{ n: number }>);
      comments = rows[0]?.n ?? 0;
    }

    return NextResponse.json({ total, by_channel, comments }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return toErrorResponse(err);
  }
}
