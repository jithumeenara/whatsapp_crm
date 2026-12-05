import { createHash, randomInt } from 'crypto'

// ------------------------------------------------------------
// A/B split step: a run goes down one of 2-4 branches by percentage.
//
// Stored like a condition: children of the step carry `branch` = 'v0'..'v3'
// (the variant's position in config.variants) instead of 'yes' / 'no'.
// ------------------------------------------------------------

export interface AbVariant {
  label: string
  weight: number
}

export const AB_MIN_VARIANTS = 2
export const AB_MAX_VARIANTS = 4
export const AB_LABEL_MAX = 30
export const AB_BRANCH_KEYS = ['v0', 'v1', 'v2', 'v3'] as const

export function abBranchKey(index: number): string {
  return `v${index}`
}

/** The variants of a config, or null when the config is not usable. */
export function readVariants(config: unknown): AbVariant[] | null {
  const raw = (config as { variants?: unknown } | null | undefined)?.variants
  if (!Array.isArray(raw)) return null
  const out: AbVariant[] = []
  for (const v of raw) {
    if (!v || typeof v !== 'object') return null
    const { label, weight } = v as { label?: unknown; weight?: unknown }
    if (typeof label !== 'string' || typeof weight !== 'number') return null
    out.push({ label, weight })
  }
  return out
}

/** For showing a config being edited: a missing or empty percentage is 0,
 *  never "no variants" (a saved draft must not hide its branches). */
export function readVariantsLenient(config: unknown): AbVariant[] {
  const raw = (config as { variants?: unknown } | null | undefined)?.variants
  if (!Array.isArray(raw)) return []
  return raw.slice(0, AB_MAX_VARIANTS).map((v, i) => {
    const o = (v && typeof v === 'object' ? v : {}) as { label?: unknown; weight?: unknown }
    return {
      label: typeof o.label === 'string' ? o.label : String.fromCharCode(65 + i),
      weight: typeof o.weight === 'number' && Number.isFinite(o.weight) ? o.weight : 0,
    }
  })
}

/** The split's own random seed (kept across saves), or null for an old config. */
export function abSeed(config: unknown): string | null {
  const s = (config as { seed?: unknown } | null | undefined)?.seed
  return typeof s === 'string' && /^[0-9a-f-]{8,64}$/i.test(s) ? s : null
}

/** Why a config cannot be saved, or null when it is fine. Plain words. */
export function abSplitProblem(config: unknown): string | null {
  const raw = (config as { variants?: unknown } | null | undefined)?.variants
  if (!Array.isArray(raw)) return 'an A/B split needs a list of variants'
  if (raw.length < AB_MIN_VARIANTS || raw.length > AB_MAX_VARIANTS) {
    return `an A/B split needs ${AB_MIN_VARIANTS} to ${AB_MAX_VARIANTS} variants`
  }
  const variants = readVariants(config)
  if (!variants) return 'each variant needs a label and a percentage'
  for (const v of variants) {
    const label = v.label.trim()
    if (!label) return 'every variant needs a name'
    if (label.length > AB_LABEL_MAX) return `a variant name can be at most ${AB_LABEL_MAX} characters`
    if (!Number.isInteger(v.weight) || v.weight < 1 || v.weight > 100) {
      return 'each percentage must be a whole number from 1 to 100'
    }
  }
  const total = variants.reduce((n, v) => n + v.weight, 0)
  if (total !== 100) return `the percentages must total 100% (they total ${total}%)`
  return null
}

/** 0-99, the same for the same three ids every time. */
export function bucketFor(automationId: string, stepId: string, contactId: string): number {
  const digest = createHash('sha256').update(`${automationId}:${stepId}:${contactId}`).digest()
  // 32 bits of the hash; the bias of "% 100" over 2^32 is below 1e-7.
  return digest.readUInt32BE(0) % 100
}

/** Index of the variant whose slice of 0-99 holds `bucket`. */
export function variantForBucket(variants: AbVariant[], bucket: number): number {
  let upto = 0
  for (let i = 0; i < variants.length; i++) {
    upto += variants[i].weight
    if (bucket < upto) return i
  }
  return variants.length - 1
}

/**
 * Which variant this run takes. With a contact the answer is fixed by
 * hash(automation + step + contact), so a person always gets the same one
 * even when the automation runs again. Without one (a time-based run with
 * no audience) it is random.
 */
export function chooseVariant(
  variants: AbVariant[],
  ids: { automationId: string; stepId: string; contactId: string | null },
): number {
  const bucket = ids.contactId ? bucketFor(ids.automationId, ids.stepId, ids.contactId) : randomInt(100)
  return variantForBucket(variants, bucket)
}

/** What the step log says: "variant=B; branch=v1". */
export function abLogDetail(label: string, index: number): string {
  return `variant=${label}; branch=${abBranchKey(index)}`
}
