import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { builderInitialFromApi } from './builder-from-api'

/**
 * Bug (reported live on ACSTI, 2026-11-29): an automation made with the
 * drag-and-drop builder could not be edited — only its name.
 */

describe('builderInitialFromApi', () => {
  it('seeds the builder with the trigger, the active switch and every step, branches included', () => {
    const init = builderInitialFromApi({
      automation: { id: 'a1', name: 'Comment DM', description: '', trigger_type: 'comment_keyword_match', trigger_config: { keywords: ['ok'], match_type: 'exact' }, is_active: true },
      steps: [
        { id: 's1', step_type: 'send_message', step_config: { text: 'Comment success' }, branches: { yes: [], no: [] } },
        { id: 's2', step_type: 'condition', step_config: { field: 'tag' }, branches: { yes: [{ id: 's3', step_type: 'add_tag', step_config: { tag: 'x' } }], no: [] } },
      ],
    })
    expect(init?.id).toBe('a1')
    expect(init?.trigger_type).toBe('comment_keyword_match')
    expect(init?.trigger_config).toEqual({ keywords: ['ok'], match_type: 'exact' })
    expect(init?.is_active).toBe(true)
    expect(init?.steps.map((s) => s.step_type)).toEqual(['send_message', 'condition'])
    expect(init?.steps[0].step_config).toEqual({ text: 'Comment success' })
    expect(init?.steps[1].branches?.yes.map((s) => s.cid)).toEqual(['s3'])
  })
  it('nothing usable (not found, empty, broken rows) never crashes', () => {
    expect(builderInitialFromApi(null)).toBeNull()
    expect(builderInitialFromApi({ error: 'Not found' })).toBeNull()
    const init = builderInitialFromApi({ automation: { id: 'a1' }, steps: [null, { step_config: {} }, 'x'] })
    expect(init?.steps).toEqual([])
    expect(init?.trigger_config).toEqual({})
  })
})

describe('the edit page opens the builder', () => {
  it('/automations/[id]/edit renders AutomationBuilder', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src/app/(dashboard)/automations/[id]/edit/page.tsx'), 'utf8')
    expect(src).toContain('<AutomationBuilder')
    expect(src).toContain('builderInitialFromApi')
  })
})
