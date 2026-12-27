/**
 * Industry playbooks (conversation-intelligence plan, S4).
 *
 * How a business wants an enquiry moved forward, as data the account can
 * edit: the goal, the details worth finding out (in order), the signs a
 * customer is ready, the step to offer (booking, visit, quotation…), the
 * tone, when to bring in the team, what never to do and the words its
 * customers use. One engine reads it; a new kind of business is a new
 * preset, not new code.
 *
 * Pure — no database. The model only reads the result as guidance; what
 * is already known comes from conversation memory (code), so "still to
 * find out" is decided here, not by the model. Every other rule in the
 * prompt still applies and wins.
 */

import { memoryKey, type ConversationMemory } from './conversation-memory'

export const CONVERSION_ACTIONS = ['booking', 'visit', 'quotation', 'admission', 'order', 'test_drive', 'reservation', 'callback'] as const
export type ConversionAction = (typeof CONVERSION_ACTIONS)[number]

export interface PlaybookItem {
  /** lower_snake_case, the same key conversation memory stores the fact under. */
  key: string
  /** What to find out, in plain words. */
  label: string
}

/**
 * One row of "when the customer… → first step → go further when… → urgent
 * if…" (rebuild phase 3). Understand picks the row, code puts the first
 * step on the plan; the reply only points further when the customer asks.
 */
export interface FirstStep {
  /** The kind of request, in plain words ("describes a common symptom"). */
  when: string
  /** Where this business starts ("A General OP consultation first"). */
  first: string
  /** When to go past the first step, or ''. */
  further: string
  /** Signs that make it urgent, or ''. Added to what counts as a red flag. */
  urgent: string
}

export interface Playbook {
  goal: string
  find_out: PlaybookItem[]
  buying_signals: string[]
  conversion: { action: ConversionAction; label: string }
  tone: string
  escalate_when: string[]
  avoid: string[]
  glossary: Array<{ term: string; meaning: string }>
  /** Only present when there is at least one row, so older playbooks read the same. */
  first_steps?: FirstStep[]
}

export const PLAYBOOK_LIMITS = {
  goal: 300,
  tone: 200,
  conversionLabel: 80,
  line: 160,
  findOut: 8,
  signals: 10,
  escalate: 8,
  avoid: 8,
  glossary: 20,
  term: 40,
  firstSteps: 8,
} as const

// ── Cleaning ───────────────────────────────────────────────────────────

/** One line: control characters and line breaks gone, spaces collapsed. */
function line(raw: unknown, max: number): string {
  if (typeof raw !== 'string') return ''
  return raw
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .trim()
}

function lines(raw: unknown, max: number, each: number = PLAYBOOK_LIMITS.line): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    const v = line(item, each)
    const k = v.toLowerCase()
    if (!v || seen.has(k)) continue
    seen.add(k)
    out.push(v)
    if (out.length >= max) break
  }
  return out
}

/** A key from a label: its first words, lower_snake_case, at most 32 characters. */
export function keyFromLabel(label: string): string | null {
  const words = label
    .toLowerCase()
    .replace(/[^a-z0-9\s_]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !STOP.has(w))
    .slice(0, 3)
  return memoryKey(words.join('_'))
}
const STOP = new Set(['the', 'a', 'an', 'of', 'or', 'and', 'for', 'to', 'their', 'your', 'they', 'what', 'which', 'when', 'how', 'is', 'are', 'if', 'any', 'in', 'on', 'with'])

/**
 * Whatever was stored or sent, made safe: unknown fields dropped, every
 * string one capped line, lists capped and de-duplicated, keys checked.
 * Returns null when nothing usable is left (no goal and nothing to find out).
 */
export function normalizePlaybook(raw: unknown): Playbook | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>

  const find_out: PlaybookItem[] = []
  const keys = new Set<string>()
  if (Array.isArray(o.find_out)) {
    for (const item of o.find_out) {
      const r = (item && typeof item === 'object' ? item : { label: item }) as Record<string, unknown>
      const label = line(r.label, PLAYBOOK_LIMITS.line)
      if (!label) continue
      const key = memoryKey(r.key) ?? keyFromLabel(label)
      if (!key || keys.has(key)) continue
      keys.add(key)
      find_out.push({ key, label })
      if (find_out.length >= PLAYBOOK_LIMITS.findOut) break
    }
  }

  const conv = (o.conversion && typeof o.conversion === 'object' ? o.conversion : {}) as Record<string, unknown>
  const action = CONVERSION_ACTIONS.find((a) => a === conv.action) ?? 'callback'
  const conversion = { action, label: line(conv.label, PLAYBOOK_LIMITS.conversionLabel) || DEFAULT_CONVERSION_LABEL[action] }

  const glossary: Playbook['glossary'] = []
  if (Array.isArray(o.glossary)) {
    const seen = new Set<string>()
    for (const item of o.glossary) {
      if (!item || typeof item !== 'object') continue
      const r = item as Record<string, unknown>
      const term = line(r.term, PLAYBOOK_LIMITS.term)
      const meaning = line(r.meaning, PLAYBOOK_LIMITS.line)
      if (!term || !meaning || seen.has(term.toLowerCase())) continue
      seen.add(term.toLowerCase())
      glossary.push({ term, meaning })
      if (glossary.length >= PLAYBOOK_LIMITS.glossary) break
    }
  }

  const first_steps: FirstStep[] = []
  if (Array.isArray(o.first_steps)) {
    const seen = new Set<string>()
    for (const item of o.first_steps) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const r = item as Record<string, unknown>
      const when = line(r.when, PLAYBOOK_LIMITS.line)
      const first = line(r.first, PLAYBOOK_LIMITS.line)
      if (!when || !first || seen.has(when.toLowerCase())) continue
      seen.add(when.toLowerCase())
      first_steps.push({ when, first, further: line(r.further, PLAYBOOK_LIMITS.line), urgent: line(r.urgent, PLAYBOOK_LIMITS.line) })
      if (first_steps.length >= PLAYBOOK_LIMITS.firstSteps) break
    }
  }

  const goal = line(o.goal, PLAYBOOK_LIMITS.goal)
  if (!goal && !find_out.length) return null
  return {
    goal,
    find_out,
    buying_signals: lines(o.buying_signals, PLAYBOOK_LIMITS.signals),
    conversion,
    tone: line(o.tone, PLAYBOOK_LIMITS.tone),
    escalate_when: lines(o.escalate_when, PLAYBOOK_LIMITS.escalate),
    avoid: lines(o.avoid, PLAYBOOK_LIMITS.avoid),
    glossary,
    ...(first_steps.length ? { first_steps } : {}),
  }
}

export const DEFAULT_CONVERSION_LABEL: Record<ConversionAction, string> = {
  booking: 'Book an appointment',
  visit: 'Visit us',
  quotation: 'Get a quotation',
  admission: 'Take admission',
  order: 'Place an order',
  test_drive: 'Book a test drive',
  reservation: 'Reserve a table',
  callback: 'Get a call back from the team',
}

// ── Settings ───────────────────────────────────────────────────────────

export interface PlaybookSettings {
  enabled: boolean
  /** The preset it started from (for "reset" and the picker); null = written from scratch. */
  preset: PresetId | null
  /** The account's own copy, edited or not. Null = use the preset as it is. */
  playbook: Playbook | null
}

export const PLAYBOOK_OFF: PlaybookSettings = { enabled: false, preset: null, playbook: null }

export function parsePlaybookSettings(raw: unknown): PlaybookSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return PLAYBOOK_OFF
  const o = raw as Record<string, unknown>
  const preset = isPresetId(o.preset) ? o.preset : null
  return { enabled: o.enabled === true, preset, playbook: normalizePlaybook(o.playbook) }
}

/** The playbook replies follow, or null when switched off or empty. */
export function effectivePlaybook(s: PlaybookSettings): Playbook | null {
  if (!s.enabled) return null
  return s.playbook ?? (s.preset ? PLAYBOOK_PRESETS[s.preset].playbook : null)
}

// ── Prompt ─────────────────────────────────────────────────────────────

/** The same for every customer of the business — goes with the stable prompt. */
export function playbookPromptBlock(p: Playbook): string {
  const out: string[] = [
    'BUSINESS PLAYBOOK (how this business wants enquiries handled; every other rule in this prompt still applies and wins if they disagree):',
  ]
  if (p.goal) out.push(`Goal: ${p.goal}`)
  out.push(
    `Next step to offer: ${p.conversion.label}. Offer it when the customer shows a buying signal or asks how to go ahead — once, plainly, never pushed on someone who only wants information.`,
  )
  if (p.buying_signals.length) out.push('Buying signals:', ...p.buying_signals.map((s) => `- ${s}`))
  if (p.tone) out.push(`Tone: ${p.tone}`)
  if (p.escalate_when.length) out.push('Bring in the team when:', ...p.escalate_when.map((s) => `- ${s}`))
  if (p.avoid.length) out.push('Never:', ...p.avoid.map((s) => `- ${s}`))
  if (p.glossary.length) out.push('Words customers use:', ...p.glossary.map((g) => `- ${g.term}: ${g.meaning}`))
  return out.join('\n')
}

function tokens(key: string): string[] {
  return key.split('_').filter(Boolean)
}

/** A detail counts as known when memory holds a fact under the same key,
 *  or under a key containing all of its words ("name" ⊂ "patient_name"). */
export function isKnown(item: PlaybookItem, memory: ConversationMemory | null | undefined): boolean {
  if (!memory?.facts.length) return false
  const want = tokens(item.key)
  return memory.facts.some((f) => {
    if (f.key === item.key) return true
    const have = new Set(tokens(f.key))
    return want.length > 0 && want.every((t) => have.has(t))
  })
}

export function stillToFindOut(p: Playbook, memory: ConversationMemory | null | undefined): PlaybookItem[] {
  return p.find_out.filter((i) => !isKnown(i, memory))
}

/**
 * This turn's part: what is still unknown, decided in code from the
 * conversation's memory. Empty when the playbook has nothing to find out.
 */
export function playbookTurnBlock(p: Playbook, memory: ConversationMemory | null | undefined): string {
  if (!p.find_out.length) return ''
  const left = stillToFindOut(p, memory)
  if (!left.length) {
    return `PLAYBOOK — WHAT IS KNOWN: everything the business needs for "${p.conversion.label}" is already known. Do not ask for any of it again; if they have not taken that step yet and seem ready, offer it.`
  }
  return [
    `PLAYBOOK — DETAILS THAT HELP (in this order; ask at most one per reply, only after answering what they asked, and only when they are moving towards "${p.conversion.label}". Someone who only wants information is not asked anything):`,
    ...left.map((i) => `- ${i.label}`),
  ].join('\n')
}

/** Keys the memory notes should use, so "known" lines up with the playbook. */
export function playbookKeys(p: Playbook | null): string[] {
  return p ? p.find_out.map((i) => i.key) : []
}

// ── Presets: the owner's 15 kinds of business ──────────────────────────

export const PRESET_IDS = [
  'hospital', 'training', 'electronics', 'furniture', 'grocery', 'sports', 'driving_school', 'real_estate',
  'vehicle_showroom', 'clothing', 'beauty_store', 'restaurant', 'service_centre', 'travel_agency', 'custom',
] as const
export type PresetId = (typeof PRESET_IDS)[number]

export function isPresetId(v: unknown): v is PresetId {
  return typeof v === 'string' && (PRESET_IDS as readonly string[]).includes(v)
}

const F = (label: string, key: string): PlaybookItem => ({ key, label })
const R = (when: string, first: string, further = '', urgent = ''): FirstStep => ({ when, first, further, urgent })

/** The same two rows for every kind of shop. */
const SHOP_ROWS = (urgent = ''): FirstStep[] => [
  R('asks the price or whether something is in stock', 'Give the price and stock from the catalogue or knowledge, then offer to order or reserve it', 'they want a bulk, corporate or custom order'),
  R('complains about a damaged, wrong or late order', 'Say sorry once, ask for the order number and a photo, then offer a colleague', '', urgent),
]

export const PLAYBOOK_PRESETS: Record<PresetId, { label: string; playbook: Playbook }> = {
  hospital: {
    label: 'Hospital / healthcare',
    playbook: {
      goal: 'Help the patient reach the right department or doctor and book a consultation; anything urgent goes to emergency care first.',
      find_out: [F('What the problem is and since when', 'problem'), F('Who the patient is (self or family) and their age', 'who_for'), F('Preferred day and time', 'preferred_time'), F('Patient name', 'patient_name')],
      buying_signals: ['Asks for a doctor, a time or the OP fee', 'Says they want to come today or tomorrow', 'Asks how to book'],
      conversion: { action: 'booking', label: 'Book a consultation' },
      tone: 'Calm, respectful and reassuring. No jokes, slang, hearts or casual exclamations.',
      escalate_when: ['Chest pain, breathing trouble, heavy bleeding, fainting, stroke signs or a serious injury: give the casualty contact first', 'The patient asks for a specific doctor\'s personal opinion or test results'],
      avoid: ['Diagnosing, naming a disease or suggesting medicine or doses', 'Promising a time slot or a doctor before the team confirms it'],
      glossary: [{ term: 'OP', meaning: 'outpatient consultation' }, { term: 'casualty', meaning: 'emergency department' }, { term: 'IP', meaning: 'admission as an in-patient' }],
      first_steps: [
        R('describes a common symptom (headache, fever, cough, body pain, stomach upset)', 'A General Medicine (general OP) consultation first; the doctor refers them to a specialist if needed', 'they ask for a specialist or a department by name, or say a doctor referred them', 'chest pain, breathing trouble, fainting, heavy bleeding, stroke signs, a serious injury or poisoning'),
        R('asks about a test or a scan', 'Say whether a doctor\'s prescription is needed, the timing and how to book', 'they already have a prescription'),
        R('asks about a child\'s health problem', 'A consultation with the children\'s doctor (paediatrics) if the hospital has one, else general OP', 'they ask for a specialist by name', 'a child with fits, high fever with drowsiness, or not responding'),
      ],
    },
  },
  training: {
    label: 'Training centre / educational institute',
    playbook: {
      goal: 'Help the student choose the right course or batch and get them to enrol, visit or attend a demo class.',
      find_out: [F('Which course or subject interests them', 'course'), F('Their current qualification or level', 'qualification'), F('Preferred mode or batch timing (online, offline, weekend)', 'batch_timing'), F('Student name', 'student_name')],
      buying_signals: ['Asks about fees, instalments or the next batch start date', 'Asks about placement or certificate', 'Asks how to join or pay'],
      conversion: { action: 'admission', label: 'Enrol or book a demo class' },
      tone: 'Friendly and encouraging, like a helpful counsellor.',
      escalate_when: ['Asks for a fee discount or scholarship beyond what is published', 'A parent wants to speak to a counsellor'],
      avoid: ['Guaranteeing a job or a placement', 'Quoting a fee or batch date that is not in the knowledge'],
      glossary: [{ term: 'batch', meaning: 'a class group starting on a set date' }, { term: 'fees', meaning: 'course fee' }],
      first_steps: [
        R('asks about a course in general', 'A short answer and the next batch date, then offer a counselling call or a demo class', 'they ask about fees, syllabus or placement in detail'),
        R('is not sure which course to choose', 'Ask their current qualification and goal, then suggest at most two courses', 'they name the course they want'),
      ],
    },
  },
  electronics: {
    label: 'Computer / electronics shop',
    playbook: {
      goal: 'Find the right product for their use and budget and get them to order or visit the shop.',
      find_out: [F('What they need it for', 'use'), F('Budget', 'budget'), F('Preferred brand or specifications', 'brand'), F('Delivery or pick-up, and their area', 'location')],
      buying_signals: ['Asks for the price, stock or EMI', 'Compares two models', 'Asks for delivery or the shop location'],
      conversion: { action: 'order', label: 'Order or reserve the product' },
      tone: 'Helpful and clear, like a knowledgeable shop assistant; no jargon unless they use it.',
      escalate_when: ['A bulk or corporate order', 'A warranty or repair complaint'],
      avoid: ['Inventing specifications, stock or offers not in the knowledge'],
      glossary: [{ term: 'EMI', meaning: 'monthly instalments' }, { term: 'config', meaning: 'specifications' }],
      first_steps: SHOP_ROWS(),
    },
  },
  furniture: {
    label: 'Furniture shop',
    playbook: {
      goal: 'Understand the room and style they want and get them to visit the showroom or place an order.',
      find_out: [F('Which item and for which room', 'item'), F('Size or space available', 'size'), F('Budget', 'budget'), F('Delivery area', 'location')],
      buying_signals: ['Asks for the price or catalogue photos', 'Asks about delivery or fitting', 'Asks for the showroom location'],
      conversion: { action: 'visit', label: 'Visit the showroom or order' },
      tone: 'Warm and helpful.',
      escalate_when: ['Custom-made or bulk orders', 'A damage or delivery complaint'],
      avoid: ['Promising a delivery date the team has not confirmed'],
      glossary: [{ term: 'cot', meaning: 'bed frame' }, { term: 'teak', meaning: 'teak wood' }],
      first_steps: SHOP_ROWS(),
    },
  },
  grocery: {
    label: 'Supermarket / grocery',
    playbook: {
      goal: 'Help them find items and place an order for delivery or pick-up.',
      find_out: [F('Items and quantities', 'items'), F('Delivery address or area', 'location'), F('Delivery time wanted', 'delivery_time')],
      buying_signals: ['Sends a list of items', 'Asks for home delivery', 'Asks whether something is in stock'],
      conversion: { action: 'order', label: 'Place the order' },
      tone: 'Quick, friendly and short.',
      escalate_when: ['A wrong or missing item in a delivered order', 'A bulk or shop order'],
      avoid: ['Confirming stock or prices that are not in the knowledge'],
      glossary: [{ term: 'kilo', meaning: 'kilogram (kg)' }],
      first_steps: SHOP_ROWS(),
    },
  },
  sports: {
    label: 'Sports shop',
    playbook: {
      goal: 'Find the right gear for their sport and level and get them to order or visit.',
      find_out: [F('Which sport and item', 'item'), F('Size or age group', 'size'), F('Budget', 'budget')],
      buying_signals: ['Asks for the price or stock', 'Asks about a size', 'Asks for a team or club order'],
      conversion: { action: 'order', label: 'Order or reserve the item' },
      tone: 'Energetic and friendly.',
      escalate_when: ['Team, school or club bulk orders'],
      avoid: ['Inventing stock, sizes or offers'],
      glossary: [],
      first_steps: SHOP_ROWS(),
    },
  },
  driving_school: {
    label: 'Driving school',
    playbook: {
      goal: 'Get the learner enrolled in the right course (two-wheeler, four-wheeler or both) and help with licence steps.',
      find_out: [F('Two-wheeler, four-wheeler or both', 'vehicle_type'), F('Do they have a learner\'s licence already', 'learner_licence'), F('Preferred class time', 'class_time'), F('Learner name', 'learner_name')],
      buying_signals: ['Asks about fees or duration', 'Asks when classes start', 'Asks how to join'],
      conversion: { action: 'admission', label: 'Join the course' },
      tone: 'Patient and encouraging.',
      escalate_when: ['Licence test or RTO questions the knowledge does not answer'],
      avoid: ['Guaranteeing that they will pass the test'],
      glossary: [{ term: 'LL', meaning: 'learner\'s licence' }, { term: 'RTO', meaning: 'regional transport office' }, { term: 'H test', meaning: 'the driving test track' }],
      first_steps: [
        R('asks for a class slot or how to join', 'Give the course options and free slots, then offer to enrol', 'they ask for a special timing or a home pick-up'),
        R('asks about the licence process', 'The learner\'s licence comes first, then the driving test, as the knowledge says', 'they already have a learner\'s licence'),
      ],
    },
  },
  real_estate: {
    label: 'Real estate',
    playbook: {
      goal: 'Understand what property they want and arrange a site visit with the team.',
      find_out: [F('Buy or rent, and what type (plot, house, flat, commercial)', 'property_type'), F('Preferred location', 'location'), F('Budget', 'budget'), F('When they plan to buy or move', 'timeline')],
      buying_signals: ['Asks for the price per cent or per square foot', 'Asks for photos or the exact location', 'Asks about loans or documents', 'Wants to see the property'],
      conversion: { action: 'visit', label: 'Book a site visit' },
      tone: 'Professional and trustworthy.',
      escalate_when: ['Price negotiation', 'Legal or document questions'],
      avoid: ['Promising a price, a discount or clear title before the team confirms it'],
      glossary: [{ term: 'cent', meaning: 'unit of land area (about 435.6 sq ft)' }, { term: 'villa', meaning: 'independent house in a project' }],
      first_steps: [
        R('asks about a particular property', 'Give the key facts (location, size, price if published), then offer a site visit', 'they talk about budget, a loan or a price negotiation'),
        R('asks what properties are available', 'Ask buy or rent and the area, then share up to three matches', 'they give a budget and an area'),
      ],
    },
  },
  vehicle_showroom: {
    label: 'Automobile / vehicle showroom',
    playbook: {
      goal: 'Find the right model and variant and book a test drive or a showroom visit.',
      find_out: [F('Which model or type of vehicle', 'model'), F('Budget, and cash, loan or exchange', 'budget'), F('Fuel type or variant preferred', 'variant'), F('When they plan to buy', 'timeline')],
      buying_signals: ['Asks for the on-road price or offers', 'Asks about the exchange value or a loan', 'Asks for a test drive or waiting time'],
      conversion: { action: 'test_drive', label: 'Book a test drive' },
      tone: 'Confident and friendly, never pushy.',
      escalate_when: ['Exchange valuation or a loan approval', 'A service or delivery complaint'],
      avoid: ['Quoting on-road prices, offers or delivery dates not in the knowledge'],
      glossary: [{ term: 'on-road', meaning: 'price including tax, registration and insurance' }, { term: 'exchange', meaning: 'trading in their old vehicle' }],
    },
  },
  clothing: {
    label: 'Clothing / fashion store',
    playbook: {
      goal: 'Help them find the right item, size and colour and get them to order or visit.',
      find_out: [F('What item and for whom or which occasion', 'item'), F('Size', 'size'), F('Colour or style preferred', 'style'), F('Budget', 'budget')],
      buying_signals: ['Asks for the price, sizes or photos', 'Asks about delivery or returns', 'Asks for the shop location'],
      conversion: { action: 'order', label: 'Order or reserve the item' },
      tone: 'Warm and stylish, short sentences.',
      escalate_when: ['An exchange, a return or a damaged item', 'Bulk or wedding orders'],
      avoid: ['Inventing stock, sizes or discounts'],
      glossary: [],
      first_steps: SHOP_ROWS(),
    },
  },
  beauty_store: {
    label: 'Beauty / cosmetics store',
    playbook: {
      goal: 'Suggest products that suit them and get them to order or visit.',
      find_out: [F('What they are looking for', 'need'), F('Skin or hair type, if it matters', 'skin_type'), F('Budget', 'budget')],
      buying_signals: ['Asks for the price or availability', 'Asks whether it suits their skin', 'Asks for delivery'],
      conversion: { action: 'order', label: 'Order the product' },
      tone: 'Friendly and caring.',
      escalate_when: ['A skin reaction or an allergy complaint'],
      avoid: ['Medical or treatment claims', 'Promising results'],
      glossary: [],
      first_steps: SHOP_ROWS('swelling of the face or lips, or trouble breathing after using a product'),
    },
  },
  restaurant: {
    label: 'Restaurant / food business',
    playbook: {
      goal: 'Take the order or the table booking quickly and correctly.',
      find_out: [F('Dine in, takeaway or delivery', 'order_type'), F('Items and quantities', 'items'), F('Number of people and time, for a table', 'party_size'), F('Delivery address or area', 'location')],
      buying_signals: ['Asks for the menu or today\'s special', 'Asks about delivery', 'Asks for a table'],
      conversion: { action: 'reservation', label: 'Place the order or reserve a table' },
      tone: 'Quick, warm and appetising.',
      escalate_when: ['Large party or catering orders', 'A complaint about food or delivery'],
      avoid: ['Promising dishes or delivery times that are not in the knowledge'],
      glossary: [{ term: 'parcel', meaning: 'takeaway' }, { term: 'meals', meaning: 'Kerala rice meals (thali)' }],
    },
  },
  service_centre: {
    label: 'Service centre',
    playbook: {
      goal: 'Understand the problem and book a service slot or a pick-up.',
      find_out: [F('Which product or vehicle and model', 'product'), F('What the problem is', 'problem'), F('Under warranty or not', 'warranty'), F('Preferred day for service', 'preferred_time')],
      buying_signals: ['Asks for the service charge or time needed', 'Asks for pick-up', 'Asks for a slot'],
      conversion: { action: 'booking', label: 'Book a service slot' },
      tone: 'Practical, clear and patient.',
      escalate_when: ['A repeat complaint about the same fault', 'A warranty dispute'],
      avoid: ['Promising a repair cost or time before inspection'],
      glossary: [{ term: 'pick-up', meaning: 'collecting the item from the customer' }],
    },
  },
  travel_agency: {
    label: 'Travel agency',
    playbook: {
      goal: 'Understand the trip and get them a quotation or a booking.',
      find_out: [F('Where they want to go', 'destination'), F('Travel dates', 'travel_dates'), F('Number of travellers', 'travellers'), F('Budget or package type', 'budget')],
      buying_signals: ['Asks for the package price or what is included', 'Gives dates', 'Asks about visa or payment'],
      conversion: { action: 'quotation', label: 'Get a quotation' },
      tone: 'Enthusiastic and helpful.',
      escalate_when: ['Visa or passport questions the knowledge does not answer', 'Group or corporate trips'],
      avoid: ['Quoting fares or availability that are not in the knowledge'],
      glossary: [{ term: 'package', meaning: 'a trip with stay, transport and sightseeing included' }],
    },
  },
  custom: {
    label: 'Other / custom business',
    playbook: {
      goal: 'Understand what the customer needs and help them take the next step with the business.',
      find_out: [F('What they need', 'need'), F('When they need it', 'timeline'), F('Their name', 'name')],
      buying_signals: ['Asks for the price or availability', 'Asks how to go ahead'],
      conversion: { action: 'callback', label: 'Get a call back from the team' },
      tone: 'Friendly and professional.',
      escalate_when: ['A complaint', 'Anything the knowledge does not answer'],
      avoid: ['Guessing prices, dates or anything not in the knowledge'],
      glossary: [],
    },
  },
}

/** A preset to suggest from the company profile. */
export function suggestPreset(category: string | null | undefined, section: string | null | undefined): PresetId {
  const s = `${section ?? ''}`.toLowerCase()
  const c = `${category ?? ''}`.toLowerCase()
  if (/driving/.test(s)) return 'driving_school'
  if (/hospital|clinic|lab|dental|ayurveda|physio|veterinary|pharmacy/.test(s) || /health|medical/.test(c)) return 'hospital'
  if (/electronic/.test(s)) return 'electronics'
  if (/furniture/.test(s)) return 'furniture'
  if (/grocer|supermarket/.test(s)) return 'grocery'
  if (/sport/.test(s)) return 'sports'
  if (/clothing|fashion/.test(s)) return 'clothing'
  if (/cosmetic|salon|spa/.test(s)) return 'beauty_store'
  if (/service|repair/.test(s)) return 'service_centre'
  if (/dealership|rental/.test(s) && /auto/.test(c)) return 'vehicle_showroom'
  if (/restaurant|cafe|bakery|catering|kitchen/.test(s) || /food/.test(c)) return 'restaurant'
  if (/travel|tour/.test(s)) return 'travel_agency'
  if (/education|training/.test(c)) return 'training'
  if (/real estate/.test(c)) return 'real_estate'
  if (/automotive/.test(c)) return 'vehicle_showroom'
  if (/beauty/.test(c)) return 'beauty_store'
  return 'custom'
}
