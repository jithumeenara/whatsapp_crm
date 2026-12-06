'use client'

/**
 * Settings → AI Agents: every agent that does a job on its own, in one place.
 *
 * Each agent is off until an admin switches it on, explains every action it
 * takes, and stops where a person should decide. The Lead AI agent is live;
 * the rest are planned and shown as "Coming soon" so owners can see where
 * the CRM is heading. Works for any industry — nothing here is tenant-specific.
 */
import {
  BarChart3, Bot, CalendarCheck, CreditCard, Headphones, Lightbulb, Megaphone,
  MessageSquareText, PhoneCall, RefreshCw, ShoppingBag, Sparkles, type LucideIcon,
} from 'lucide-react'
import { LeadAgentPanel } from './lead-agent-panel'

interface PlannedAgent {
  key: string
  name: string
  icon: LucideIcon
  what: string
}

/** Planned agents, in the order they are most likely to be built. */
export const PLANNED_AGENTS: PlannedAgent[] = [
  { key: 'owner-copilot', name: 'Owner co-pilot', icon: Sparkles, what: 'A morning brief of what needs you, answers about your business in plain words, and actions you approve with one tap.' },
  { key: 'follow-up', name: 'Follow-up and win-back agent', icon: RefreshCw, what: 'Notices customers who went quiet and sends a well-timed follow-up or offer, within your sending limits.' },
  { key: 'appointments', name: 'Appointment agent', icon: CalendarCheck, what: 'Books, moves and confirms appointments on your calendar, and sends reminders so fewer people miss them.' },
  { key: 'sales', name: 'Sales and order agent', icon: ShoppingBag, what: 'Answers product questions, builds the cart, sends the payment link and follows the order through to delivery.' },
  { key: 'payments', name: 'Payment collection agent', icon: CreditCard, what: 'Reminds customers of what is due, politely and on schedule, and marks it paid when the money arrives.' },
  { key: 'voice', name: 'Voice calling agent', icon: PhoneCall, what: 'Answers and makes phone calls in the customer’s language, books what they ask for and writes a summary for your team.' },
  { key: 'social', name: 'Comments and social agent', icon: MessageSquareText, what: 'Replies to comments and messages on your posts, and turns real enquiries into leads.' },
  { key: 'support', name: 'Support and complaints agent', icon: Headphones, what: 'Sorts complaints by urgency, keeps the customer updated and brings in a person when it matters.' },
  { key: 'knowledge', name: 'Knowledge agent', icon: Lightbulb, what: 'Finds questions the AI could not answer and drafts the missing answers for you to approve.' },
  { key: 'reports', name: 'Reports and insights agent', icon: BarChart3, what: 'Sends a weekly report and flags anything unusual — a drop in leads, a slow team member, a rising cost.' },
  { key: 'ads', name: 'Ads agent', icon: Megaphone, what: 'Watches cost per lead and per sale, and suggests where to move budget, for you to approve.' },
]

export function AiAgentsTab() {
  return (
    <div className="space-y-5">
      <header className="flex items-start gap-3">
        <div className="hidden h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-indigo-50 sm:flex">
          <Bot className="h-4 w-4 text-indigo-600" aria-hidden="true" />
        </div>
        <div className="min-w-0">
          <h2 className="text-[16px] font-semibold text-slate-800">AI agents</h2>
          <p className="mt-0.5 text-[12.5px] leading-relaxed text-slate-500">
            Agents that do a job on their own. Each one is off until you switch it on, explains every
            action it takes, and leaves the decisions that matter to your team.
          </p>
        </div>
      </header>

      <section aria-labelledby="agents-live-title" className="space-y-2">
        <h3 id="agents-live-title" className="flex items-center gap-2 text-[13px] font-semibold text-slate-700">
          Available now
          <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10.5px] font-semibold text-emerald-700">1</span>
        </h3>
        <LeadAgentPanel />
      </section>

      <section aria-labelledby="agents-soon-title" className="space-y-2">
        <h3 id="agents-soon-title" className="flex items-center gap-2 text-[13px] font-semibold text-slate-700">
          Coming soon
          <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10.5px] font-semibold text-slate-600">{PLANNED_AGENTS.length}</span>
        </h3>
        <ul className="grid gap-2 sm:grid-cols-2">
          {PLANNED_AGENTS.map((a) => {
            const Icon = a.icon
            return (
              <li key={a.key} className="flex items-start gap-3 rounded-2xl border border-slate-200/80 bg-white p-3.5" aria-disabled="true">
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-slate-50">
                  <Icon className="h-4 w-4 text-slate-400" aria-hidden="true" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="text-[13px] font-semibold text-slate-700">{a.name}</span>
                    <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[10.5px] font-semibold text-amber-700">Coming soon</span>
                  </div>
                  <p className="mt-0.5 text-[12px] leading-relaxed text-slate-500">{a.what}</p>
                </div>
              </li>
            )
          })}
        </ul>
      </section>
    </div>
  )
}
