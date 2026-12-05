import { describe, expect, it } from 'vitest'
import { abSplitProblem, bucketFor, chooseVariant, variantForBucket, type AbVariant } from './ab-split'
import { validateStepsForActivation } from './validate'
import { builderInitialFromApi } from './builder-from-api'
import { toApiSteps } from '@/components/automations/automation-builder'

const two: AbVariant[] = [{ label: 'A', weight: 50 }, { label: 'B', weight: 50 }]

describe('A/B split choice', () => {
  it('gives the same person the same variant every time', () => {
    const ids = { automationId: 'auto-1', stepId: 'step-1', contactId: 'contact-42' }
    const first = chooseVariant(two, ids)
    for (let i = 0; i < 50; i++) expect(chooseVariant(two, ids)).toBe(first)
  })

  it('can give the same person a different variant in another automation or step', () => {
    const buckets = new Set<number>()
    for (let i = 0; i < 40; i++) buckets.add(bucketFor(`auto-${i}`, 'step', 'contact-1'))
    expect(buckets.size).toBeGreaterThan(5)
  })

  it('follows the weights over 10 000 contacts (70/30, 50/50, 4 ways) within 2 points', () => {
    const cases: AbVariant[][] = [
      [{ label: 'A', weight: 70 }, { label: 'B', weight: 30 }],
      two,
      [{ label: 'A', weight: 40 }, { label: 'B', weight: 30 }, { label: 'C', weight: 20 }, { label: 'D', weight: 10 }],
    ]
    for (const variants of cases) {
      const counts = variants.map(() => 0)
      for (let i = 0; i < 10000; i++) {
        counts[chooseVariant(variants, { automationId: 'a', stepId: 's', contactId: `contact-${i}` })]++
      }
      variants.forEach((v, j) => {
        expect(Math.abs((counts[j] / 10000) * 100 - v.weight)).toBeLessThanOrEqual(2)
      })
    }
  })

  it('maps buckets to slices on the cumulative weights', () => {
    const v = [{ label: 'A', weight: 70 }, { label: 'B', weight: 30 }]
    expect(variantForBucket(v, 0)).toBe(0)
    expect(variantForBucket(v, 69)).toBe(0)
    expect(variantForBucket(v, 70)).toBe(1)
    expect(variantForBucket(v, 99)).toBe(1)
  })

  it('with no contact picks at random but always a real variant', () => {
    const seen = new Set<number>()
    for (let i = 0; i < 200; i++) seen.add(chooseVariant(two, { automationId: 'a', stepId: 's', contactId: null }))
    expect([...seen].sort()).toEqual([0, 1])
  })
})

describe('A/B split validation', () => {
  const step = (variants: unknown) => ({ step_type: 'ab_split', step_config: { variants } })
  const issues = (variants: unknown) => validateStepsForActivation([step(variants)])

  it('accepts 2 to 4 variants totalling 100', () => {
    expect(issues(two)).toEqual([])
    expect(issues([{ label: 'A', weight: 70 }, { label: 'B', weight: 30 }])).toEqual([])
    expect(issues([25, 25, 25, 25].map((w, i) => ({ label: `V${i}`, weight: w })))).toEqual([])
  })
  it('rejects a total other than 100', () => {
    const r = issues([{ label: 'A', weight: 60 }, { label: 'B', weight: 30 }])
    expect(r).toHaveLength(1)
    expect(r[0].message).toContain('total 100%')
  })
  it('rejects fewer than 2 or more than 4 variants, or no list at all', () => {
    expect(issues([{ label: 'A', weight: 100 }])).toHaveLength(1)
    expect(issues([20, 20, 20, 20, 20].map((w, i) => ({ label: `V${i}`, weight: w })))).toHaveLength(1)
    expect(issues(undefined)).toHaveLength(1)
  })
  it('rejects an empty or too-long label and a bad weight', () => {
    expect(issues([{ label: ' ', weight: 50 }, { label: 'B', weight: 50 }])).toHaveLength(1)
    expect(issues([{ label: 'x'.repeat(31), weight: 50 }, { label: 'B', weight: 50 }])).toHaveLength(1)
    expect(issues([{ label: 'x'.repeat(30), weight: 50 }, { label: 'B', weight: 50 }])).toEqual([])
    expect(abSplitProblem({ variants: [{ label: 'A', weight: 50.5 }, { label: 'B', weight: 49.5 }] })).not.toBeNull()
    expect(abSplitProblem({ variants: [{ label: 'A', weight: 0 }, { label: 'B', weight: 100 }] })).not.toBeNull()
    expect(abSplitProblem({ variants: [{ label: 'A', weight: '50' }, { label: 'B', weight: 50 }] })).not.toBeNull()
  })
  it('checks the steps inside each variant too', () => {
    const r = validateStepsForActivation([
      {
        step_type: 'ab_split',
        step_config: { variants: two },
        branches: { v0: [{ step_type: 'send_message', step_config: { text: '' } }], v1: [{ step_type: 'send_message', step_config: { text: 'hi' } }] },
      },
    ])
    expect(r.map((i) => i.path)).toEqual(['steps[0].v0.steps[0].text'])
  })
})

describe('A/B split in the builder round trip', () => {
  it('the API tree opens in the builder with one branch per variant, and saves back the same', () => {
    const init = builderInitialFromApi({
      automation: { id: 'a1', name: 'x', trigger_type: 'new_message_received' },
      steps: [
        {
          id: 's1',
          step_type: 'ab_split',
          step_config: { variants: [{ label: 'A', weight: 70 }, { label: 'B', weight: 30 }] },
          branches: {
            yes: [],
            no: [],
            v0: [{ id: 's2', step_type: 'send_message', step_config: { text: 'A text' } }],
            v1: [{ id: 's3', step_type: 'send_message', step_config: { text: 'B text' } }],
          },
        },
      ],
    })
    const split = init?.steps[0]
    expect(Object.keys(split?.branches ?? {})).toEqual(['v0', 'v1'])
    expect(split?.branches?.v0.map((s) => s.cid)).toEqual(['s2'])
    expect(split?.branches?.v1.map((s) => s.cid)).toEqual(['s3'])

    const api = toApiSteps(init!.steps)
    expect(api[0].branches?.v0[0].step_config).toEqual({ text: 'A text' })
    expect(api[0].branches?.v1[0].step_config).toEqual({ text: 'B text' })
  })
})

describe('review fixes', () => {
  it('an empty or broken percentage reads as 0 for the editor, never "no variants"', async () => {
    const { readVariantsLenient } = await import('./ab-split')
    expect(readVariantsLenient({ variants: [{ label: 'A', weight: null }, { label: 'B', weight: 50 }] })).toEqual([{ label: 'A', weight: 0 }, { label: 'B', weight: 50 }])
    expect(readVariantsLenient({})).toEqual([])
  })
  it('the seed keeps a person in the same variant when the step id changes (a save)', async () => {
    const { chooseVariant, abSeed } = await import('./ab-split')
    const vs = [{ label: 'A', weight: 50 }, { label: 'B', weight: 50 }]
    const cfg = { variants: vs, seed: '0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e' }
    const seed = abSeed(cfg)!
    for (let i = 0; i < 50; i++) {
      const contactId = `contact-${i}`
      const before = chooseVariant(vs, { automationId: 'auto-1', stepId: abSeed(cfg) ?? 'step-old', contactId })
      const after = chooseVariant(vs, { automationId: 'auto-1', stepId: abSeed(cfg) ?? 'step-new', contactId })
      expect(after).toBe(before)
    }
    expect(seed).toBe(cfg.seed)
    expect(abSeed({ seed: 'not a seed!' })).toBeNull()
  })
})
