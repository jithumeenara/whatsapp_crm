/**
 * The one rule for "which branch is this lead counted under": its own
 * branch if that is switched on, else its WhatsApp number's branch if that
 * is switched on, else none (Unassigned). The Branch report and the lead
 * page both read it from here, so they cannot disagree.
 *
 * Expects the leads table as `l`; adds `wc` (its number) and `eb` (the
 * branch it is counted under, null = Unassigned).
 */

import { Prisma } from '@prisma/client'

export const effectiveBranchJoin = Prisma.sql`
  LEFT JOIN whatsapp_config wc ON wc.id = l.whatsapp_config_id AND wc.account_id = l.account_id
  LEFT JOIN branches eb ON eb.id = (
    SELECT x.id FROM branches x
    WHERE x.account_id = l.account_id AND x.is_active = true AND x.id IN (l.branch_id, wc.branch_id)
    ORDER BY (x.id = l.branch_id) DESC LIMIT 1)`
