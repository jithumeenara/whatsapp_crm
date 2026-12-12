'use client';

// ============================================================
// MembersTab — Settings → Members
//
// Two stacked sections:
//   1. Roster   — every member of the account. Admin+ can change a
//                 teammate's role inline and remove them. Owner row
//                 is non-editable everywhere (transfer is its own
//                 separate flow, deferred to a later PR).
//   2. Pending  — outstanding invite links. Admin+ can revoke. The
//                 plaintext URL is gone after the create dialog
//                 closes, so we surface a "revoke + new link" hint
//                 rather than pretending we can resurface it.
//
// Role-gating
//   The tab itself is reachable by any member, but mutation buttons
//   are wrapped in `<RequireRole min="admin">` / `useCan` so an
//   agent or viewer sees the roster read-only. The server-side
//   RPCs (set_member_role, remove_account_member) double-check
//   the role anyway.
// ============================================================

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import {
  AlertTriangle,
  Crown,
  Loader2,
  Mail,
  MailX,
  Plus,
  Shield,
  Trash2,
  UserCheck,
  UserCog,
  UserIcon,
  UsersRound,
  Clock,
  Tags,
  LayoutGrid,
  KeyRound,
  MoreHorizontal,
  Send,
  Unplug,
} from 'lucide-react';

import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { ConfirmIconDialog } from '@/components/ui/confirm-icon-dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { RequireRole } from '@/components/auth/require-role';
import { MyAlertsCard } from './my-alerts-card';
import { useAuth } from '@/hooks/use-auth';
import { useConfirm } from '@/hooks/use-confirm';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import { InviteMemberDialog } from './invite-member-dialog';
import { AddAgentDialog } from './add-agent-dialog';
import { AgentCredentialsDialog } from './agent-credentials-dialog';
import { apiFetch, errorText } from '@/lib/api-fetch';
import type { CreatedAgent } from '@/lib/auth/agent-credentials';
import { WorkingHoursDialog } from './working-hours-dialog';
import { AgentSubjectsDialog } from './agent-subjects-dialog';
import { MemberTeamDialog } from './member-team-dialog';
import { MemberPagesDialog } from './member-pages-dialog';
import { describeShift, type WorkingHours } from '@/lib/agents/working-hours';
import {
  presenceOf,
  describeLastSeen,
  PRESENCE_DOT,
  PRESENCE_LABELS,
} from '@/lib/agents/presence';
import { useNow } from '@/hooks/use-now';
import { useRealtime, type PresenceEvent } from '@/hooks/use-realtime';

interface Member {
  user_id: string;
  full_name: string;
  email: string | null;
  avatar_url: string | null;
  role: AccountRole;
  restrict_to_assigned: boolean;
  joined_at: string;
  last_seen_at?: string | null;
  went_offline_at?: string | null;
  working_hours?: WorkingHours | null;
  handles_categories?: string[];
  /** Raw: null means this member follows their role's default. */
  page_access?: string[] | null;
  /** The team this member is in (Spending report), or none. */
  team?: string | null;
  /** Gets lead alerts on their own Telegram. A status word only. */
  telegram?: 'linked' | 'waiting' | 'not_linked' | 'broken';
}

interface Invitation {
  id: string;
  role: 'admin' | 'agent' | 'viewer';
  label: string | null;
  /** Bound address (only it can use the link), or null for an open link. */
  email?: string | null;
  created_at: string;
  expires_at: string;
}

// Editable roles in the inline dropdown. Owner is never an option —
// promotions go through the (deferred) Transfer Ownership flow.
const EDITABLE_ROLES: { value: AccountRole; label: string; hint: string }[] = [
  { value: 'admin', label: 'Admin', hint: 'Manage members + all settings' },
  { value: 'supervisor', label: 'Supervisor', hint: 'Manage agents + view all leads' },
  { value: 'agent', label: 'Agent', hint: 'Use features; limited settings' },
  { value: 'viewer', label: 'Viewer', hint: 'Read-only across the app' },
];

// Per-role chip metadata. The colour scale runs amber (owner —
// scarce, immutable) → primary (admin — significant) → slate
// (agent — operational default) → muted slate (viewer — read-
// only). Mirrors the sidebar's ROLE_CHIP so the two surfaces
// don't drift; once the surface stabilises this should hoist
// into a shared module.
const ROLE_CHIP: Record<
  AccountRole,
  { icon: typeof Crown; label: string; className: string }
> = {
  owner: {
    icon: Crown,
    label: 'Admin',
    className: 'border-amber-200 bg-amber-50 text-amber-700',
  },
  admin: {
    icon: Shield,
    label: 'Manager',
    className: 'border-[#5B6CF9]/25 bg-[#EEF0FF] text-[#4A5CE8]',
  },
  supervisor: {
    icon: UserCheck,
    label: 'Supervisor',
    className: 'border-violet-200 bg-violet-50 text-violet-700',
  },
  agent: {
    icon: UserCog,
    label: 'Agent',
    className: 'border-slate-200 bg-slate-100 text-slate-800/80',
  },
  viewer: {
    icon: UserIcon,
    label: 'Viewer',
    className: 'border-slate-200 bg-white text-slate-500',
  },
};

function fmtDate(iso: string): string {
  // Match the rest of the dashboard's locale-light formatting.
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

function fmtExpiresIn(iso: string): string {
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 0) return 'expired';
  const days = Math.floor(ms / (24 * 60 * 60 * 1000));
  if (days >= 1) return `expires in ${days} day${days === 1 ? '' : 's'}`;
  const hours = Math.max(1, Math.floor(ms / (60 * 60 * 1000)));
  return `expires in ${hours} hour${hours === 1 ? '' : 's'}`;
}

/**
 * Everyone sees their own alerts card; admins and the owner see the team below
 * it. Not "can manage members": that includes supervisors, and the team
 * endpoints answer 403 for them (the tab used to be admin-only).
 */
export function MembersTab() {
  const { accountRole } = useAuth();
  const isAdminOrOwner = accountRole ? hasMinRole(accountRole, 'admin') : false;
  return (
    <div className="space-y-5">
      <MyAlertsCard />
      {isAdminOrOwner ? <TeamMembers /> : null}
    </div>
  );
}

const TELEGRAM_BADGE = {
  linked: { label: 'Telegram connected', cls: 'bg-emerald-50 text-emerald-700', dot: 'bg-emerald-500' },
  waiting: { label: 'Telegram waiting', cls: 'bg-indigo-50 text-indigo-700', dot: 'bg-indigo-500' },
  broken: { label: 'Telegram needs attention', cls: 'bg-amber-50 text-amber-800', dot: 'bg-amber-500' },
  not_linked: { label: 'Telegram not connected', cls: 'bg-slate-100 text-slate-600', dot: 'bg-slate-400' },
} as const;

function TeamMembers() {
  const { userId, canManageMembers, accountRole } = useAuth();
  const isAdminOrOwner = accountRole ? hasMinRole(accountRole, 'admin') : false;
  const confirm = useConfirm();

  // Presence is only worth showing if it stays true. Without a ticking
  // clock an agent who left ten minutes ago stays green until somebody
  // reloads the page — exactly the failure the dot exists to prevent.
  // See src/hooks/use-now.ts for why it starts undefined.
  const now = useNow(30_000);

  const [members, setMembers] = useState<Member[]>([]);
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [loading, setLoading] = useState(true);

  const [inviteOpen, setInviteOpen] = useState(false);
  const [addAgentOpen, setAddAgentOpen] = useState(false);
  const [removingMember, setRemovingMember] = useState<Member | null>(null);
  const [passwordMember, setPasswordMember] = useState<Member | null>(null);
  const [issuedCredentials, setIssuedCredentials] = useState<CreatedAgent | null>(null);
  const [hoursMember, setHoursMember] = useState<Member | null>(null);
  const [subjectsMember, setSubjectsMember] = useState<Member | null>(null);
  const [teamMember, setTeamMember] = useState<Member | null>(null);
  const [pagesMember, setPagesMember] = useState<Member | null>(null);
  const [accountTimezone, setAccountTimezone] = useState<string | null>(null);
  const [botConnected, setBotConnected] = useState(false);
  const [pendingMemberAction, setPendingMemberAction] = useState<string | null>(
    null,
  );

  const loadEverything = useCallback(async () => {
    try {
      const [mres, ires] = await Promise.all([
        fetch('/api/account/members', { cache: 'no-store' }),
        canManageMembers
          ? fetch('/api/account/invitations', { cache: 'no-store' })
          : Promise.resolve(null),
      ]);

      if (!mres.ok) {
        const payload = await mres.json().catch(() => ({}));
        toast.error(payload.error || 'Failed to load members');
        return;
      }
      const mdata = (await mres.json()) as {
        members: Member[];
        account_timezone?: string | null;
        telegram_bot_connected?: boolean;
      };
      setMembers(mdata.members);
      setBotConnected(Boolean(mdata.telegram_bot_connected));
      setAccountTimezone(mdata.account_timezone ?? null);

      if (ires) {
        if (!ires.ok) {
          const payload = await ires.json().catch(() => ({}));
          toast.error(payload.error || 'Failed to load invitations');
          return;
        }
        const idata = (await ires.json()) as { invitations: Invitation[] };
        setInvitations(idata.invitations);
      } else {
        setInvitations([]);
      }
    } catch (err) {
      console.error('[MembersTab] load error:', err);
      toast.error('Could not reach the server');
    } finally {
      setLoading(false);
    }
  }, [canManageMembers]);

  useEffect(() => {
    void loadEverything();
  }, [loadEverything]);

  // ── Somebody arrived or left, just now ──────────────────────────────
  //
  // The polling below keeps this honest, but it is up to half a minute
  // behind — and half a minute is a long time on the one screen whose
  // entire job is saying who is here. Somebody signing in should turn
  // green while their supervisor is still looking at the row.
  //
  // The row is patched from the event rather than refetched: a refetch
  // for one changed timestamp would redraw the whole list, and the
  // event already carries exactly what changed.
  const onPresence = useCallback((event: PresenceEvent) => {
    setMembers((prev) =>
      prev.map((m) =>
        m.user_id === event.userId
          ? { ...m, last_seen_at: event.lastSeenAt, went_offline_at: event.wentOfflineAt }
          : m,
      ),
    );
  }, []);

  useRealtime({ channelName: 'members-presence', onPresenceEvent: onPresence });

  // ── Presence has to arrive, not just age ────────────────────────────
  //
  // The ticking clock above can only ever make people fade: last_seen_at
  // fetched once gets older, so green becomes amber becomes grey on its
  // own. What it cannot do is show somebody arriving. An agent who
  // signed in five minutes after this page loaded stayed grey until
  // somebody reloaded, which is exactly the question a supervisor opens
  // this tab to answer.
  //
  // So the rows are refetched on the same half-minute as the clock. It
  // is a small query over the handful of people on one account, and only
  // while this tab is on screen.
  useEffect(() => {
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') void loadEverything();
    }, 30_000);
    return () => clearInterval(t);
  }, [loadEverything]);

  async function handleRoleChange(member: Member, nextRole: AccountRole) {
    if (member.role === nextRole) return;
    // Optimistic update — flip the dropdown immediately so the UI
    // feels snappy. If the server PATCH fails we revert below so
    // the dropdown doesn't lie about the persisted state.
    const previousRole = member.role;
    setPendingMemberAction(member.user_id);
    setMembers((prev) =>
      prev.map((m) =>
        m.user_id === member.user_id ? { ...m, role: nextRole } : m,
      ),
    );
    try {
      const res = await fetch(`/api/account/members/${member.user_id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: nextRole }),
      });
      if (!res.ok) {
        // Revert the optimistic flip. The toast on its own wasn't
        // enough — the dropdown was left showing the new role
        // forever, so the next interaction operated on a wrong
        // baseline (re-trying the same change would no-op via the
        // `member.role === nextRole` guard at the top).
        setMembers((prev) =>
          prev.map((m) =>
            m.user_id === member.user_id ? { ...m, role: previousRole } : m,
          ),
        );
        const payload = await res.json().catch(() => ({}));
        toast.error(payload.error || 'Failed to update role');
        return;
      }
      toast.success(`Updated ${member.full_name || 'member'} to ${nextRole}`);
    } catch (err) {
      // Same revert on network failure.
      setMembers((prev) =>
        prev.map((m) =>
          m.user_id === member.user_id ? { ...m, role: previousRole } : m,
        ),
      );
      console.error('[MembersTab] role change error:', err);
      toast.error('Could not reach the server');
    } finally {
      setPendingMemberAction(null);
    }
  }

  // A new password for an agent who signs in with their WhatsApp number —
  // shown once, to send to them; their old sessions end.
  async function handleNewPassword() {
    const member = passwordMember;
    if (!member || pendingMemberAction) return;
    setPendingMemberAction(member.user_id);
    try {
      const res = await apiFetch(`/api/account/members/${member.user_id}/password`, { method: 'POST' });
      const data = (await res.json()) as { member: CreatedAgent };
      setPasswordMember(null);
      setIssuedCredentials(data.member);
    } catch (err) {
      console.error('[MembersTab] new password error:', err);
      toast.error(errorText(err, 'Could not make a new password'));
    } finally {
      setPendingMemberAction(null);
    }
  }

  async function handleRemove() {
    if (!removingMember) return;
    setPendingMemberAction(removingMember.user_id);
    try {
      const res = await fetch(
        `/api/account/members/${removingMember.user_id}`,
        { method: 'DELETE' },
      );
      if (!res.ok) {
        const payload = await res.json().catch(() => ({}));
        toast.error(payload.error || 'Failed to remove member');
        return;
      }
      toast.success(`Removed ${removingMember.full_name || 'member'}`);
      setMembers((prev) =>
        prev.filter((m) => m.user_id !== removingMember.user_id),
      );
      setRemovingMember(null);
    } catch (err) {
      console.error('[MembersTab] remove error:', err);
      toast.error('Could not reach the server');
    } finally {
      setPendingMemberAction(null);
    }
  }

  // An admin nudges a member to connect Telegram: it lands in that member's bell.
  async function handleRemind(member: Member) {
    if (pendingMemberAction) return;
    setPendingMemberAction(member.user_id);
    try {
      const res = await apiFetch(`/api/account/members/${member.user_id}/telegram-link/remind`, { method: 'POST' });
      const data = (await res.json()) as { reminded?: boolean; reason?: 'duplicate' | 'failed' };
      if (data.reminded) toast.success(`Reminder sent to ${member.full_name || 'this member'}.`);
      else if (data.reason === 'failed') toast.error(`The reminder to ${member.full_name || 'this member'} could not be sent. Try again in a moment.`);
      else toast.info(`${member.full_name || 'This member'} was already reminded today.`);
    } catch (err) {
      console.error('[MembersTab] remind error:', err);
      toast.error(errorText(err, 'Could not send the reminder'));
    } finally {
      setPendingMemberAction(null);
    }
  }

  async function handleDisconnectTelegram(member: Member) {
    if (pendingMemberAction) return;
    const ok = await confirm({
      title: 'Disconnect Telegram?',
      description: `${member.full_name || 'This member'} stops getting lead alerts on Telegram. They still see them in the bell, and can connect again themselves.`,
      confirmLabel: 'Disconnect',
      variant: 'destructive',
    });
    if (!ok) return;
    setPendingMemberAction(member.user_id);
    try {
      await apiFetch(`/api/account/members/${member.user_id}/telegram-link`, { method: 'DELETE' });
      setMembers((prev) => prev.map((m) => (m.user_id === member.user_id ? { ...m, telegram: 'not_linked' } : m)));
      toast.success(`Telegram disconnected for ${member.full_name || 'this member'}.`);
    } catch (err) {
      console.error('[MembersTab] disconnect telegram error:', err);
      toast.error(errorText(err, 'Could not disconnect Telegram'));
    } finally {
      setPendingMemberAction(null);
    }
  }

  async function handleRevoke(invite: Invitation) {
    try {
      const res = await fetch(`/api/account/invitations/${invite.id}`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        const payload = await res.json().catch(() => ({}));
        toast.error(payload.error || 'Failed to revoke invitation');
        return;
      }
      toast.success('Invitation revoked');
      setInvitations((prev) => prev.filter((i) => i.id !== invite.id));
    } catch (err) {
      console.error('[MembersTab] revoke error:', err);
      toast.error('Could not reach the server');
    }
  }

  if (loading) {
    return (
      <div className="rounded-2xl border border-slate-200 bg-white shadow-sm px-6 py-8 flex items-center justify-center">
        <Loader2 className="h-5 w-5 animate-spin text-slate-400" />
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Invite actions */}
      <RequireRole min="admin">
        <div className="flex justify-end gap-2">
          <Button
            onClick={() => setAddAgentOpen(true)}
            className="h-9 px-4 text-[13px] bg-[#4A5CE8] hover:bg-[#3D4FD6] text-white"
          >
            <Plus className="h-3.5 w-3.5" />
            Add Agent
          </Button>
          <Button
            variant="outline"
            onClick={() => setInviteOpen(true)}
            className="h-9 px-4 text-[13px] border-slate-200"
          >
            <Mail className="h-3.5 w-3.5" />
            Invite link
          </Button>
        </div>
      </RequireRole>

      {/* How many members get their lead alerts on Telegram. */}
      {members.length > 0 && (
        <p className="text-[12.5px] text-slate-600" role="status">
          <span className="font-semibold tabular-nums text-slate-800">
            {members.filter((m) => m.telegram === 'linked').length} of {members.length}
          </span>{' '}
          {members.length === 1 ? 'member gets' : 'members get'} alerts on Telegram
          {!botConnected ? ' — no Telegram bot is connected yet (Settings → Channels)' : ''}
        </p>
      )}

      {/* Roster */}
      <Card className="rounded-2xl bg-white border-slate-200 shadow-sm">
        <CardContent className="p-0">
          <ul className="divide-y divide-slate-100">
            {members.map((member) => {
              const roleMeta = ROLE_CHIP[member.role];
              const RoleIcon = roleMeta.icon;
              const isSelf = member.user_id === userId;
              const isOwnerRow = member.role === 'owner';
              const isBusy = pendingMemberAction === member.user_id;
              const tgLinked = member.telegram === 'linked';
              const tgBroken = member.telegram === 'broken';
              const tgState = TELEGRAM_BADGE[member.telegram ?? 'not_linked'] ?? TELEGRAM_BADGE.not_linked;

              return (
                <li
                  key={member.user_id}
                  // Mobile: stack identity (avatar+name+email) above the
                  // role/remove actions so the role dropdown's fixed
                  // 128px width doesn't force the name into a 50-pixel
                  // truncation. Desktop (sm+): everything inline as
                  // before.
                  className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:gap-4"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-4">
                    <Avatar className="size-9 shrink-0">
                      {member.avatar_url ? (
                        <AvatarImage
                          src={member.avatar_url}
                          alt={member.full_name || 'Member'}
                        />
                      ) : null}
                      <AvatarFallback className="bg-[#EEF0FF] text-sm font-medium text-[#4A5CE8]">
                        {(member.full_name || member.email || 'U')
                          .charAt(0)
                          .toUpperCase()}
                      </AvatarFallback>
                    </Avatar>
                    {/* On the avatar, where a status dot is read without
                        being looked for. `now` comes from a ticking
                        clock, so somebody leaving their desk fades from
                        green to grey on an open page — the point of
                        presence is that it is current, and a status
                        that needed a refresh would be a status that is
                        wrong whenever it matters. */}
                    {/* The dot, and a ring that breathes while somebody
                        is actually here.

                        Only on 'online', and only there: a pulse is a
                        claim that something is live, and putting one on
                        an away or offline dot would spend the one piece
                        of motion on this screen saying nothing. The
                        colour alone already had to be watched for; the
                        movement is what catches an eye that was reading
                        a different row.

                        Held still for anybody who has asked their
                        system for less motion. */}
                    <span
                      className="relative -ml-4 mt-5 grid size-2.5 shrink-0 place-items-center"
                      title={`${PRESENCE_LABELS[presenceOf(member, now)].label} — ${describeLastSeen(
                        member,
                        now,
                      )}`}
                      aria-label={PRESENCE_LABELS[presenceOf(member, now)].label}
                    >
                      {presenceOf(member, now) === 'online' && (
                        <span
                          className="absolute inset-0 rounded-full bg-emerald-400/70 motion-safe:animate-ping"
                          aria-hidden
                        />
                      )}
                      <span
                        className={`relative size-2.5 rounded-full ring-2 ring-white transition-colors duration-500 ${
                          PRESENCE_DOT[presenceOf(member, now)]
                        }`}
                      />
                    </span>

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium text-slate-800">
                          {member.full_name || 'Unnamed'}
                        </span>
                        {isSelf && (
                          <Badge className="bg-slate-100 text-slate-800/80 border-slate-200 text-[10px] uppercase tracking-wide">
                            You
                          </Badge>
                        )}
                      </div>
                      {member.email && (
                        <p className="truncate text-xs text-slate-500">
                          {member.email}
                        </p>
                      )}
                      {/* Being signed in and being on duty are two
                          different facts, so they get two different
                          lines. The dot says whether this person is
                          reachable; this says whether they are meant to
                          be working, and when they are next due. Shown
                          only once somebody has set hours — a line
                          reading "no working hours set" on every row of
                          an account that does not use them is noise. */}
                      {/* No bot connected: the summary line above says so once, instead of "not connected" on every row. */}
                      {botConnected && (
                      <span
                        className={`mt-1 inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-semibold ${tgState.cls}`}
                      >
                        <span className={`size-1.5 rounded-full ${tgState.dot}`} aria-hidden="true" />
                        {tgState.label}
                      </span>
                      )}
                      {member.working_hours && (
                        <p
                          className={`truncate text-[11px] ${
                            describeShift(member.working_hours, now).onShift
                              ? 'text-emerald-700'
                              : 'text-slate-400'
                          }`}
                        >
                          {describeShift(member.working_hours, now).label}
                        </p>
                      )}
                    </div>
                  </div>

                  {/* Joined date stays desktop-only. The mobile row's
                      vertical density makes the joined date noise. */}
                  <div className="hidden sm:block text-right text-xs text-slate-500">
                    Joined {fmtDate(member.joined_at)}
                  </div>

                  {/* The "Assigned only / All chats" switch was removed: agents
                      always see only the chats assigned to them (Inbox routes
                      enforce it by role), so the switch changed nothing and
                      "All chats" promised access it never gave. */}

                  {/* Actions cluster. On mobile this is its own row
                      below the identity block; on desktop it sits
                      inline. Items align to the start on mobile so the
                      role dropdown lines up under the avatar. */}
                  <div className="flex items-center gap-2 sm:gap-3">
                    {/* Role display / editor. Inline Select is admin+
                        only AND not allowed on the owner row (owner
                        changes go through transfer, which lands later). */}
                    {canManageMembers && !isOwnerRow && !isSelf ? (
                      <Select
                        value={member.role}
                        onValueChange={(v) =>
                          // Base UI Select can emit null on clear. We
                          // don't expose a clear affordance, so the
                          // guard is defensive — but the typed
                          // signature requires it.
                          v && handleRoleChange(member, v as AccountRole)
                        }
                      >
                        <SelectTrigger
                          className="w-32 bg-slate-50 border-slate-200 text-slate-700"
                          disabled={isBusy}
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {EDITABLE_ROLES.map((r) => (
                            <SelectItem key={r.value} value={r.value}>
                              {r.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    ) : (
                      <span
                        className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium ${roleMeta.className}`}
                      >
                        <RoleIcon className="size-3.5" />
                        {roleMeta.label}
                      </span>
                    )}

                    {/* Working hours. Admin+, and allowed on every row
                        including the owner's and your own — a rota is
                        not a permission, and the person most likely to
                        be setting their own hours is whoever is doing
                        the setting up. */}
                    {canManageMembers && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setHoursMember(member)}
                        disabled={isBusy}
                        title={
                          member.working_hours
                            ? describeShift(member.working_hours, now).label
                            : 'Set working hours'
                        }
                        aria-label={`Working hours for ${member.full_name || 'this member'}`}
                        className={
                          member.working_hours
                            ? 'border-indigo-200 bg-indigo-50 text-indigo-600 hover:bg-indigo-100'
                            : 'text-slate-500'
                        }
                      >
                        <Clock className="size-4" />
                      </Button>
                    )}

                    {/* What they handle. Beside working hours because
                        the two answer the same question from different
                        angles — when this person is available, and for
                        what. */}
                    {/* Which screens this person is given. Distinct from
                        their role, which decides what they may do once
                        they are on one. */}
                    {canManageMembers && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setPagesMember(member)}
                        disabled={isBusy}
                        title={
                          Array.isArray(member.page_access)
                            ? `${member.page_access.length} page${member.page_access.length === 1 ? '' : 's'} chosen`
                            : `Following the ${member.role} default`
                        }
                        aria-label={`Pages for ${member.full_name || 'this member'}`}
                        className={
                          Array.isArray(member.page_access)
                            ? 'border-violet-200 bg-violet-50 text-violet-600 hover:bg-violet-100'
                            : 'text-slate-500'
                        }
                      >
                        <LayoutGrid className="size-4" />
                      </Button>
                    )}

                    {/* The team, for the Spending report's "by team". */}
                    {canManageMembers && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setTeamMember(member)}
                        disabled={isBusy}
                        title={member.team ? `Team: ${member.team}` : 'Set a team'}
                        aria-label={`Team for ${member.full_name || 'this member'}`}
                        className={member.team ? 'border-indigo-200 bg-indigo-50 text-indigo-600 hover:bg-indigo-100' : 'text-slate-500'}
                      >
                        <UsersRound className="size-4" />
                      </Button>
                    )}

                    {canManageMembers && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setSubjectsMember(member)}
                        disabled={isBusy}
                        title={
                          member.handles_categories?.length
                            ? `Handles ${member.handles_categories.length} subject${
                                member.handles_categories.length === 1 ? '' : 's'
                              }`
                            : 'Handles anything'
                        }
                        aria-label={`Subjects for ${member.full_name || 'this member'}`}
                        className={
                          member.handles_categories?.length
                            ? 'border-indigo-200 bg-indigo-50 text-indigo-600 hover:bg-indigo-100'
                            : 'text-slate-500'
                        }
                      >
                        <Tags className="size-4" />
                      </Button>
                    )}

                    {/* Telegram alerts: remind a member to connect, or disconnect theirs. */}
                    {isAdminOrOwner && (tgLinked || tgBroken || botConnected) && (
                      <DropdownMenu>
                        <DropdownMenuTrigger
                          disabled={isBusy}
                          aria-label={`Telegram alerts for ${member.full_name || 'this member'}`}
                          title="Telegram alerts"
                          className="inline-flex size-8 items-center justify-center rounded-lg border border-slate-200 text-slate-500 hover:bg-slate-50 disabled:opacity-50"
                        >
                          <MoreHorizontal className="size-4" aria-hidden="true" />
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="border-slate-200 bg-white">
                          {tgLinked || tgBroken ? (
                            <DropdownMenuItem onClick={() => void handleDisconnectTelegram(member)} variant="destructive">
                              <Unplug aria-hidden="true" />
                              Disconnect Telegram
                            </DropdownMenuItem>
                          ) : null}
                          {!tgLinked ? (
                            <DropdownMenuItem onClick={() => void handleRemind(member)}>
                              <Send aria-hidden="true" />
                              {tgBroken ? 'Remind to reconnect Telegram' : 'Remind to connect Telegram'}
                            </DropdownMenuItem>
                          ) : null}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    )}

                    {/* Remove. Admin+ only; never on the owner row;
                        never on yourself. Pre-polish styling was
                        neutral-default + red-on-hover — the
                        destructive intent was invisible until the
                        user moused over. Now red is the default
                        state with a darker shade on hover so the
                        affordance reads at-a-glance. */}
                    {/* New password — only for a phone-number login below
                        admin (the server checks the same). */}
                    {canManageMembers && !isSelf && member.email?.startsWith('WhatsApp: ') &&
                      (member.role === 'agent' || member.role === 'supervisor' || member.role === 'viewer') && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setPasswordMember(member)}
                        disabled={isBusy}
                        title="New password"
                        aria-label={`New password for ${member.full_name || 'this member'}`}
                        className="text-slate-500"
                      >
                        <KeyRound className="size-4" />
                      </Button>
                    )}

                    {canManageMembers && !isOwnerRow && !isSelf && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setRemovingMember(member)}
                        disabled={isBusy}
                        className="border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100 hover:border-rose-300 hover:text-rose-800"
                      >
                        <Trash2 className="size-4" />
                      </Button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </CardContent>
      </Card>

      {/* Pending invitations — admin+ only */}
      <RequireRole min="admin">
        <div>
          <div className="mb-2 flex items-center gap-2">
            <UsersRound className="size-4 text-slate-500" />
            <h3 className="text-sm font-semibold text-slate-800">
              Pending invitations
            </h3>
            <Badge className="bg-slate-100 text-slate-500 border-slate-200">
              {invitations.length}
            </Badge>
          </div>
          {/* P10 — make the no-resend design explicit. Admins were
              confused why the pending list shows roles + expiry but
              no "copy link again" button. Stating the constraint up
              front (rather than letting the user discover it by
              looking for a button) keeps it from feeling like a bug. */}
          {invitations.length > 0 ? (
            <p className="mb-3 text-xs text-slate-500">
              The plaintext invite URL is only shown once at creation
              for security — to re-share, revoke the invite below and
              create a new one.
            </p>
          ) : null}

          {invitations.length === 0 ? (
            <Card className="rounded-2xl bg-white border-slate-200 shadow-sm">
              <CardContent className="flex flex-col items-center justify-center py-8 text-center">
                <Mail className="size-6 text-slate-600" />
                <p className="mt-2 text-sm text-slate-500">
                  No pending invitations.
                </p>
                <p className="mt-1 text-xs text-slate-500">
                  Click <span className="text-slate-800/80">Invite member</span>{' '}
                  above to generate a shareable link.
                </p>
              </CardContent>
            </Card>
          ) : (
            <Card className="rounded-2xl bg-white border-slate-200 shadow-sm">
              <CardContent className="p-0">
                <ul className="divide-y divide-slate-100">
                  {invitations.map((inv) => {
                    const inviteRoleMeta = ROLE_CHIP[inv.role];
                    const InviteRoleIcon = inviteRoleMeta.icon;
                    return (
                    <li
                      key={inv.id}
                      className="flex items-center gap-4 px-4 py-3"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="min-w-0 truncate text-sm font-medium text-slate-800" title={inv.label || inv.email || undefined}>
                            {inv.label || inv.email || 'Untitled invite'}
                          </span>
                          <span
                            className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium ${inviteRoleMeta.className}`}
                          >
                            <InviteRoleIcon className="size-3" />
                            {inviteRoleMeta.label}
                          </span>
                        </div>
                        <p className="mt-0.5 text-xs text-slate-500">
                          {inv.email && inv.label ? <span className="break-all">{inv.email} · </span> : null}
                          Created {fmtDate(inv.created_at)} · {fmtExpiresIn(inv.expires_at)}
                        </p>
                      </div>

                      {/* Revoke: red default state, mirrors the
                          members-tab Remove button. Pre-polish version
                          read as a neutral secondary button until
                          hover. */}
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => handleRevoke(inv)}
                        className="border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100 hover:border-rose-300 hover:text-rose-800"
                      >
                        <MailX className="size-4" />
                        Revoke
                      </Button>
                    </li>
                    );
                  })}
                </ul>
              </CardContent>
            </Card>
          )}
        </div>
      </RequireRole>

      <AddAgentDialog
        open={addAgentOpen}
        onOpenChange={setAddAgentOpen}
        onCreated={loadEverything}
      />

      <InviteMemberDialog
        open={inviteOpen}
        onOpenChange={setInviteOpen}
        onCreated={loadEverything}
      />

      {/* One dialog for whichever row was clicked, rather than one per
          member: the roster can be long, and seven days of state each
          is a lot of nothing to keep mounted. */}
      {hoursMember && (
        <WorkingHoursDialog
          open={Boolean(hoursMember)}
          onOpenChange={(open) => !open && setHoursMember(null)}
          member={hoursMember}
          accountTimezone={accountTimezone}
          onSaved={() => void loadEverything()}
        />
      )}

      {pagesMember && (
        <MemberPagesDialog
          open={Boolean(pagesMember)}
          onOpenChange={(open) => !open && setPagesMember(null)}
          member={pagesMember}
          onSaved={() => void loadEverything()}
        />
      )}

      {teamMember && (
        <MemberTeamDialog
          open={Boolean(teamMember)}
          onOpenChange={(open) => !open && setTeamMember(null)}
          member={teamMember}
          teams={[...new Set(members.map((m) => m.team).filter((t): t is string => Boolean(t)))].sort()}
          onSaved={() => void loadEverything()}
        />
      )}

      {subjectsMember && (
        <AgentSubjectsDialog
          open={Boolean(subjectsMember)}
          onOpenChange={(open) => !open && setSubjectsMember(null)}
          member={subjectsMember}
          onSaved={() => void loadEverything()}
        />
      )}

      <ConfirmIconDialog
        open={passwordMember !== null}
        onOpenChange={(open) => !open && setPasswordMember(null)}
        icon={KeyRound}
        tone="info"
        title="Make a new password?"
        description={
          <>
            <span className="font-medium text-slate-700">{passwordMember?.full_name || 'This agent'}</span> gets a new
            password and is signed out everywhere. You will see it once, to send to them.
          </>
        }
        actionLabel="Make new password"
        actionPendingLabel="Making…"
        onConfirm={handleNewPassword}
        pending={pendingMemberAction !== null && pendingMemberAction === passwordMember?.user_id}
      />
      <AgentCredentialsDialog agent={issuedCredentials} onClose={() => setIssuedCredentials(null)} />

      <ConfirmIconDialog
        open={removingMember !== null}
        onOpenChange={(open) => !open && setRemovingMember(null)}
        icon={AlertTriangle}
        tone="warning"
        title="Remove this member?"
        description={
          <>
            Remove <span className="font-medium text-slate-700">{removingMember?.full_name || 'this teammate'}</span> from
            the account? They&apos;ll be signed out and given a fresh personal account on their next sign-in — their login isn&apos;t deleted.
          </>
        }
        actionLabel="Remove member"
        actionPendingLabel="Removing…"
        onConfirm={handleRemove}
        pending={!!pendingMemberAction}
      />
    </div>
  );
}
