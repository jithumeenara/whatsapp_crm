import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import type { AutomationBranchKey } from '@/types'
import { AB_BRANCH_KEYS, abSeed, readVariantsLenient } from './ab-split'

// ------------------------------------------------------------
// Builder payload → flat rows for automation_steps.
// Root steps arrive in order. A Condition step carries its children
// under `branches: { yes: [...], no: [...] }`. We walk the tree and
// assign stable UUIDs so parent_step_id references resolve in a
// single INSERT.
// ------------------------------------------------------------

export interface BuilderStepInput {
  id?: string
  step_type: string
  step_config: Record<string, unknown>
  branches?: Partial<Record<AutomationBranchKey, BuilderStepInput[]>>
  // Legacy flat form (from template seeds):
  branch?: AutomationBranchKey | null
  parent_index?: number | null
}

interface InsertRow {
  id: string
  automation_id: string
  parent_step_id: string | null
  branch: string | null
  step_type: string
  step_config: Prisma.InputJsonValue
  position: number
}

const uid = () =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2) + Date.now().toString(36)

/**
 * Runs of this automation waiting on a "wait" step point at steps that a
 * replace is about to delete; resumed afterwards they would continue at
 * the top level and run steps they were never meant to. Cancelled instead.
 * Returns how many were cancelled.
 */
export async function cancelWaitingRuns(automationId: string): Promise<number> {
  const res = await prisma.automationPendingExecution.updateMany({
    where: { automation_id: automationId, status: 'pending' },
    data: { status: 'cancelled' },
  })
  return res.count
}

export async function replaceSteps(
  automationId: string,
  input: BuilderStepInput[],
): Promise<string | null> {
  try {
    // Delete and insert together: a failed insert (say, a database not yet
    // updated) must not leave the automation with no steps at all.
    await prisma.$transaction(async (tx) => {
      await tx.automationStep.deleteMany({ where: { automation_id: automationId } })
      const err = await insertSteps(automationId, input, tx)
      if (err) throw new Error(err)
    })
    return null
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}

export async function insertSteps(
  automationId: string,
  input: BuilderStepInput[],
  db: Pick<typeof prisma, 'automationStep'> = prisma,
): Promise<string | null> {
  if (!input || input.length === 0) return null

  const looksFlat = input.some(
    (s) => s.branch !== undefined || s.parent_index !== undefined,
  )
  const tree = looksFlat ? seedsToTree(input) : input

  const rows: InsertRow[] = []
  function walk(
    steps: BuilderStepInput[],
    parentId: string | null,
    branch: AutomationBranchKey | null,
  ) {
    steps.forEach((s, idx) => {
      const id = s.id ?? uid()
      rows.push({
        id,
        automation_id: automationId,
        parent_step_id: parentId,
        branch,
        step_type: s.step_type,
        // An A/B split keeps one random seed for life (set on first save), so
        // a person keeps their variant across edits.
        step_config: (s.step_type === 'ab_split' && !abSeed(s.step_config)
          ? { ...((s.step_config ?? {}) as Record<string, unknown>), seed: uid() }
          : (s.step_config ?? {})) as unknown as Prisma.InputJsonValue,
        position: idx,
      })
      if ((s.step_type === 'condition' || s.step_type === 'wait_outcome') && s.branches) {
        if (s.branches.yes) walk(s.branches.yes, id, 'yes')
        if (s.branches.no) walk(s.branches.no, id, 'no')
      }
      if (s.step_type === 'ab_split' && s.branches) {
        // Only the branches the split has: steps under a missing variant would never run.
        for (const key of AB_BRANCH_KEYS.slice(0, readVariantsLenient(s.step_config).length)) {
          const kids = s.branches[key]
          if (kids) walk(kids, id, key)
        }
      }
    })
  }
  walk(tree, null, null)

  if (rows.length === 0) return null

  try {
    await db.automationStep.createMany({ data: rows })
    return null
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}

function seedsToTree(seeds: BuilderStepInput[]): BuilderStepInput[] {
  const nodes: BuilderStepInput[] = seeds.map((s) => ({
    ...s,
    branches: { yes: [], no: [] },
  }))
  const roots: BuilderStepInput[] = []
  nodes.forEach((n, i) => {
    const seed = seeds[i]
    if (seed.parent_index == null) {
      roots.push(n)
    } else {
      const parent = nodes[seed.parent_index]
      parent.branches = parent.branches ?? { yes: [], no: [] }
      const bucket = (seed.branch ?? 'yes') as AutomationBranchKey
      ;(parent.branches[bucket] ??= []).push(n)
    }
  })
  return roots
}

/**
 * Load the steps for an automation and rebuild the nested tree shape
 * the builder UI expects. One query, O(n) assembly.
 */
export interface BuilderStepNode extends BuilderStepInput {
  id: string
  branches: Partial<Record<AutomationBranchKey, BuilderStepNode[]>> & { yes: BuilderStepNode[]; no: BuilderStepNode[] }
}

export async function loadStepsTree(automationId: string): Promise<BuilderStepNode[]> {
  const rows = await prisma.automationStep.findMany({
    where: { automation_id: automationId },
    orderBy: { position: 'asc' },
  })

  const byId = new Map<string, BuilderStepNode>()
  for (const row of rows) {
    byId.set(row.id, {
      id: row.id,
      step_type: row.step_type,
      step_config: (row.step_config as Record<string, unknown>) ?? {},
      branches: { yes: [], no: [] },
    })
  }

  const roots: BuilderStepNode[] = []
  for (const row of rows) {
    const node = byId.get(row.id)!
    if (row.parent_step_id) {
      const parent = byId.get(row.parent_step_id)
      if (parent) {
        const bucket = (row.branch ?? 'yes') as AutomationBranchKey
        ;(parent.branches[bucket] ??= []).push(node)
      }
    } else {
      roots.push(node)
    }
  }
  return roots
}
