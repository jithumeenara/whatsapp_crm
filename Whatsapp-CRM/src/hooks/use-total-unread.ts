"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch } from "@/lib/api-fetch";
import { everyWhileVisible } from "@/lib/visible-interval";
import { useRealtime } from "@/hooks/use-realtime";

/** Slow fallback; the counts normally refresh on socket events. */
const POLL_INTERVAL_MS = 60_000;
/** Many messages in a burst cause one request, not one each. */
const DEBOUNCE_MS = 1_200;

export interface UnreadBadges {
  /** Chats with unread customer messages that this person can open. */
  total: number;
  /** The same, per channel (whatsapp, instagram, facebook, telegram…). */
  byChannel: Record<string, number>;
  /** Open Instagram/Facebook comments, or null without Comments access. */
  comments: number | null;
}

const EMPTY: UnreadBadges = { total: 0, byChannel: {}, comments: null };

/**
 * The sidebar's live counts (/api/conversations/unread).
 *
 * Real time: refreshed shortly after any message, conversation or comment
 * socket event (debounced), and when the tab becomes visible; a slow poll
 * covers a dropped socket. Only the newest response is applied.
 */
export function useUnreadBadges(): UnreadBadges {
  const [badges, setBadges] = useState<UnreadBadges>(EMPTY);
  const loadSeq = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const res = await apiFetch("/api/conversations/unread", { cache: "no-store" });
      const json = (await res.json()) as { total?: unknown; by_channel?: unknown; comments?: unknown };
      if (seq !== loadSeq.current) return;
      const byChannel: Record<string, number> = {};
      if (json.by_channel && typeof json.by_channel === "object") {
        for (const [k, v] of Object.entries(json.by_channel as Record<string, unknown>)) {
          if (typeof v === "number" && v > 0) byChannel[k] = v;
        }
      }
      setBadges({
        total: typeof json.total === "number" ? json.total : 0,
        byChannel,
        comments: typeof json.comments === "number" ? json.comments : null,
      });
    } catch {
      // A badge refresh failing is not worth interrupting anyone; the next
      // event or poll tries again.
    }
  }, []);

  const soon = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void load(), DEBOUNCE_MS);
  }, [load]);

  useRealtime({
    channelName: "unread-badges",
    onMessageEvent: soon,
    onConversationEvent: soon,
    onSocialCommentEvent: soon,
  });

  useEffect(() => {
    void load();
    const stop = everyWhileVisible(() => void load(), POLL_INTERVAL_MS);
    return () => {
      stop();
      if (timer.current) clearTimeout(timer.current);
    };
  }, [load]);

  return badges;
}

/** Kept for callers that only need the chat total. */
export function useTotalUnread(): number {
  return useUnreadBadges().total;
}
