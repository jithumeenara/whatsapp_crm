/**
 * Branch report: leads, wins, losses, calls and (for owners and admins)
 * revenue per branch, with "Unassigned" so the lines always add up to the
 * business's total (src/lib/reports/branches.ts). Supervisors and above.
 */

import { branchBreakdown, type BranchBreakdown, type BranchLine } from '../../branches'
import type { Block, ReportDoc } from '../types'
import type { Money } from '../../summary'
import { cell, kpi, mainCurrency, money, moneyFmt, moneyIn, num, periodInfo, type ReportContext } from './common'

const sum = (lines: BranchLine[], f: (l: BranchLine) => number) => lines.reduce((s, l) => s + f(l), 0)
/** Revenue of all lines, one entry per currency (never added across currencies). */
function sumMoney(lines: BranchLine[]): Money[] {
  const out: Money[] = []
  for (const l of lines) for (const m of l.revenue) {
    const x = out.find((y) => y.currency === m.currency)
    if (x) { x.amount += m.amount; x.deals += m.deals; x.withAmount += m.withAmount } else out.push({ ...m })
  }
  return out
}
const moneyText = (list: Money[]) => (list.length ? list.map((m) => money(m.amount, m.currency)).join(' + ') : '—')
const all = (b: BranchBreakdown) => [...b.branches, b.unassigned]

export async function branchReport(c: ReportContext, canSeeMoney: boolean): Promise<ReportDoc> {
  const p = c.q.period
  const comparing = c.q.compare !== 'none'
  const [now, before] = await Promise.all([
    branchBreakdown({ accountId: c.accountId, from: p.from, to: p.to }),
    comparing ? branchBreakdown({ accountId: c.accountId, from: p.prevFrom, to: p.prevTo }) : Promise.resolve(null),
  ])
  const lines = all(now)
  const prevLines = before ? all(before) : null
  const cur = mainCurrency(lines.map((l) => l.revenue))
  const prevBy = new Map((prevLines ?? []).map((l) => [l.id ?? 'none', l]))
  const totalMoney = sumMoney(lines)
  const totalCalls = sum(lines, (l) => l.calls) + now.unlinkedCalls
  const prevCalls = before ? sum(prevLines!, (l) => l.calls) + before.unlinkedCalls : null

  const since = now.setupAt
    ? `Leads before ${new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: c.tz }).format(now.setupAt)} follow today's number setup.`
    : "Leads from before branches were set up follow today's number setup."
  const blocks: Block[] = [{
    kind: 'kpis', id: 'figures',
    items: [
      kpi('Leads', sum(lines, (l) => l.leads), prevLines ? sum(prevLines, (l) => l.leads) : null),
      kpi('Won', sum(lines, (l) => l.won), prevLines ? sum(prevLines, (l) => l.won) : null),
      kpi('Lost', sum(lines, (l) => l.lost), prevLines ? sum(prevLines, (l) => l.lost) : null, { higherIsBetter: false }),
      kpi('Calls', totalCalls, prevCalls),
      // Every currency, written out: the card shows the sum of each, the change compares the main one.
      ...(canSeeMoney ? [kpi('Revenue', sum(lines, (l) => moneyIn(l.revenue, cur)), prevLines ? sum(prevLines, (l) => moneyIn(l.revenue, cur)) : null, { fmt: moneyFmt(cur), display: moneyText(totalMoney) })] : []),
    ],
  }]

  const shown = lines.filter((l) => l.id !== null || l.leads + l.won + l.lost + l.calls + l.revenue.length > 0)
  const columns = [
    { label: 'Branch', align: 'left' as const, width: 2 }, { label: 'Leads', align: 'right' as const }, { label: 'Won', align: 'right' as const },
    { label: 'Lost', align: 'right' as const }, { label: 'Calls', align: 'right' as const },
    ...(canSeeMoney ? [{ label: 'Revenue', align: 'right' as const }] : []),
  ]
  const row = (l: BranchLine) => [
    cell(l.name), cell(num(l.leads), l.leads), cell(num(l.won), l.won), cell(num(l.lost), l.lost), cell(num(l.calls), l.calls),
    ...(canSeeMoney ? [cell(moneyText(l.revenue), moneyIn(l.revenue, cur))] : []),
  ]
  // Calls with no lead are in the call total but in no branch: their own row, so the rows add up to the Total.
  const unlinkedRow = now.unlinkedCalls > 0
    ? [[cell('Calls not linked to a lead'), cell('—'), cell('—'), cell('—'), cell(num(now.unlinkedCalls), now.unlinkedCalls), ...(canSeeMoney ? [cell('—')] : [])]]
    : []
  blocks.push({
    kind: 'table', id: 'branches', title: 'By branch', columns, rows: [...shown.map(row), ...unlinkedRow],
    total: [
      cell('Total'), cell(num(sum(lines, (l) => l.leads))), cell(num(sum(lines, (l) => l.won))), cell(num(sum(lines, (l) => l.lost))), cell(num(totalCalls), totalCalls),
      ...(canSeeMoney ? [cell(moneyText(totalMoney), moneyIn(totalMoney, cur))] : []),
    ],
    note: `A lead belongs to the branch of the WhatsApp number it came in on, unless a supervisor chose another one on the lead. Leads from Instagram, Messenger, your website or forms have no WhatsApp number, so they need a branch chosen on the lead (or for several at once on the Leads page). Anything without a branch is Unassigned, so the lines add up to your total. Leads and calls are counted when they came in; won and lost when they were closed. ${since}`,
  })
  if (shown.some((l) => l.leads > 0)) {
    blocks.push({
      kind: 'chart', id: 'leads-by-branch', title: 'Leads by branch', chart: 'hbar',
      labels: shown.map((l) => l.name),
      series: [{ name: 'Leads', values: shown.map((l) => l.leads), previous: prevLines ? shown.map((l) => prevBy.get(l.id ?? 'none')?.leads ?? 0) : undefined }],
    })
  }

  const notes: string[] = []
  if (now.unassigned.leads > 0) notes.push(`${num(now.unassigned.leads)} ${now.unassigned.leads === 1 ? 'lead has' : 'leads have'} no branch yet. Set a branch on its WhatsApp number in Settings, or choose one on the lead (leads from Instagram, Messenger, your website or forms have no WhatsApp number).`)
  if (now.unlinkedCalls > 0) notes.push(`${num(now.unlinkedCalls)} ${now.unlinkedCalls === 1 ? 'call is' : 'calls are'} not linked to a lead, so they are in the call total but in no branch.`)
  const leads = sum(lines, (l) => l.leads)
  return {
    key: 'branches', title: 'Branch report',
    headline: leads ? `${num(leads)} leads across ${num(now.branches.length)} ${now.branches.length === 1 ? 'branch' : 'branches'}; ${num(sum(lines, (l) => l.won))} won.` : 'No leads in this period yet.',
    period: periodInfo(c), scope: 'team', blocks, notes, generatedAt: c.now.toISOString(),
  }
}
