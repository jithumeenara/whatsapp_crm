/** Whether the Lead AI agent's alerts are switched on (Settings → AI Agents → Alerts). No next/server imports. */
import { loadProfile } from '@/lib/ai-agents/profile-store'

export async function alertsEnabledFor(accountId: string): Promise<boolean> {
  try {
    const profile = await loadProfile(accountId, 'lead')
    return profile?.alerts_enabled === true
  } catch (err) {
    console.error('[lead-decisions] could not read the alert setting:', err instanceof Error ? err.message : err)
    return false
  }
}
