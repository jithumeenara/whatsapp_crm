import { describe, expect, it } from 'vitest'
import { toApiSteps } from '@/components/automations/automation-builder'
import { builderInitialFromApi } from './builder-from-api'
import { insertSteps } from './steps-tree'

/** The builder saves and reloads a wait_outcome step with both branches. */

describe('wait_outcome round trip', () => {
  const config = { outcomes: ['paid', 'registered'], amount: 3, unit: 'days' }

  it('API tree -> builder -> API tree keeps the config and the yes/no steps', () => {
    const init = builderInitialFromApi({
      automation: { id: 'a1', name: 'n' },
      steps: [{
        id: 's1', step_type: 'wait_outcome', step_config: config,
        branches: {
          yes: [{ id: 'y1', step_type: 'add_tag', step_config: { tag_id: 't' } }],
          no: [{ id: 'n1', step_type: 'send_message', step_config: { text: 'still there?' } }],
        },
      }],
    })
    const step = init!.steps[0]
    expect(step.step_type).toBe('wait_outcome')
    expect(Object.keys(step.branches ?? {}).sort()).toEqual(['no', 'yes'])
    const api = toApiSteps(init!.steps)
    expect(api[0].step_config).toEqual(config)
    expect(api[0].branches?.yes[0].step_type).toBe('add_tag')
    expect(api[0].branches?.no[0].step_config).toEqual({ text: 'still there?' })
  })

  it('a step saved with no branches still shows yes and no columns', () => {
    const init = builderInitialFromApi({ automation: { id: 'a1' }, steps: [{ step_type: 'wait_outcome', step_config: config }] })
    expect(init!.steps[0].branches).toEqual({ yes: [], no: [] })
  })

  it('saves children under the step as yes / no rows', async () => {
    const rows: Array<{ step_type: string; parent_step_id: string | null; branch: string | null }> = []
    const db = { automationStep: { createMany: (a: { data: typeof rows }) => { rows.push(...a.data); return Promise.resolve({ count: a.data.length }) } } }
    const err = await insertSteps('a1', [{
      step_type: 'wait_outcome', step_config: config,
      branches: { yes: [{ step_type: 'add_tag', step_config: {} }], no: [{ step_type: 'close_conversation', step_config: {} }] },
    }], db as never)
    expect(err).toBeNull()
    const wait = rows.find((r) => r.step_type === 'wait_outcome')!
    expect(rows.filter((r) => r.parent_step_id !== null).map((r) => r.branch).sort()).toEqual(['no', 'yes'])
    expect(wait.parent_step_id).toBeNull()
  })
})
