import type { BuilderInitial, BuilderStep } from '@/components/automations/automation-builder'
import type { AutomationStepType, AutomationTriggerType } from '@/types'

/**
 * GET /api/automations/[id] → what the drag-and-drop builder edits.
 *
 * Bug (reported live on ACSTI, 2026-11-29): an automation made in the
 * builder could not be edited afterwards — /automations/[id]/edit was a
 * name-and-description form, so the trigger and steps were out of reach.
 * The edit page now opens the same builder, seeded from this.
 */

type ApiStep = { id?: unknown; step_type?: unknown; step_config?: unknown; branches?: Record<string, unknown> | null }

function toSteps(raw: unknown, depth = 0): BuilderStep[] {
  if (!Array.isArray(raw) || depth > 20) return []
  return raw
    .filter((s): s is ApiStep => !!s && typeof s === 'object' && typeof (s as ApiStep).step_type === 'string')
    .map((s, i) => {
      const step: BuilderStep = {
        cid: typeof s.id === 'string' && s.id ? s.id : `c_${depth}_${i}`,
        step_type: s.step_type as AutomationStepType,
        step_config: s.step_config && typeof s.step_config === 'object' ? (s.step_config as Record<string, unknown>) : {},
      }
      if (s.step_type === 'ab_split') {
        const n = Array.isArray((s.step_config as { variants?: unknown } | undefined)?.variants)
          ? ((s.step_config as { variants: unknown[] }).variants.length)
          : 0
        const branches: Record<string, BuilderStep[]> = {}
        for (let k = 0; k < Math.min(Math.max(n, 2), 4); k++) branches[`v${k}`] = toSteps(s.branches?.[`v${k}`], depth + 1)
        step.branches = branches
      } else if (s.step_type === 'condition' || s.step_type === 'wait_outcome' || s.branches) {
        step.branches = { yes: toSteps(s.branches?.yes, depth + 1), no: toSteps(s.branches?.no, depth + 1) }
      }
      return step
    })
}

export function builderInitialFromApi(body: unknown): BuilderInitial | null {
  const b = (body ?? {}) as { automation?: Record<string, unknown>; steps?: unknown }
  const a = b.automation
  if (!a || typeof a.id !== 'string') return null
  return {
    id: a.id,
    name: typeof a.name === 'string' ? a.name : '',
    description: typeof a.description === 'string' ? a.description : '',
    trigger_type: (typeof a.trigger_type === 'string' ? a.trigger_type : 'new_message_received') as AutomationTriggerType,
    trigger_config: a.trigger_config && typeof a.trigger_config === 'object' ? (a.trigger_config as Record<string, unknown>) : {},
    is_active: a.is_active === true,
    steps: toSteps(b.steps),
  }
}
