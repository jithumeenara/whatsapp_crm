/**
 * The tools the customer-facing assistant may call, on behalf of the one
 * person it is talking to.
 *
 * Why this exists: a knowledge base answers "what courses do you offer".
 * It cannot answer "has my application been processed", because that
 * answer is a row in the database, not a sentence in a document. Until
 * now the customer path had no function calling at all, so every such
 * question either got a generic non-answer or an invented one.
 *
 * The security model is narrower than the admin tools' and deliberately
 * so. Those are scoped to an account, because an owner asking about
 * their own CRM is entitled to aggregates across it. These are scoped to
 * **one contact**: every query below filters on `contactId` as well as
 * `accountId`, both taken from the resolved conversation and never from
 * model output. There is no tool that takes a contact id, a phone number
 * or a name as an argument — that is the whole defence. A model cannot
 * be talked into reading another customer's record when no tool it has
 * is capable of naming one.
 *
 * Not everything is read-only any more, and the ones that write are
 * held to a narrower rule than "the model asked for it".
 *
 * `schedule_callback` writes a reminder from a time the customer named,
 * and refuses one already past, one more than a year out, or an hour
 * that does not exist on the day in question.
 *
 * `contact_handed_over` writes a note and a task and changes no contact.
 * A number given in a message may be a digit short or missing its
 * country code, and replacing an organisation's only working number on
 * that basis loses the one that worked — see handover-contact.ts.
 *
 * The shape of the rule is the same in both: the model may record what
 * it was told, and a person decides what it means.
 */

import { callbackOutsideHours, outsideHoursNote } from '@/lib/agents/callback-hours'
import {
  SchemaType,
  type FunctionDeclaration,
  type FunctionDeclarationSchemaProperty,
} from '@/lib/ai/genai'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { usablePhone } from '@/lib/contacts/validate'
import { businessTimezone, humanDate } from './human-date'
// One implementation of "a wall clock in this zone is this moment",
// shared with the callback slots the offer system sends.
import { zonedInstant } from '@/lib/agents/zoned-time'
import { anyOwner } from '@/lib/agents/ask-callback'
import { leadOrigin } from '@/lib/leads/origin'
import { recordContactHandover } from './handover-contact'
import { FLAT_FILTERS, MATCHES, textHas, type LoadedTable, type SearchFocus } from './table-search'
import { describeTables, runTableSearch } from './table-search-store'
import { agentRecordWritten, agentToolCalled, type AgentAuditInfo } from '@/lib/audit/actors'
import { notifyMember } from '@/lib/notifications/notify-member'

export interface CustomerToolContext {
  accountId: string
  /** The contact this conversation belongs to. The only identity these
   *  tools will ever act on; never supplied by the model. */
  contactId: string
  /** Present only on the live WhatsApp path. Handing a conversation to
   *  a chatbot needs a conversation to hand over; the Test screen and
   *  the evaluation suite have none, so `start_chatbot` is simply not
   *  offered there rather than offered and failing. */
  conversationId?: string
  /** Sender-of-record for the bot's own messages, same as every other
   *  engine send. Required alongside conversationId. */
  userId?: string
  /** The account has tables the assistant may search (table-search.ts).
   *  Without any, search_records is not offered at all. */
  canSearchTables?: boolean
  /** What this chat has settled on: table searches keep to it (table-search.ts). */
  focus?: SearchFocus
  /** Only tools that read business data, never a customer's records and
   *  never anything that writes: for the accuracy tests, which ask
   *  questions on nobody's behalf. contactId is empty then. */
  readOnly?: boolean
  /** Everything that reads, nothing that changes anything: for a draft an
   *  agent is only previewing. The customer's own records stay readable —
   *  a draft about their registration should know it exists. */
  noSideEffects?: boolean
  /** Google Calendar is connected with booking on (google/calendar.ts):
   *  check_availability and book_appointment are offered. */
  calendarBooking?: boolean
  /** A website visitor who has not given a phone number yet (no phone of
   *  their own, no alternate — isAnonymousVisitor). Until they do, they
   *  may ask, start a chatbot or be handed over, but not file
   *  registrations or book appointments: a flood of fake visitors must not
   *  become a flood of fake records. save_my_details takes their name and
   *  number; from the next reply on, everything WhatsApp has is open. */
  anonymous?: boolean
  /** Who the audit log records as acting: the agent kind, the turn's
   *  correlation id, and the staff member when one started it. Without
   *  it, writes are still recorded as the customer assistant. */
  audit?: AgentAuditInfo
}

/** The audit identity of this context's writes (never the owner). */
function auditOf(ctx: { audit?: AgentAuditInfo; conversationId?: string }): AgentAuditInfo {
  return ctx.audit ?? { kind: 'ai_reply', conversationId: ctx.conversationId ?? null }
}

type ToolArgs = Record<string, unknown>

interface CustomerToolImpl {
  declaration: FunctionDeclaration
  run: (args: ToolArgs, ctx: CustomerToolContext) => Promise<unknown>
}

/** Small caps everywhere. A customer asking about their enquiries has a
 *  handful, and an unbounded list would blow the prompt budget that the
 *  knowledge base needs. */
const MAX_ROWS = 5


/** Internal status slugs are not customer-facing language. "call_not_
 *  connected" is an operations term; a customer hears "we tried to reach
 *  you". Anything unmapped falls back to a de-slugged version rather
 *  than leaking the raw value. */
const LEAD_STATUS_LABELS: Record<string, string> = {
  new: 'received, not yet reviewed',
  call_not_connected: 'we tried to call but could not reach you',
  visited: 'you have visited us',
  appointment_fixed: 'an appointment is scheduled',
  follow_up: 'our team is following up',
  closed: 'closed',
}

function leadStatusLabel(status: string): string {
  return LEAD_STATUS_LABELS[status] ?? status.replace(/_/g, ' ')
}

import { REGISTRATION_TOOLS, REGISTRATION_INSTRUCTION } from './registration-tools'
import { listRegistrationForms } from './registration'

const NO_CALLBACK_NOTE =
  'There is no call back booked for this customer, so nothing was changed. Say so plainly; if they want one, ask for a time and use schedule_callback.'

/** A call back missed by more than this is staff's to close, not the customer's to move. */
const CALLBACK_OVERDUE_GRACE_MS = 2 * 60 * 60_000

/**
 * The call back the customer means. Only ones the customer arranged
 * (schedule_callback's note, or a time they tapped in ask-callback) — never
 * a reminder staff typed, which may start "Call back" too — and not long
 * overdue. Several booked and none named: nothing changes, the customer is
 * asked which (ask-callback.ts warns against "newest pending" guessing).
 */
async function chooseCallback(ctx: CustomerToolContext, which: unknown) {
  if (!ctx.contactId) return { note: NO_CALLBACK_NOTE }
  const rows = await prisma.followUp
    .findMany({
      where: {
        account_id: ctx.accountId,
        contact_id: ctx.contactId,
        status: 'pending',
        due_at: { gte: new Date(Date.now() - CALLBACK_OVERDUE_GRACE_MS) },
        OR: [
          { title: { startsWith: 'Call back — ' }, note: { startsWith: 'The customer asked' } },
          { title: 'Call back — the customer chose this time' },
        ],
      },
      orderBy: { due_at: 'asc' },
      take: 5,
      select: { id: true, lead_id: true, assigned_to: true, due_at: true, title: true },
    })
    .catch(() => [])
  if (rows.length === 0) return { note: NO_CALLBACK_NOTE }
  const named = typeof which === 'string' ? which.trim().toLowerCase() : ''
  const picked = rows.length === 1 ? rows : named ? rows.filter((r) => r.title.toLowerCase().includes(named)) : []
  const one = picked.length === 1 ? picked[0] : undefined
  if (one) return { f: one }
  const list = rows.map((r) => r.title.replace(/^Call back — /, '')).join('; ')
  return {
    note: `There are ${rows.length} call backs booked: ${list}. Nothing was changed. Ask the customer which one, then call again with "which" set to that one exactly as written here.`,
  }
}

/** A date and time the customer named, read in the account's zone, with the same checks as schedule_callback. */
async function callbackTime(ctx: CustomerToolContext, args: ToolArgs): Promise<{ at: Date; label: string } | { note: string }> {
  const date = typeof args.date === 'string' ? args.date : ''
  const time = typeof args.time === 'string' ? args.time : ''
  const profile = await prisma.companyProfile
    .findUnique({ where: { account_id: ctx.accountId }, select: { timezone: true } })
    .catch(() => null)
  const timezone = profile?.timezone?.trim() || 'Asia/Kolkata'
  const at = zonedInstant(timezone, date, time)
  if (!at) return { note: 'That date and time could not be read. Ask the customer to say the day and hour plainly; nothing was changed.' }
  if (at.getTime() <= Date.now()) return { note: 'That time has already passed. Check what day the customer meant; nothing was changed.' }
  if (at.getTime() - Date.now() > 365 * 86_400_000) return { note: 'That is more than a year away. Ask the customer to confirm the date; nothing was changed.' }
  const closed = await callbackOutsideHours(ctx.accountId, at, timezone)
  if (closed) return { note: outsideHoursNote(closed) }
  const label = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(at)
  return { at, label }
}

/** The lead's timeline line for a changed call back. Nobody as user: the assistant did it. */
async function callbackActivity(ctx: CustomerToolContext, leadId: string | null, title: string, description: string, metadata: Record<string, string>) {
  if (!leadId) {
    // No lead (an ask-callback row): a system line on the chat, so the
    // change is seen there and not only in the audit log. Staff-only.
    if (ctx.conversationId) {
      await prisma.message
        .create({ data: { conversation_id: ctx.conversationId, sender_type: 'system', content_type: 'text', content_text: `${title}. ${description}`, status: 'sent' } })
        .catch((err: unknown) => console.error('[callback-change] chat note not written:', err instanceof Error ? err.message : err))
    }
    return
  }
  await prisma.leadActivity
    .create({ data: { account_id: ctx.accountId, lead_id: leadId, contact_id: ctx.contactId, user_id: null, type: 'follow_up', title, description, metadata } })
    .catch((err: unknown) => console.error('[callback-change] activity not written:', err instanceof Error ? err.message : err))
}

/** search_records' conditions as plain fields: filter1_column, filter1_match, filter1_value … */
function flatFilterProperties(): Record<string, FunctionDeclarationSchemaProperty> {
  const out: Record<string, FunctionDeclarationSchemaProperty> = {}
  for (let i = 1; i <= FLAT_FILTERS; i++) {
    const which = i === 1 ? 'A condition every returned row must meet; leave out for all rows.' : `Another condition, like filter1.`
    out[`filter${i}_column`] = { type: SchemaType.STRING, description: `${which} A column of that table.` }
    out[`filter${i}_match`] = {
      type: SchemaType.STRING,
      format: 'enum',
      enum: [...MATCHES],
      description: i === 1
        ? 'is: equals (a month written as a word counts). contains: has these words. in_month: a date or month in that month. before/after/from/until: dates. less_than/more_than/at_most/at_least: numbers. has_value: the column has a real entry, not empty or N/A (value: "yes") — use it for "who is available on Monday" with that day\'s column.'
        : 'As filter1_match.',
    }
    out[`filter${i}_value`] = {
      type: SchemaType.STRING,
      description: i === 1 ? 'In the customer\'s terms: "October", "next_month", "2026-10-15", "today", "3000", "gold loan".' : 'As filter1_value.',
    }
  }
  return out
}

const TOOLS: Record<string, CustomerToolImpl> = {
  my_enquiries: {
    declaration: {
      name: 'my_enquiries',
      description:
        "The status of this customer's own enquiries or applications with us (follow-up status of an enquiry). For registrations, bookings or sign-ups use my_registrations — this also returns those when there is no enquiry.",
      parameters: { type: SchemaType.OBJECT, properties: {} },
    },
    async run(_args, ctx) {
      const tz = await businessTimezone(ctx.accountId)
      const leads = await prisma.lead.findMany({
        where: { account_id: ctx.accountId, contact_id: ctx.contactId },
        select: {
          title: true, status: true, source: true, district: true, place: true,
          created_at: true, updated_at: true, converted_at: true,
        },
        orderBy: { created_at: 'desc' },
        take: MAX_ROWS,
      })
      if (leads.length === 0) {
        // "Am I registered?" asked through this tool: an enquiry is not the
        // only record a customer can have. Their registrations — from this
        // chat, the website, a phone call or the office's sheet — are
        // looked up too, so a registered customer is never told "nothing".
        const regs = (await REGISTRATION_TOOLS.my_registrations.run({}, ctx).catch(() => null)) as { found?: boolean; registrations?: unknown[] } | null
        if (regs?.found) {
          return { found: true, enquiries: [], registrations: regs.registrations, note: 'No enquiry, but these registrations are theirs.' }
        }
        return { found: false, note: 'This customer has no enquiry or registration on record. Do not invent one — offer to take their details.' }
      }
      return {
        found: true,
        enquiries: leads.map((l) => ({
          about: l.title,
          status: leadStatusLabel(l.status),
          submitted_on: humanDate(l.created_at, tz),
          last_updated: humanDate(l.updated_at, tz),
          location: l.place || l.district || null,
          came_from: l.source,
        })),
      }
    },
  },

  my_appointments: {
    declaration: {
      name: 'my_appointments',
      description:
        "This customer's own scheduled appointments, callbacks and follow-ups, with dates. Use this when they ask when someone will call them, when their appointment is, or whether anything is booked.",
      parameters: { type: SchemaType.OBJECT, properties: {} },
    },
    async run(_args, ctx) {
      const tz = await businessTimezone(ctx.accountId)
      // The Lead AI's own tracking follow-ups (made from the customer's or the
      // team's words, migration 243) are not bookings, and their titles are AI
      // text built from what the customer typed: never read back to the
      // customer assistant. A server without the column has none.
      const tracking = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT id FROM follow_ups
        WHERE account_id = ${ctx.accountId}::uuid AND contact_id = ${ctx.contactId}::uuid
          AND status = 'pending' AND source IS NOT NULL
      `).then((rows) => rows, (err: unknown) => {
        // Only a missing column (migration 243 not applied) means there is nothing to hide.
        const code = (err as { meta?: { code?: string }; code?: string } | null)?.meta?.code ?? (err as { code?: string } | null)?.code
        const text = err instanceof Error ? err.message : String(err)
        if (code === '42703' || /42703|column .*source.* does not exist/i.test(text)) return [] as Array<{ id: string }>
        console.error('[my_appointments] tracking check failed:', err instanceof Error ? err.message : err)
        return null
      })
      if (tracking === null) {
        return { found: false, note: 'The schedule could not be checked just now. Do not guess a date; say a team member will confirm.' }
      }
      const followUps = await prisma.followUp.findMany({
        where: {
          account_id: ctx.accountId, contact_id: ctx.contactId, status: 'pending',
          ...(tracking.length ? { id: { notIn: tracking.map((t) => t.id) } } : {}),
        },
        select: { title: true, due_at: true, note: true },
        orderBy: { due_at: 'asc' },
        take: MAX_ROWS,
      })
      if (followUps.length === 0) {
        return { found: false, note: 'Nothing is scheduled for this customer. Offer to arrange something rather than guessing a date.' }
      }
      return {
        found: true,
        scheduled: followUps.map((f) => ({
          what: f.title,
          when: humanDate(f.due_at, tz),
          // The internal note is staff-facing and may say things like
          // "chase, went cold" — summarised away rather than quoted.
          has_note: Boolean(f.note),
        })),
      }
    },
  },

  my_orders: {
    declaration: {
      name: 'my_orders',
      description:
        "This customer's own orders placed through the catalog, with items and totals. Use this when they ask about an order they placed, what they bought, or how much it came to.",
      parameters: { type: SchemaType.OBJECT, properties: {} },
    },
    async run(_args, ctx) {
      const tz = await businessTimezone(ctx.accountId)
      const orders = await prisma.order.findMany({
        where: { account_id: ctx.accountId, contact_id: ctx.contactId },
        select: { items: true, subtotal: true, currency: true, status: true, created_at: true },
        orderBy: { created_at: 'desc' },
        take: MAX_ROWS,
      })
      if (orders.length === 0) return { found: false, note: 'No orders on record for this customer.' }
      return {
        found: true,
        orders: orders.map((o) => ({
          placed_on: humanDate(o.created_at, tz),
          status: o.status,
          total: o.subtotal ? `${o.currency ?? ''} ${o.subtotal.toString()}`.trim() : null,
          items: Array.isArray(o.items)
            ? (o.items as { name?: string; quantity?: number }[])
                .slice(0, 10)
                .map((i) => ({ name: i.name ?? 'item', quantity: i.quantity ?? 1 }))
            : [],
        })),
      }
    },
  },

  product_catalog: {
    declaration: {
      name: 'product_catalog',
      description:
        'Search the products, courses or services this business offers, with current prices and availability. Use this for "how much is X", "do you have X", or "what do you offer". Prices returned here are authoritative — never state a price that did not come from this tool or from the knowledge base.',
      parameters: {
        type: SchemaType.OBJECT,
        properties: {
          search: {
            type: SchemaType.STRING,
            description: 'Words from the product, course or service name. Omit to list what is available.',
          },
        },
      },
    },
    async run(args, ctx) {
      const search = typeof args.search === 'string' ? args.search.trim() : ''
      const candidates = await prisma.product.findMany({
        where: {
          account_id: ctx.accountId,
          ...(search
            ? {
                OR: [
                  { name: { contains: search, mode: 'insensitive' as const } },
                  { description: { contains: search, mode: 'insensitive' as const } },
                  { category: { contains: search, mode: 'insensitive' as const } },
                ],
              }
            : {}),
        },
        select: { name: true, description: true, price: true, currency: true, availability: true, category: true },
        orderBy: { name: 'asc' },
        // The database narrows by letters; the word check below decides.
        take: search ? 40 : 8,
      })
      // From the start of a word only: "urology" must not find
      // "Neurology consultation" (same bug as table search, 2026-12-12).
      const products = search
        ? candidates.filter((p) => textHas([p.name, p.category ?? '', p.description ?? ''].join(' | '), search)).slice(0, 8)
        : candidates
      if (products.length === 0) {
        return {
          found: false,
          note: search
            ? `Nothing in the catalog matches "${search}". Say you will check with the team rather than guessing.`
            : 'The catalog is empty.',
        }
      }
      return {
        found: true,
        products: products.map((p) => ({
          name: p.name,
          category: p.category,
          price: p.price ? `${p.currency ?? 'INR'} ${p.price.toString()}` : 'price on request',
          availability: p.availability,
          description: p.description?.slice(0, 200) ?? null,
        })),
      }
    },
  },

  search_records: {
    declaration: {
      name: 'search_records',
      description:
        "Find rows in one of the business's own tables, listed under BUSINESS TABLES in your instructions — programmes, schedules, prices, doctors, branches and the like. The search is exact and reads the live table, so use it for any question those tables answer and answer only from what it returns.",
      parameters: {
        type: SchemaType.OBJECT,
        properties: {
          table: { type: SchemaType.STRING, description: 'The table name, as listed under BUSINESS TABLES.' },
          // Up to three flat conditions, not a list of objects: that shape
          // made Gemini write the call out as text, which reached a customer
          // (Hospital, 2026-12-20). table-search.ts still reads the old list.
          ...flatFilterProperties(),
          words: { type: SchemaType.STRING, description: 'Words to find anywhere in a row, such as a name.' },
          upcoming_only: { type: SchemaType.BOOLEAN, description: 'Only rows whose date is today or later.' },
          limit: { type: SchemaType.INTEGER, description: 'Rows to return, at most 25. Default 10.' },
          details: {
            type: SchemaType.BOOLEAN,
            description: 'true only when the customer asked for the full details or timings of a specific item. Otherwise leave out: long rows come back brief, so you can ask which one they want.',
          },
        },
        required: ['table'],
      },
    },
    // Account-wide rather than per contact, and safely so: only tables
    // that are not people's own submissions ever reach this (see
    // table-search-store.ts), and only the columns knowledge would show.
    run: (args, ctx) => runTableSearch(args, ctx.accountId, ctx.focus),
  },

  start_chatbot: {
    declaration: {
      name: 'start_chatbot',
      description:
        'Hand this conversation to one of the business\'s own guided chats, when the customer is asking for exactly what that chat is built to do. The guided chat has buttons, links, images and directions this assistant cannot send. Only use a chat named in your instructions, and only when the customer clearly wants what it does. Once it starts, it takes over the conversation — so do not use it for a question you can simply answer.',
      parameters: {
        type: SchemaType.OBJECT,
        properties: {
          bot_name: {
            type: SchemaType.STRING,
            description: 'The exact name of the guided chat, as listed in your instructions.',
          },
        },
        required: ['bot_name'],
      },
    },
    async run(args, ctx) {
      if (!ctx.conversationId || !ctx.userId) {
        return { started: false, note: 'Guided chats cannot be started here. Answer in your own words instead.' }
      }

      const wanted = typeof args.bot_name === 'string' ? args.bot_name.trim().toLowerCase() : ''
      if (!wanted) return { started: false, note: 'No chat name was given. Answer in your own words instead.' }

      // Only bots the account has explicitly allowed, and matched by
      // name rather than by id — the model is never handed an id, and
      // an id it invented would be an id it could act on.
      const allowed = await prisma.flow.findMany({
        where: { account_id: ctx.accountId, flow_type: 'chatbot', ai_can_start: true },
        select: { id: true, name: true },
      })
      const match =
        allowed.find((f) => f.name.trim().toLowerCase() === wanted) ??
        allowed.find((f) => f.name.trim().toLowerCase().includes(wanted)) ??
        null
      if (!match) {
        return {
          started: false,
          note: `There is no guided chat called "${args.bot_name}". Do not mention guided chats to the customer — just answer their question yourself.`,
        }
      }

      const { startChatbotForContact } = await import('@/lib/flows/engine')
      const result = await startChatbotForContact({
        accountId: ctx.accountId,
        userId: ctx.userId,
        contactId: ctx.contactId,
        conversationId: ctx.conversationId,
        flowId: match.id,
      })

      if (!result.started) {
        return {
          started: false,
          note:
            result.reason === 'already_in_a_chatbot'
              ? 'A guided chat is already running for this customer. Do not start another; answer in your own words.'
              : 'That guided chat could not be started. Answer the customer in your own words instead.',
        }
      }

      void agentRecordWritten(ctx.accountId, auditOf(ctx), {
        tool: 'start_chatbot', op: 'create', target: { type: 'flow_run', id: null },
        extra: { flow_or_bot_id: match.id },
      })
      // The bot has already sent its own first message by the time this
      // returns. Anything the model writes now would arrive as a second,
      // competing message — so it is told to stop, and the code stops it
      // anyway (see customer-agent's handedToChatbot).
      return {
        started: true,
        note: `The "${match.name}" chat has taken over and has already messaged the customer. Say nothing further — your reply would arrive on top of it. Reply with an empty message.`,
      }
    },
  },

  save_my_details: {
    declaration: {
      name: 'save_my_details',
      description:
        'Save the name and WhatsApp number a customer without a number on file gave you (a website visitor, or someone on Instagram or Messenger), so the team can reach them. Pass exactly what they typed; the number is checked and you are told if it is not valid. Saving it does not mean the business offers any particular service.',
      parameters: {
        type: SchemaType.OBJECT,
        properties: {
          name: { type: SchemaType.STRING, description: 'Their name, as they wrote it.' },
          phone: {
            type: SchemaType.STRING,
            description: 'Their mobile number as they typed it, ideally with the country code (e.g. +91 98765 43210).',
          },
        },
        required: ['phone'],
      },
    },
    async run(args, ctx) {
      const { updateContactField } = await import('@/lib/contacts/update-field')
      const phone = typeof args.phone === 'string' ? args.phone : ''
      const saved = await updateContactField({ accountId: ctx.accountId, contactId: ctx.contactId, field: 'phone', value: phone })
      if (!saved.ok) return { saved: false, error: `${saved.error} Ask them to type it again.` }
      const named = typeof args.name === 'string' && args.name.trim()
      if (named) {
        await updateContactField({ accountId: ctx.accountId, contactId: ctx.contactId, field: 'name', value: String(args.name) })
      }
      void agentRecordWritten(ctx.accountId, auditOf(ctx), {
        tool: 'save_my_details', op: 'update', target: { type: 'contact', id: ctx.contactId },
        fields: named ? ['name', 'phone'] : ['phone'],
      })
      return {
        saved: true,
        note: 'Saved. Thank them, and carry on with what they asked for.',
      }
    },
  },

  schedule_callback: {
    declaration: {
      name: 'schedule_callback',
      description:
        `Write down a time the customer asked to be called back. Use this whenever they name a time — "tomorrow at 9", "this evening", "Monday morning" — including when you are also handing the conversation to a colleague. Give the date and time in the business's own time zone, which is stated in your instructions along with today's date. Do not use this for a vague "sometime" with no time in it, and do not invent a time the customer did not give.`,
      parameters: {
        type: SchemaType.OBJECT,
        properties: {
          date: {
            type: SchemaType.STRING,
            description: `The calendar date, as YYYY-MM-DD, in the business's time zone. Work it out from today's date, which is in your instructions.`,
          },
          time: {
            type: SchemaType.STRING,
            description: `24-hour clock time, as HH:MM. "9 in the morning" is 09:00; "evening" with no hour given is 17:00.`,
          },
          note: {
            type: SchemaType.STRING,
            description: 'What the customer actually said about it, in their own words, so whoever rings them knows what this is about.',
          },
        },
        required: ['date', 'time'],
      },
    },
    async run(args, ctx) {
      const date = typeof args.date === 'string' ? args.date : ''
      const time = typeof args.time === 'string' ? args.time : ''

      // The zone is read from the account, never from the model. A model
      // that offered its own would be guessing, and the guess would be
      // UTC — six hours out for this business, in the direction that
      // rings somebody before dawn.
      const profile = await prisma.companyProfile
        .findUnique({ where: { account_id: ctx.accountId }, select: { timezone: true } })
        .catch(() => null)
      const timezone = profile?.timezone?.trim() || 'Asia/Kolkata'

      const at = zonedInstant(timezone, date, time)
      if (!at) {
        return {
          scheduled: false,
          note: 'That date and time could not be read. Ask the customer to say the day and hour plainly, and do not tell them anything has been arranged.',
        }
      }

      // A time already gone is a misread, not a request. "Tomorrow" that
      // resolves to yesterday means the model got the date wrong, and
      // writing it would put a reminder in the Overdue list the moment
      // it was created.
      if (at.getTime() <= Date.now()) {
        return {
          scheduled: false,
          note: 'That time has already passed. Check what day the customer meant and try again; do not tell them it is arranged.',
        }
      }

      // A year out is the other direction of the same mistake — a model
      // that wrote 2027 for "next Monday".
      if (at.getTime() - Date.now() > 365 * 24 * 60 * 60_000) {
        return {
          scheduled: false,
          note: 'That is more than a year away, which is unlikely to be what was meant. Ask the customer to confirm the date.',
        }
      }

      // Only when somebody can ring then (owner, 2026-12-28): members' hours.
      const closed = await callbackOutsideHours(ctx.accountId, at, timezone)
      if (closed) return { scheduled: false, note: outsideHoursNote(closed) }

      const stated = typeof args.note === 'string' ? args.note.trim().slice(0, 300) : ''

      const label = new Intl.DateTimeFormat('en-GB', {
        timeZone: timezone,
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).format(at)

      // ── Put it where people look ─────────────────────────────────
      //
      // The Leads page's Follow-up tab lists leads whose *status* is
      // follow_up. A reminder on its own never showed there, so a call
      // the assistant had promised looked as though nothing happened.
      // So the customer's lead goes to Follow-up — or, when they have
      // none, one is opened there: someone asking to be rung at a time
      // is an enquiry, whatever the lead settings would have decided.
      //
      // Unclaimed stays unclaimed. The Follow-up tab shows agents the
      // unclaimed ones as well as their own (see /api/leads), so one
      // moved there is still in front of everybody who could pick it.
      let lead = await prisma.lead
        .findFirst({
          where: { account_id: ctx.accountId, contact_id: ctx.contactId, status: { not: 'closed' } },
          orderBy: { created_at: 'desc' },
          select: { id: true, title: true, assigned_to: true, status: true, ai_suggested: true },
        })
        .catch(() => null)
      let leadCreated = false

      if (!lead) {
        const contact = await prisma.contact
          .findFirst({
            where: { id: ctx.contactId, account_id: ctx.accountId },
            select: { name: true, phone: true, user_id: true },
          })
          .catch(() => null)
        if (contact) {
          // The channel and number/ad it came from, like every other lead
          // path — it was 'whatsapp' with no number or ad on every channel.
          const conversation = ctx.conversationId
            ? await prisma.conversation
                .findFirst({ where: { id: ctx.conversationId, account_id: ctx.accountId }, select: { channel: true } })
                .catch(() => null)
            : null
          const origin = await leadOrigin({ accountId: ctx.accountId, contactId: ctx.contactId, conversationId: ctx.conversationId })
            .catch(() => ({ whatsapp_config_id: null, ad_id: null }))
          // Same per-contact lock as ai-detect and Lead AI make-lead: an
          // open lead another path made meanwhile is used, not doubled.
          const sel = { id: true, title: true, assigned_to: true, status: true, ai_suggested: true } as const
          const made = await prisma
            .$transaction(async (tx) => {
              await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`lead-for-contact:${ctx.accountId}:${ctx.contactId}`}))`
              const open = await tx.lead.findFirst({
                where: { account_id: ctx.accountId, contact_id: ctx.contactId, status: { not: 'closed' } },
                orderBy: { created_at: 'desc' },
                select: sel,
              })
              if (open) return { lead: open, created: false }
              const row = await tx.lead.create({
              data: {
                account_id: ctx.accountId,
                user_id: contact.user_id,
                contact_id: ctx.contactId,
                title: contact.name || contact.phone,
                source: conversation?.channel || 'whatsapp',
                whatsapp_config_id: origin.whatsapp_config_id,
                ad_id: origin.ad_id,
                status: 'follow_up',
                ai_reason: stated
                  ? `Asked for a call back — ${label}. They said: "${stated}"`
                  : `Asked for a call back — ${label}.`,
                ai_reviewed_at: new Date(),
                ai_review_result: 'auto_accepted',
              },
              select: sel,
              })
              return { lead: row, created: true }
            })
            .catch((err) => {
              console.error('[schedule_callback] lead not opened:', err instanceof Error ? err.message : err)
              return null
            })
          lead = made?.lead ?? null
          leadCreated = Boolean(made?.created)
          if (lead && leadCreated) {
            void agentRecordWritten(ctx.accountId, auditOf(ctx), {
              tool: 'schedule_callback', op: 'create', target: { type: 'lead', id: lead.id },
              fields: ['status', 'source'],
            })
          }
        }
      }

      try {
        const followUp = await prisma.followUp.create({
          data: {
            account_id: ctx.accountId,
            // Owned by whoever owns the lead, and otherwise by nobody —
            // the same rule the rest of the pool follows. An unowned
            // callback still surfaces: see /api/follow-ups/due, which
            // counts them for anyone who can act across the account.
            user_id: lead?.assigned_to ?? ctx.userId ?? (await anyOwner(ctx.accountId)),
            contact_id: ctx.contactId,
            lead_id: lead?.id ?? null,
            assigned_to: lead?.assigned_to ?? null,
            // The prefix advance-offers.ts already looks for when
            // deciding whether this customer has been asked about a
            // callback, so the two paths do not arrange one each.
            title: `Call back — ${label}`,
            note: stated
              ? `The customer asked for a call at this time. They said: "${stated}"`
              : 'The customer asked to be called back at this time.',
            due_at: at,
          },
          select: { id: true },
        })
        void agentRecordWritten(ctx.accountId, auditOf(ctx), {
          tool: 'schedule_callback', op: 'create', target: { type: 'follow_up', id: followUp.id },
          fields: ['due_at', 'title'], extra: lead?.id ? { lead_id: lead.id } : undefined,
        })
        // The time they named replaces the "a colleague will contact you" placeholder.
        if (ctx.contactId) {
          const contactId = ctx.contactId
          await import('@/lib/agents/promise-follow-up')
            .then((m) => m.closePromiseFollowUps(ctx.accountId, contactId))
            .catch((err) => console.error('[schedule_callback] placeholder not closed:', err instanceof Error ? err.message : err))
        }
      } catch (err) {
        console.error('[schedule_callback] could not save:', err instanceof Error ? err.message : err)
        return {
          scheduled: false,
          note: 'It could not be saved. Tell the customer a colleague will be in touch, without promising a specific time.',
        }
      }

      if (lead) {
        const moved = !leadCreated && lead.status !== 'follow_up'
        await prisma
          .$transaction([
            ...(moved || lead.ai_suggested
              ? [
                  prisma.lead.update({
                    where: { id: lead.id },
                    data: {
                      status: 'follow_up',
                      // A suggestion only the Suggested tab shows would
                      // stay hidden from the Follow-up tab. Asking for a
                      // call settles whether it is a real enquiry.
                      ...(lead.ai_suggested ? { ai_suggested: false, ai_review_result: 'auto_accepted' } : {}),
                    },
                  }),
                ]
              : []),
            prisma.leadActivity.create({
              data: {
                account_id: ctx.accountId,
                lead_id: lead.id,
                contact_id: ctx.contactId,
                // Nobody: the assistant did this. A user_id here would
                // count as that agent's call on the performance screen.
                user_id: null,
                type: moved ? 'stage_change' : 'follow_up',
                title: `Customer asked for a call back — ${label}`,
                description: stated ? `They said: "${stated}"` : 'Arranged by the assistant from the conversation.',
                metadata: moved
                  ? { previous_status: lead.status, new_status: 'follow_up', due_at: at.toISOString(), by: 'assistant' }
                  : { due_at: at.toISOString(), by: 'assistant' },
              },
            }),
          ])
          .then(() => {
            if (moved || lead.ai_suggested) {
              void agentRecordWritten(ctx.accountId, auditOf(ctx), {
                tool: 'schedule_callback', op: 'update', target: { type: 'lead', id: lead.id },
                fields: lead.ai_suggested ? ['ai_suggested', 'status'] : ['status'],
              })
            }
          })
          .catch((err) =>
            console.error('[schedule_callback] lead not updated:', err instanceof Error ? err.message : err),
          )

        const { emitToAccount } = await import('@/lib/socket')
        emitToAccount(ctx.accountId, 'lead', {
          eventType: leadCreated ? 'INSERT' : 'UPDATE',
          new: { id: lead.id, title: lead.title, assigned_to: lead.assigned_to, status: 'follow_up' },
          old: leadCreated ? {} : { id: lead.id, status: lead.status },
        })
      }

      return {
        scheduled: true,
        when: label,
        note: `Recorded for ${label}. Confirm that time back to the customer in their own language, briefly.`,
      }
    },
  },

  // A customer who booked a call back and then says "cancel it" or "make
  // it 4 instead". Before these the assistant could only add a second one,
  // and staff rang at the old time. Only this contact's own pending call
  // back, in this account; the change is a conditional update, so one
  // someone already closed is never claimed as changed.
  cancel_callback: {
    declaration: {
      name: 'cancel_callback',
      description:
        'Cancel the call back this customer arranged earlier, when they say they no longer want it. Only for a call back already booked; to change its time use reschedule_callback instead.',
      parameters: {
        type: SchemaType.OBJECT,
        properties: {
          reason: { type: SchemaType.STRING, description: 'What the customer said, in their own words, if they gave a reason.' },
          which: { type: SchemaType.STRING, description: 'Only when several call backs are booked: the one the customer means, copied exactly from the list the tool gave.' },
        },
      },
    },
    async run(args, ctx) {
      const chosen = await chooseCallback(ctx, args.which)
      const f = chosen.f
      if (!f) return { cancelled: false, note: chosen.note ?? NO_CALLBACK_NOTE }
      const reason = typeof args.reason === 'string' ? args.reason.trim().slice(0, 300) : ''
      const done = await prisma.followUp.updateMany({
        where: { id: f.id, account_id: ctx.accountId, status: 'pending' },
        data: { status: 'skipped', completed_at: new Date() },
      })
      if (done.count === 0) return { cancelled: false, note: NO_CALLBACK_NOTE }
      await callbackActivity(ctx, f.lead_id, 'Customer cancelled the call back', reason ? `They said: "${reason}"` : `Was ${f.title.replace(/^Call back — /, '')}.`, { follow_up_id: f.id, by: 'assistant' })
      void agentRecordWritten(ctx.accountId, auditOf(ctx), {
        tool: 'cancel_callback', op: 'update', target: { type: 'follow_up', id: f.id }, fields: ['status'],
      })
      // The agent who would have rung hears of it (never throws).
      if (f.assigned_to) {
        void notifyMember({
          accountId: ctx.accountId, userId: f.assigned_to, kind: 'callback_cancelled',
          title: 'Call back cancelled by the customer', body: reason ? `They said: "${reason}"` : undefined,
          leadId: f.lead_id ?? undefined, conversationId: ctx.conversationId, dedupeKey: `callback_cancelled:${f.id}`,
        })
      }
      return { cancelled: true, note: 'The call back is cancelled. Tell the customer briefly, in their own language.' }
    },
  },

  reschedule_callback: {
    declaration: {
      name: 'reschedule_callback',
      description:
        'Move the call back this customer arranged earlier to a new time they name. Give the date and time in the business time zone, as for schedule_callback. If no call back is booked, use schedule_callback instead.',
      parameters: {
        type: SchemaType.OBJECT,
        properties: {
          which: { type: SchemaType.STRING, description: 'Only when several call backs are booked: the one the customer means, copied exactly from the list the tool gave.' },
          date: { type: SchemaType.STRING, description: 'The new calendar date, YYYY-MM-DD, in the business time zone.' },
          time: { type: SchemaType.STRING, description: 'The new 24-hour time, HH:MM.' },
          note: { type: SchemaType.STRING, description: 'What the customer said about it, in their own words.' },
        },
        required: ['date', 'time'],
      },
    },
    async run(args, ctx) {
      const when = await callbackTime(ctx, args)
      if ('note' in when) return { moved: false, note: when.note }
      const chosen = await chooseCallback(ctx, args.which)
      const f = chosen.f
      if (!f) return { moved: false, note: chosen.note ?? NO_CALLBACK_NOTE }
      const stated = typeof args.note === 'string' ? args.note.trim().slice(0, 300) : ''
      const done = await prisma.followUp.updateMany({
        where: { id: f.id, account_id: ctx.accountId, status: 'pending' },
        data: { due_at: when.at, title: `Call back — ${when.label}` },
      })
      if (done.count === 0) return { moved: false, note: NO_CALLBACK_NOTE }
      await callbackActivity(ctx, f.lead_id, `Customer moved the call back — ${when.label}`, stated ? `They said: "${stated}"` : `Was ${f.title.replace(/^Call back — /, '')}.`, { follow_up_id: f.id, due_at: when.at.toISOString(), by: 'assistant' })
      void agentRecordWritten(ctx.accountId, auditOf(ctx), {
        tool: 'reschedule_callback', op: 'update', target: { type: 'follow_up', id: f.id }, fields: ['due_at', 'title'],
      })
      if (f.assigned_to) {
        void notifyMember({
          accountId: ctx.accountId, userId: f.assigned_to, kind: 'callback_moved',
          title: `Call back moved to ${when.label}`, body: stated ? `They said: "${stated}"` : undefined,
          leadId: f.lead_id ?? undefined, conversationId: ctx.conversationId, dedupeKey: `callback_moved:${f.id}:${when.at.toISOString()}`,
        })
      }
      return { moved: true, when: when.label, note: `Moved to ${when.label}. Confirm the new time to the customer briefly, in their own language.` }
    },
  },

  contact_handed_over: {
    declaration: {
      name: 'contact_handed_over',
      description:
        `Record that this person no longer holds the post we have them down for, and has given somebody else's number instead. Use it when they say they have retired, left, been transferred, or that somebody else now handles this — and they give a number to use. Do not use it when they simply give an extra number for themselves, and do not use it without a number.`,
      parameters: {
        type: SchemaType.OBJECT,
        properties: {
          new_phone: {
            type: SchemaType.STRING,
            description: 'The number they gave, exactly as they wrote it, including any country code.',
          },
          new_name: {
            type: SchemaType.STRING,
            description: 'The name of the person taking over, if they said one. Leave out if they did not.',
          },
          said: {
            type: SchemaType.STRING,
            description: 'What they said about it, in their own words.',
          },
        },
        required: ['new_phone'],
      },
    },
    async run(args, ctx) {
      const phone = typeof args.new_phone === 'string' ? args.new_phone : ''
      if (!phone.trim()) {
        return {
          recorded: false,
          note: 'No number was given. Ask them for the number of the person who has taken over.',
        }
      }
      const handed = await recordContactHandover({
        accountId: ctx.accountId,
        fromContactId: ctx.contactId,
        newPhone: phone,
        newName: typeof args.new_name === 'string' ? args.new_name : null,
        said: typeof args.said === 'string' ? args.said : null,
        userId: ctx.userId ?? null,
      })
      if ((handed as { recorded?: unknown })?.recorded === true) {
        void agentRecordWritten(ctx.accountId, auditOf(ctx), {
          tool: 'contact_handed_over', op: 'create', target: { type: 'contact', id: ctx.contactId },
          extra: { recorded: 'note and task' },
        })
      }
      return handed
    },
  },

  my_conversation_history: {
    declaration: {
      name: 'my_conversation_history',
      description:
        'What this customer has discussed with us before, across every channel — WhatsApp, Instagram, Messenger and the rest. Use this when they refer to an earlier conversation ("like I said before", "the person I spoke to") and you need to know what that was about.',
      parameters: { type: SchemaType.OBJECT, properties: {} },
    },
    async run(_args, ctx) {
      const tz = await businessTimezone(ctx.accountId)
      const conversations = await prisma.conversation.findMany({
        where: { account_id: ctx.accountId, contact_id: ctx.contactId },
        select: { channel: true, last_message_text: true, last_message_at: true, status: true },
        orderBy: { last_message_at: 'desc' },
        take: MAX_ROWS,
      })
      if (conversations.length === 0) return { found: false, note: 'No earlier conversations on record.' }
      return {
        found: true,
        conversations: conversations.map((c) => ({
          channel: c.channel ?? 'whatsapp',
          status: c.status,
          last_spoke: humanDate(c.last_message_at, tz),
          about: c.last_message_text?.slice(0, 120) ?? null,
        })),
      }
    },
  },
  check_availability: {
    declaration: {
      name: 'check_availability',
      description:
        'The free appointment times on the business calendar. Use it when the customer wants to book a meeting, visit or appointment, or asks when someone is available. Offer two or three of the times it returns, by their label — never a time it did not return.',
      parameters: {
        type: SchemaType.OBJECT,
        properties: {
          days: {
            type: SchemaType.NUMBER,
            description: 'How many days ahead to look, from today. Leave out to use the business default.',
          },
        },
      },
    },
    async run(args, ctx) {
      const { freeSlots } = await import('@/lib/google/calendar')
      const days = typeof args.days === 'number' && args.days > 0 ? args.days : undefined
      const slots = await freeSlots(ctx.accountId, { days, limit: 12 })
      if (slots.length === 0) {
        return { found: false, note: 'No free times in that period. Offer to have a colleague arrange a time instead.' }
      }
      return {
        found: true,
        slots,
        note: 'Offer a few of these by label. When the customer picks one, book it with book_appointment using its start value exactly.',
      }
    },
  },

  book_appointment: {
    declaration: {
      name: 'book_appointment',
      description:
        'Book one of the times check_availability returned, after the customer has chosen it. It is checked again at the moment of booking. Only tell the customer it is booked if this says so.',
      parameters: {
        type: SchemaType.OBJECT,
        properties: {
          start: {
            type: SchemaType.STRING,
            description: 'The start value of the chosen slot, exactly as check_availability gave it.',
          },
          purpose: {
            type: SchemaType.STRING,
            description: 'What the appointment is about, in the customer’s words.',
          },
        },
        required: ['start'],
      },
    },
    async run(args, ctx) {
      const { bookAppointment } = await import('@/lib/google/calendar')
      const contact = await prisma.contact
        .findFirst({ where: { id: ctx.contactId, account_id: ctx.accountId }, select: { name: true, phone: true, alternate_phone: true } })
        .catch(() => null)
      const phone = usablePhone(contact)
      const res = await bookAppointment({
        accountId: ctx.accountId,
        userId: ctx.userId ?? (await anyOwner(ctx.accountId)),
        contactId: ctx.contactId || null,
        contactName: contact?.name ?? null,
        contactPhone: phone,
        slotStart: typeof args.start === 'string' ? args.start : '',
        purpose: typeof args.purpose === 'string' ? args.purpose.slice(0, 500) : null,
      })
      if (!res.ok) return { booked: false, note: res.reason }
      void agentRecordWritten(ctx.accountId, auditOf(ctx), {
        tool: 'book_appointment', op: 'create', target: { type: 'follow_up', id: res.followUpId },
        fields: ['start', ...(typeof args.purpose === 'string' ? ['purpose'] : [])],
        extra: ctx.contactId ? { contact_id: ctx.contactId } : undefined,
      })
      return {
        booked: true,
        when: res.label,
        meet_link: res.meetLink,
        note: res.meetLink
          ? 'Confirm the time to the customer and give them the Google Meet link.'
          : 'Confirm the time to the customer.',
      }
    },
  },
}

/** Handed to the model as its callable surface. */
/**
 * Every tool, read-only and write alike.
 *
 * Merged here rather than kept behind a second runner, so
 * runCustomerTool stays the single place a tool call is dispatched.
 * Two dispatchers would eventually disagree about error handling, and
 * the one that writes is the wrong one to get that wrong.
 */
const ALL_TOOLS: Record<string, CustomerToolImpl> = { ...TOOLS, ...REGISTRATION_TOOLS }

export const CUSTOMER_TOOL_DECLARATIONS: FunctionDeclaration[] = Object.values(ALL_TOOLS).map(
  (t) => t.declaration,
)

/** Tools that need a real conversation to act on, and are withheld
 *  where there isn't one — the Test screen, the evaluation suite. A
 *  declared tool that always fails teaches the model to distrust the
 *  ones that work. */
const NEEDS_CONVERSATION = new Set(['start_chatbot'])

/**
 * What this particular context may actually call.
 *
 * Built per turn rather than fixed, because the answer genuinely
 * differs: the same assistant on the same account can hand a live
 * WhatsApp thread to a chatbot and cannot hand a preview to anything.
 */
/** Tools that read the business's own data and nothing about any one
 *  customer, and write nothing: all a read-only context is given. */
const READ_ONLY_TOOLS = new Set(['search_records', 'product_catalog', 'registration_forms'])

/** Tools that change something: start a flow, write a call-back, record a
 *  handover, save or edit a registration. A draft must not do any of them
 *  — pressing "AI" in the composer saved a registration nobody sent, and
 *  the next draft called it a duplicate. */
export const SIDE_EFFECT_TOOLS: ReadonlySet<string> = new Set([
  'start_chatbot',
  'schedule_callback',
  'cancel_callback',
  'reschedule_callback',
  'contact_handed_over',
  'submit_registration',
  'add_registration_details',
  'book_appointment',
  'save_my_details',
])

const CALENDAR_TOOLS = new Set(['check_availability', 'book_appointment'])

/** Writes an anonymous website visitor may not make. See `anonymous`. */
const ANONYMOUS_BLOCKED_TOOLS = new Set(['submit_registration', 'add_registration_details', 'book_appointment'])

export function customerToolDeclarations(ctx: CustomerToolContext): FunctionDeclaration[] {
  const live = Boolean(ctx.conversationId && ctx.userId)
  return Object.entries(ALL_TOOLS)
    .filter(([name]) => live || !NEEDS_CONVERSATION.has(name))
    .filter(([name]) => name !== 'search_records' || ctx.canSearchTables)
    .filter(([name]) => !CALENDAR_TOOLS.has(name) || (ctx.calendarBooking && !ctx.readOnly && Boolean(ctx.contactId)))
    .filter(([name]) => !ctx.readOnly || READ_ONLY_TOOLS.has(name))
    .filter(([name]) => !ctx.noSideEffects || !SIDE_EFFECT_TOOLS.has(name))
    .filter(([name]) => !ctx.anonymous || !ANONYMOUS_BLOCKED_TOOLS.has(name))
    // Only a website visitor who has not given a number yet is asked for one.
    .filter(([name]) => name !== 'save_my_details' || Boolean(ctx.anonymous))
    .map(([, t]) => t.declaration)
}

export const CUSTOMER_TOOL_NAMES = Object.keys(ALL_TOOLS)

/**
 * Runs one tool by name.
 *
 * An unknown name returns an error object rather than throwing: the
 * model occasionally hallucinates a plausible-sounding tool, and the
 * correct response is to tell it that tool does not exist and let it try
 * again, not to fail the customer's message.
 */
export async function runCustomerTool(
  name: string,
  args: ToolArgs,
  ctx: CustomerToolContext,
): Promise<unknown> {
  const tool = ALL_TOOLS[name]
  // Only what this context was offered. A model can name a tool it was
  // never given — a registration during a read-only test, a hand-over
  // with no conversation — and the name alone must not be enough to run it.
  const offered = customerToolDeclarations(ctx).map((d) => d.name)
  if (!tool || !offered.includes(name)) {
    return { error: `No such tool: ${name}. Available: ${offered.join(', ')}` }
  }
  const writes = SIDE_EFFECT_TOOLS.has(name)
  try {
    const out = await tool.run(args, ctx)
    // Write tools only; argument names, never what the customer typed.
    if (writes) void agentToolCalled(ctx.accountId, auditOf(ctx), name, args, toolFailed(out) ? 'failure' : 'success')
    return out
  } catch (err) {
    if (writes) void agentToolCalled(ctx.accountId, auditOf(ctx), name, args, 'failure')
    // The customer must never see a database error. The model is told
    // the lookup failed so it can say so honestly and offer a handover.
    console.error(`[customer-tools] ${name} failed:`, err instanceof Error ? err.message : err)
    return { error: 'That lookup failed. Tell the customer you could not check right now and offer to have someone follow up.' }
  }
}

function toolFailed(out: unknown): boolean {
  if (!out || typeof out !== 'object') return false
  const o = out as Record<string, unknown>
  return 'error' in o || o.saved === false || o.scheduled === false || o.cancelled === false || o.moved === false || o.booked === false || o.started === false || o.recorded === false
}

/** Appended to the prompt when tools are available, so the model knows
 *  these exist and — more importantly — when not to answer without
 *  them. Without this it confidently guesses order statuses. */
export const CUSTOMER_TOOL_INSTRUCTION = [
  'LOOKING THINGS UP:',
  'You can look up this specific customer\'s own records — their enquiries, appointments, orders, past conversations — and the product catalog.',
  '- If they ask about their own application, appointment, order or status, look it up. Never answer from memory or assumption.',
  '- If a lookup returns nothing, say so plainly and offer to take their details. Do not invent a record.',
  '- Never state a price, date or reference number that did not come from a lookup or from the knowledge you were given.',
  '- You can only see this one customer. If they ask about someone else, explain you can only discuss their own records.',
  '',
  'CALL BACKS:',
  // A tool nobody is told when to use is a tool that does not get used.
  // The failure this fixes: a customer wrote "can you arrange a call
  // back for me tomorrow at 9 in the morning", the conversation was
  // handed to a person, and no reminder was created anywhere — the
  // agent had to notice the message and type it in by hand.
  '- If the customer names a time they want to be called — "tomorrow at 9", "this evening", "Monday morning" — record it with schedule_callback. Do this even when you are also passing the conversation to a colleague; the two are not alternatives.',
  '- If they want a call back they already booked cancelled, use cancel_callback; if they want it at another time, use reschedule_callback — never book a second one. Say it is done only when the tool says so.',
  // Confirming a time nobody wrote down is worse than not offering one.
  // The tool reports whether it saved, and that is what to go on.
  '- Only tell them a time is arranged after the tool says it was. If it reports a failure, say a colleague will be in touch and do not name a time.',
  '- Do not invent a time. If they ask to be called but name none, say somebody will call and leave it there.',
  '',
  'WHEN THE PERSON HAS CHANGED:',
  // The case this is for: these records hold a society's secretary by
  // their personal number, and secretaries retire. The person who
  // answers says so and gives the new one's number — and until now
  // nothing captured it, so the next campaign rang the same retired
  // person again. Worse, the assistant read "I am retired from service"
  // as a topic and offered them staff training.
  '- If they say they have retired, left, moved on, or that somebody else now holds the post — and they give a number — record it with contact_handed_over.',
  '- Never tell them our records have been updated. They have not been: a colleague rings the new number first, because a number typed into a message can be a digit short.',
  '- Do not offer them anything. Somebody who has just said they no longer hold the post is not a person to ask about courses or programmes. Thank them, and say somebody will contact the new person.',
].join('\n')

/**
 * The tool instruction for one account, built when it is asked for.
 *
 * The registration half is appended only when that account has
 * actually opened a form. A business that takes no registrations
 * should not have its assistant carrying instructions on how to take
 * one — that is an invitation to offer something which does not exist.
 */
/**
 * What to say on a channel that has no tools at all.
 *
 * A live voice session — the browser console and a WhatsApp call alike —
 * is a system prompt handed to Gemini and nothing else. No function
 * declarations are sent, so no lookup can happen and no registration can
 * be saved. It was being given the text-channel instruction anyway:
 * "look it up", "never answer from memory", and lately "you can register
 * this customer yourself, right now". On a phone call none of that is
 * true, and a model told to look something up it cannot reach either
 * invents the answer or stalls waiting for a result that never comes.
 *
 * So the spoken channels are told the truth about themselves.
 */
export const VOICE_NO_TOOLS_INSTRUCTION = [
  'WHAT YOU CANNOT DO ON THIS CALL:',
  '- You cannot look up their records, check an application, or take a registration while you are speaking. You have no access to those here.',
  '- So do not say you are checking, looking it up, or one moment. Nothing is being checked.',
  '- If they ask about their own registration, application or order, say plainly that you cannot see it on a call, and offer to have a colleague check and message them on WhatsApp.',
  '- If they want to register, tell them you will send the form on WhatsApp, or that a colleague will call them back. Do not collect their details by voice as though you were saving them, because you are not.',
  '- Everything you were told about this business above is still yours to answer from. This is about records and actions, not knowledge.',
].join('\n')

/**
 * The guided chats this account has allowed the assistant to start, and
 * what each one is for.
 *
 * The purpose comes from the knowledge entry the bot was connected
 * through, because that is where somebody already wrote it down. A bot
 * with no purpose recorded still gets listed by name — a name like
 * "Location Guide" carries most of it.
 */
async function startableChatbots(accountId: string): Promise<Array<{ name: string; purpose: string | null }>> {
  const flows = await prisma.flow.findMany({
    where: { account_id: accountId, flow_type: 'chatbot', ai_can_start: true, status: 'active' },
    select: { id: true, name: true, description: true },
    // A fixed order, so the prompt prefix stays byte-identical and cached.
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  })
  if (flows.length === 0) return []

  const entries = await prisma.aiKnowledgeItem.findMany({
    where: { account_id: accountId, kind: 'chatbot', source_ref: { in: flows.map((f) => f.id) } },
    select: { source_ref: true, description: true },
  })
  const purposeById = new Map(entries.map((e) => [e.source_ref, e.description]))

  return flows.map((f) => ({
    name: f.name,
    purpose: purposeById.get(f.id)?.trim() || f.description?.trim() || null,
  }))
}

export async function buildCustomerToolInstruction(
  accountId: string,
  opts: { searchTables?: readonly LoadedTable[] } = {},
): Promise<string> {
  // The tables it will search, when it will. Given as their own block so
  // it is clear these are looked up, not known.
  const tablesBlock = opts.searchTables?.length ? `\n\n${describeTables(opts.searchTables)}` : ''
  return (await buildToolInstructionBase(accountId)) + tablesBlock
}

async function buildToolInstructionBase(accountId: string): Promise<string> {
  const [forms, bots, booking] = await Promise.all([
    listRegistrationForms(accountId).catch(() => []),
    startableChatbots(accountId).catch(() => []),
    import('@/lib/google/calendar').then((m) => m.calendarBookingEnabled(accountId)).catch(() => false),
  ])

  const bookingBlock = booking
    ? [
        '',
        'APPOINTMENTS:',
        '- You can book appointments on the business calendar. When the customer wants to meet, visit or book a time, call check_availability and offer two or three of the times it returns.',
        '- When they pick one, book it with book_appointment. Say it is booked only when the tool says so, and give the Meet link if it returns one.',
        '- If the time is no longer free, offer the next free times. Never offer a time the tool did not return.',
      ].join('\n')
    : ''

  const botBlock =
    bots.length > 0
      ? [
          '',
          'GUIDED CHATS YOU CAN HAND OVER TO:',
          ...bots.map((b) => `- "${b.name}"${b.purpose ? ` — ${b.purpose}` : ''}`),
          '- Use start_chatbot only when the customer wants exactly what one of these does, and it would give them something you cannot: buttons, a map, a form, images.',
          '- It takes over the conversation. Never start one for a question you can answer in a sentence.',
          '- After starting one, send nothing. It has already messaged them.',
        ].join('\n')
      : ''

  if (forms.length === 0) return CUSTOMER_TOOL_INSTRUCTION + botBlock + bookingBlock

  // Named, and said last.
  //
  // Escalation topics are written into the prompt above this, and they
  // say "don't try to answer it yourself". An account that listed
  // "registration" back when the assistant genuinely could not take one
  // has an instruction that now actively blocks the thing it was just
  // given the ability to do — the customer says "I want to register for
  // this" and gets handed to a colleague who is not there. Naming the
  // forms and placing this last is what settles the conflict: the model
  // weights its final instruction most, and a concrete "you can do X
  // yourself" beats an abstract "hand X over".
  const names = forms.map((f) => f.name).join(', ')
  return [
    CUSTOMER_TOOL_INSTRUCTION,
    REGISTRATION_INSTRUCTION,
    [
      'THIS OVERRIDES ANY EARLIER INSTRUCTION TO HAND REGISTRATIONS OVER:',
      `- You can register this customer yourself, right now, for: ${names}.`,
      '- If an earlier instruction told you a colleague handles registration, it was written before you could do it and no longer applies. Take the registration.',
      '- Do not ask for a human, and do not emit a handoff action, for anything these tools can do. Hand over only if they ask for a person, or if a save keeps failing after you have tried.',
    ].join('\n'),
  ].join('\n\n') + botBlock + bookingBlock
}
