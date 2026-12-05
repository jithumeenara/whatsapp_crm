"use client";

import Link from "next/link";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { usePathname, useRouter } from "next/navigation";
import { useMemo, useEffect, useRef, useState } from "react";
import { useAuth } from "@/hooks/use-auth";
import { useUnreadBadges } from "@/hooks/use-total-unread";
import {
  ChevronLeft,
  ChevronRight,
  Crown,
  LogOut,
  Settings,
  Shield,
  User,
  UserCheck,
  UserCog,
  Users,
} from "lucide-react";
import { hasMinRole, type AccountRole } from "@/lib/auth/roles";
import { NAV_SECTIONS } from '@/lib/navigation/sections';
import { NotificationBell } from '@/components/layout-v2/notification-bell';
import { LeadMagnetLogo, LeadMagnetMark } from "@/components/brand/lead-magnet-mark"

// ---- navigation ----
//
// The list itself lives in @/lib/navigation/sections, shared with the
// dashboard's quick links and the Profile screen that chooses them.
// Three copies of "what pages exist" would drift, and the copy that
// drifted would be a menu offering a page that is not there.

// ---- role chips ----

const ROLE_META: Record<AccountRole, { label: string; color: string }> = {
  owner:      { label: "Admin",      color: "bg-amber-100 text-amber-700 border-amber-200" },
  admin:      { label: "Manager",    color: "bg-blue-100 text-blue-700 border-blue-200" },
  supervisor: { label: "Supervisor", color: "bg-violet-100 text-violet-700 border-violet-200" },
  agent:      { label: "Agent",      color: "bg-slate-100 text-slate-600 border-slate-200" },
  viewer:     { label: "Viewer",     color: "bg-slate-50 text-slate-500 border-slate-200" },
};

const ROLE_ICON: Record<AccountRole, React.ComponentType<{ className?: string }>> = {
  owner:      Crown,
  admin:      Shield,
  supervisor: UserCheck,
  agent:      UserCog,
  viewer:     User,
};

// ---- helpers ----

function cn(...classes: (string | boolean | undefined | null)[]) {
  return classes.filter(Boolean).join(" ");
}

// ---- component ----

interface SidebarV2Props {
  open?: boolean;
  onClose?: () => void;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
}

export function SidebarV2({
  open = false,
  onClose,
  collapsed = false,
  onToggleCollapse,
}: SidebarV2Props) {
  const pathname = usePathname();
  const { profile, account, accountRole, signOut } = useAuth();
  const badges = useUnreadBadges();
  // "WhatsApp 3 · Instagram 2" for the Inbox tooltip.
  const CHANNEL_NAMES: Record<string, string> = { whatsapp: "WhatsApp", instagram: "Instagram", facebook: "Messenger", telegram: "Telegram", website: "Website", sms: "SMS", email: "Email", rcs: "RCS" };
  const inboxBreakdown = Object.entries(badges.byChannel)
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${CHANNEL_NAMES[k] ?? k} ${n}`)
    .join(" · ");
  // "Restricted" = agent or below. This was `accountRole === "agent"`,
  // which let a viewer — the LOWEST role, read-only — see the full nav
  // plus the Settings entry that agents are deliberately denied. Anything
  // an agent may not see, a viewer must not see either.
  const isRestricted = !!accountRole && !hasMinRole(accountRole, "supervisor");

  // What the server says this member may open, which an admin sets per
  // person in Settings → Members. Absent only while the profile is
  // still loading; until then nothing is drawn rather than a full menu
  // that flickers away, which would show somebody a page they cannot
  // have and then take it back.
  const allowed = useMemo(
    () => (profile?.allowed_pages ? new Set(profile.allowed_pages) : null),
    [profile?.allowed_pages],
  );


  useEffect(() => {
    onClose?.();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);

  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose?.(); };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener("keydown", onKey);
    };
  }, [open, onClose]);

  const initials =
    profile?.full_name?.split(" ").map((w) => w[0]).join("").toUpperCase().slice(0, 2) ||
    profile?.email?.charAt(0).toUpperCase() ||
    "U";

  const showAccountStrip = !!account?.name && account.name !== profile?.full_name;

  return (
    <>
      {/* Mobile backdrop */}
      <button
        type="button"
        aria-label="Close menu"
        onClick={onClose}
        className={cn(
          "fixed inset-0 z-30 bg-black/20 backdrop-blur-sm transition-opacity lg:hidden",
          open ? "pointer-events-auto opacity-100" : "pointer-events-none opacity-0",
        )}
      />

      <aside
        aria-label="Main menu"
        className={cn(
          "fixed inset-y-0 left-0 z-40 flex flex-col bg-white border-r border-slate-200",
          "transition-all duration-200 ease-out",
          open ? "translate-x-0" : "-translate-x-full",
          "lg:static lg:z-0 lg:translate-x-0",
          collapsed ? "lg:w-[60px]" : "w-[240px]",
        )}
        style={{ fontFamily: "Inter, sans-serif" }}
      >
        {/* Logo row */}
        <div
          className={cn(
            "flex h-[56px] shrink-0 items-center border-b border-slate-100",
            collapsed ? "justify-center px-0" : "justify-between px-4",
          )}
        >
          <Link
            href="/dashboard"
            aria-label="Lead Magnet CRM — dashboard"
            className={cn("flex items-center gap-2.5 min-w-0", collapsed && "justify-center")}
          >
            {collapsed ? <LeadMagnetMark className="h-[30px] w-[30px] shrink-0" /> : <LeadMagnetLogo size="sm" />}
          </Link>

          {!collapsed && (
            <div className="hidden lg:flex items-center gap-1">
              {/* Phones have the bell in the top bar instead. */}
              <NotificationBell side="bottom" align="start" />
              <button
                type="button"
                onClick={onToggleCollapse}
                aria-label="Collapse sidebar"
                className="flex h-7 w-7 items-center justify-center rounded-md text-slate-400 hover:bg-slate-100 hover:text-slate-700 transition-colors"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
            </div>
          )}
          {collapsed && (
            <button
              type="button"
              onClick={onToggleCollapse}
              aria-label="Expand sidebar"
              className="absolute -right-3 top-[18px] hidden lg:flex h-6 w-6 items-center justify-center rounded-full border border-slate-200 bg-white text-slate-400 shadow-sm hover:bg-slate-50 hover:text-slate-700"
            >
              <ChevronRight className="h-3 w-3" />
            </button>
          )}
        </div>

        {collapsed && (
          <div className="hidden lg:flex justify-center border-b border-slate-100 py-2">
            <NotificationBell side="right" align="start" />
          </div>
        )}

        {/* Navigation */}
        <nav aria-label="Pages" className="flex-1 overflow-y-auto scroll-styled px-2 py-3 space-y-5">
          {NAV_SECTIONS.map((section) => {
            // The server's answer when there is one. `agentAllowed`
            // stays as the fallback for the moment before the profile
            // arrives — it is the same default the server would apply,
            // so the menu does not change shape once it loads.
            const visibleItems = section.items.filter((item) =>
              allowed ? allowed.has(item.href) : !isRestricted || item.agentAllowed,
            );
            if (visibleItems.length === 0) return null;

            return (
              <div key={section.label}>
                {!collapsed && (
                  <p className="mb-1 px-3 text-[10px] font-semibold uppercase tracking-widest text-slate-400">
                    {section.label}
                  </p>
                )}
                <ul className="space-y-0.5">
                  {visibleItems.map((item) => {
                    const isActive =
                      pathname === item.href ||
                      (item.href !== "/dashboard" && pathname.startsWith(item.href));
                    // Inbox: chats with unread messages; Comments: comments awaiting a reply.
                    const badgeCount =
                      item.href === "/inbox" ? badges.total : item.href === "/comments" ? (badges.comments ?? 0) : 0;
                    const showBadge = badgeCount > 0;
                    const badgeText =
                      item.href === "/inbox"
                        ? `${badgeCount} unread${inboxBreakdown ? ` (${inboxBreakdown})` : ""}`
                        : `${badgeCount} awaiting reply`;

                    return (
                      <li key={item.href}>
                        <NavTip show={collapsed} label={showBadge ? `${item.label} · ${badgeText}` : item.label}>
                        <Link
                          href={item.href}
                          aria-label={collapsed ? (showBadge ? `${item.label}, ${badgeText}` : item.label) : undefined}
                          className={cn(
                            "flex items-center rounded-lg transition-all duration-100",
                            collapsed
                              ? "justify-center h-9 w-full"
                              : "gap-2.5 px-3 py-2 text-[13.5px]",
                            isActive
                              ? "bg-indigo-50 text-indigo-600 font-medium"
                              : "text-slate-600 hover:bg-slate-50 hover:text-slate-900",
                          )}
                        >
                          <div className="relative shrink-0">
                            <item.icon
                              className={cn(
                                "h-[16px] w-[16px]",
                                isActive ? "text-indigo-600" : "text-slate-400",
                              )}
                              strokeWidth={isActive ? 2 : 1.75}
                            />
                            {collapsed && showBadge && (
                              <span className="absolute -top-1.5 -right-1.5 flex h-3.5 min-w-[14px] items-center justify-center rounded-full bg-indigo-600 text-[10px] font-bold text-white px-0.5">
                                {badgeCount > 9 ? "9+" : badgeCount}
                              </span>
                            )}
                          </div>
                          {!collapsed && (
                            <>
                              <span className="flex-1 truncate">{item.label}</span>
                              {showBadge && (
                                <span className="flex h-5 min-w-[22px] items-center justify-center rounded-full bg-indigo-600 px-1.5 text-[10px] font-semibold text-white">
                                  {badgeCount > 99 ? "99+" : badgeCount}
                                </span>
                              )}
                            </>
                          )}
                        </Link>
                        </NavTip>
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })}

          {/* Settings (non-agents only) */}
          {!isRestricted && (
            <div>
              {!collapsed && (
                <p className="mb-1 px-3 text-[10px] font-semibold uppercase tracking-widest text-slate-400">
                  Account
                </p>
              )}
              <ul className="space-y-0.5">
                <li>
                  {(() => {
                    const isActive = pathname.startsWith("/settings");
                    return (
                      <NavTip show={collapsed} label="Settings">
                      <Link
                        href="/settings"
                        aria-label={collapsed ? "Settings" : undefined}
                        className={cn(
                          "flex items-center rounded-lg transition-all duration-100",
                          collapsed
                            ? "justify-center h-9 w-full"
                            : "gap-2.5 px-3 py-2 text-[13.5px]",
                          isActive
                            ? "bg-indigo-50 text-indigo-600 font-medium"
                            : "text-slate-600 hover:bg-slate-50 hover:text-slate-900",
                        )}
                      >
                        <Settings
                          className={cn(
                            "h-[16px] w-[16px] shrink-0",
                            isActive ? "text-indigo-600" : "text-slate-400",
                          )}
                          strokeWidth={isActive ? 2 : 1.75}
                        />
                        {!collapsed && <span>Settings</span>}
                      </Link>
                      </NavTip>
                    );
                  })()}
                </li>
              </ul>
            </div>
          )}
        </nav>

        {/* User footer */}
        <div className="shrink-0 border-t border-slate-100 p-3">
          {/* Workspace + role chip */}
          {!collapsed && showAccountStrip && account?.name && (
            <div className="mb-2 flex items-center gap-2 px-1 text-[11px] text-slate-500">
              <Users className="size-3 shrink-0 text-slate-400" />
              <span className="truncate font-medium text-slate-700" title={account.name}>
                {account.name}
              </span>
              {accountRole && (() => {
                const meta = ROLE_META[accountRole];
                const Icon = ROLE_ICON[accountRole];
                return (
                  <span className={`ml-auto inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider ${meta.color}`}>
                    <Icon className="size-2.5" />
                    {meta.label}
                  </span>
                );
              })()}
            </div>
          )}

          {/* Avatar row */}
          <div
            className={cn(
              "flex items-center rounded-xl px-2 py-1.5 transition-colors hover:bg-slate-50",
              collapsed ? "justify-center" : "gap-3",
            )}
          >
            {/* Avatar */}
            <div className="relative shrink-0">
              {profile?.avatar_url ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={profile.avatar_url}
                  alt={profile.full_name ?? "Avatar"}
                  className="h-8 w-8 rounded-full object-cover"
                />
              ) : (
                <div className="flex h-8 w-8 items-center justify-center rounded-full bg-indigo-100 text-[12px] font-semibold text-indigo-700">
                  {initials}
                </div>
              )}
              <span className="absolute bottom-0 right-0 h-2.5 w-2.5 rounded-full border-2 border-white bg-emerald-500" />
            </div>

            {!collapsed && (
              <>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[13px] font-medium text-slate-900">
                    {profile?.full_name ?? "User"}
                  </p>
                  <p className="truncate text-[11px] text-slate-500">{profile?.email ?? ""}</p>
                </div>
                <button
                  type="button"
                  onClick={signOut}
                  title="Sign out"
                  className="ml-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-red-50 hover:text-red-500"
                 aria-label="Sign out">
                  <LogOut className="h-3.5 w-3.5" />
                </button>
              </>
            )}
          </div>
        </div>
      </aside>
    </>
  );
}

/**
 * The page's name beside its icon while the menu is collapsed to icons —
 * shown at once on hover or keyboard focus, to the right of the icon.
 * The browser's own title tooltip took a second to appear and looked like
 * a system hint, so on a row of bare icons nobody waited for it.
 */
function NavTip({ show, label, children }: { show: boolean; label: string; children: React.ReactElement }) {
  if (!show) return children;
  return (
    <TooltipProvider delay={60}>
      <Tooltip>
        <TooltipTrigger render={children} />
        <TooltipContent side="right" sideOffset={10} className="text-[12.5px] font-medium">
          {label}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
