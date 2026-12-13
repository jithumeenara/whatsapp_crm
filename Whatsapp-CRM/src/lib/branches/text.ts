/** The line shown before a number gets its first branch: how many earlier leads it places there. */
export function earlierLeadsMessage(count: number, branchName: string): string | null {
  if (!Number.isFinite(count) || count <= 0) return null
  return `This places ${count} earlier ${count === 1 ? 'lead' : 'leads'} in ${branchName}.`
}
