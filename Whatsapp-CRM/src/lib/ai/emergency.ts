/**
 * A medical emergency in a customer message (conversation-intelligence
 * plan, S7). For hospitals, clinics and anyone else who switches it on.
 *
 * Matched in code before the model is called, like the safety guard: a
 * person describing chest pain must get the emergency number at once, not
 * a question about which doctor they would like or their name. The
 * customer gets one fixed message with the business's emergency line, the
 * chat is handed to a person and the team is alerted.
 *
 * Words in English, Manglish and Malayalam. Deliberately about the person
 * (symptoms, accidents) — "do you have a casualty?" is a question for the
 * assistant, not an emergency. Pure.
 */

export interface EmergencySettings {
  enabled: boolean
  /** The number the customer is told to call ("0484 123 4567", "108"). */
  line: string
  /** Optional wording; {line} is replaced. Empty uses the built-in one. */
  message: string
}

export const EMERGENCY_LIMITS = { line: 30, message: 500 } as const
export const LINE_PATTERN = /^\+?[0-9][0-9 ()-]{1,28}$/

export function parseEmergencySettings(raw: unknown): EmergencySettings {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const line = typeof o.line === 'string' ? o.line.trim().slice(0, EMERGENCY_LIMITS.line) : ''
  const message = typeof o.message === 'string' ? o.message.replace(/\s+/g, ' ').trim().slice(0, EMERGENCY_LIMITS.message) : ''
  const validLine = LINE_PATTERN.test(line)
  // Never "on" without a number to give.
  return { enabled: o.enabled === true && validLine, line: validLine ? line : '', message }
}

interface Rule {
  kind: string
  /** Symptoms and events: always an emergency. */
  patterns: RegExp[]
  /** Names of conditions: also how people ask about a department or a
   *  price ("stroke unit timings?"), so only an emergency when it is about
   *  someone, or urgent, rather than an enquiry. */
  topics?: RegExp[]
}

// A question about a service, not a person in trouble: the condition is
// the NAME of the service — "stroke unit", "poisoning treatment cost",
// "seizure clinic". Only that exact shape counts (at most one word in
// between); a service word anywhere else in the message does not ("Stroke
// aanu, neuro department evide?" is an emergency). A false alarm beats a
// missed emergency. Pre-push reviews, 2026-12-20.
// Right after the condition word: a service word, optionally after one
// other service word ("stroke rehab package"). Nothing else may sit between.
const SERVICE_AFTER = /^\w*\s+((unit|treatment|rehab\w*|op|ward)\s+)?(unit|clinic|specialist|department|dept|op|treatment|cost|fees?|charges?|package|timings?|ward|centre|center|counsell?ing|surgery|rehab\w*)\b/i

/** Every mention of the condition names a service ("stroke unit"); one bare
 *  mention ("avanu stroke, stroke unit evide") makes it about a person. */
function onlyServiceNames(t: string, topics: readonly RegExp[]): boolean {
  let seen = false
  for (const p of topics) {
    const g = new RegExp(p.source, p.flags.includes('g') ? p.flags : p.flags + 'g')
    for (const m of t.matchAll(g)) {
      seen = true
      if (!SERVICE_AFTER.test(t.slice((m.index ?? 0) + m[0].length))) return false
    }
  }
  return seen
}
// About someone, or now. Family words match inside Manglish forms
// ("appachanu", "ammoommakku", "bharthavinu").
const PERSONAL = [
  /\b(my|our|we|us|he|she|him|her|his|father|mother|dad|mom|mummy|papa|son|daughter|wife|husband|child|baby|kid|brother|sister|uncle|aunt|grand\w+|nanna|thatha|muthassi\w*|friend|neighbou?r\w*|patient|now|urgent|urgently|immediately|help|emergency|ambulance|had|has|got|happened|having|vannu|varunnu|aayi|aanu|aan|aanennu|thonnunnu|ente|ippo|ippol|udane|pettannu|vegam|quick|fast|asap|sudden\w*|serious|critical|symptoms?|signs?|case|possible|paralysed|kazhichu|kudichu|took|swallowed|pills?|tablets?|mon|mol|ikka|avan\w*|aval\w*|ayaal\w*)\b/i,
  /(achan|amma|appa|uppa|umma|ammoomma|appooppan|chett|chechi|bharya|bhartha|makan|makal|aniyan|aniyath|kutti)/i,
  /(വന്നു|വരുന്നു|ആയി|ആണ്|അവന|അവൾ|എന്റെ|അച്ഛ|അമ്മ|അപ്പ|ഉപ്പ|ഉമ്മ|ചേട്ട|ചേച്ചി|ഭാര്യ|ഭർത്താവ|മക|കുട്ടി|ഇപ്പോൾ|ഉടനെ|ഉടൻ)/,
]

// \b does not work around Malayalam letters, so those patterns are plain.
const RULES: Rule[] = [
  {
    kind: 'chest pain',
    patterns: [/\bchest\s*pain/i, /\bnenj(u|il|ilu)?\s*(vedana|vedhana)/i, /നെഞ്ച(ു|ിൽ)?\s*വേദന/, /\battack\s*(vannu|aayi|aanu|und)/i],
    topics: [/\bheart\s*attack/i, /ഹൃദയാഘാതം/, /അറ്റാക്ക്/],
  },
  {
    kind: 'breathing trouble',
    patterns: [
      /\b(can'?t|cannot|unable\s+to|not\s+able\s+to)\s+breath/i,
      /\b(difficulty|trouble|problem)\s+(in\s+)?breath/i,
      /\bbreathing\s+(difficulty|problem|trouble)/i,
      /\bshort(ness)?\s+of\s+breath/i,
      /\b(sw|shw|s)asam\s*(mutt|kittunn?illa|edukkan\s*pattunn?illa)/i,
      /ശ്വാസം\s*(മുട്ട|കിട്ടുന്നില്ല|എടുക്കാൻ\s*പറ്റുന്നില്ല)/,
      /ശ്വാസതടസ്സ/,
    ],
  },
  {
    kind: 'unconscious or collapsed',
    patterns: [/\bunconscious/i, /\b(fainted|collapsed|passed\s+out)\b/i, /\bbodh(am)?\s*(poyi|illa|mill?a)/i, /ബോധം\s*(പോയ|ഇല്ല)/, /ബോധമില്ല/, /ബോധക്ഷയം/, /കുഴഞ്ഞുവീണ/],
  },
  {
    kind: 'heavy bleeding',
    patterns: [
      /\b(heavy|severe|lot\s+of|non[-\s]?stop)\s+bleeding/i,
      /\bbleeding\s+(a\s+lot|heavily|badly|won'?t\s+stop|not\s+stopping)/i,
      /\bchora\s*(nikkunn?illa|povunnu|orupad)/i,
      /രക്തസ്രാവം/,
      /(ചോര|രക്തം)\s*(നിൽക്കുന്നില്ല|നിക്കുന്നില്ല|പോകുന്നു|ഒരുപാട്)/,
    ],
  },
  { kind: 'stroke signs', patterns: [/\b(face|mouth)\s+(is\s+)?drooping/i], topics: [/\bstroke\b/i, /\bparalys/i, /സ്ട്രോക്ക്/, /പക്ഷാഘാതം/] },
  { kind: 'seizure', patterns: [/\bconvuls/i], topics: [/\bseizure/i, /\bfits\b/i, /\bapasmaram/i, /അപസ്മാരം/, /ജന്നി/] },
  {
    kind: 'accident or serious injury',
    patterns: [/\b(met\s+with\s+an?|road|bike|car)\s+accident/i, /\bserious(ly)?\s+injur/i, /\bapakadam/i, /അപകടം\s*(പറ്റി|ഉണ്ടായി)/, /ആക്സിഡന്റ്/],
  },
  {
    kind: 'poisoning or snake bite',
    topics: [/\bpoison(ed|ing)\b/i, /\boverdose/i],
    patterns: [/\b(swallowed|drank|consumed)\s+(poison|pesticide|acid)/i, /\bsnake\s*bite/i, /\bbitten\s+by\s+a\s+snake/i, /\bvisham\s*(kazhichu|kudichu)/i, /\bpaamb?u?\s*kadichu/i, /വിഷം\s*(കഴിച്ചു|കുടിച്ചു)/, /പാമ്പ്\s*കടിച്ചു/],
  },
  { kind: 'self-harm', patterns: [/\bsuicid/i, /\bkill\s+myself/i, /\bend\s+my\s+life/i, /\bathmahathya/i, /ആത്മഹത്യ/] },
]

export function detectEmergency(text: string): { kind: string } | null {
  const t = (text ?? '').slice(0, 2000)
  if (!t.trim()) return null
  const personal = PERSONAL.some((p) => p.test(t))
  for (const rule of RULES) {
    if (rule.patterns.some((p) => p.test(t))) return { kind: rule.kind }
    if (rule.topics?.some((p) => p.test(t)) && (personal || !onlyServiceNames(t, rule.topics))) return { kind: rule.kind }
  }
  return null
}

const MALAYALAM = /[ഀ-ൿ]/

/** The fixed message, in Malayalam when the customer wrote in Malayalam script. */
export function emergencyReply(settings: EmergencySettings, customerText: string): string {
  if (settings.message) return settings.message.replace(/\{line\}/g, settings.line)
  return MALAYALAM.test(customerText)
    ? `ഇത് അടിയന്തര സാഹചര്യമാണെന്ന് തോന്നുന്നു. ഉടൻ ${settings.line} എന്ന നമ്പറിൽ വിളിക്കുക, അല്ലെങ്കിൽ ഏറ്റവും അടുത്തുള്ള അത്യാഹിത വിഭാഗത്തിൽ എത്തുക. ഞങ്ങളുടെ ടീമിനെ അറിയിച്ചിട്ടുണ്ട്.`
    : `This sounds urgent. Please call ${settings.line} right away, or go to the nearest emergency department. Our team has been alerted.`
}

/** For the handover note and the alert. */
export function emergencyReason(kind: string): string {
  return `Possible medical emergency (${kind}) — the customer was given the emergency number.`
}
