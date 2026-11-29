import { describe, it, expect, beforeEach, vi } from "vitest";

/**
 * Bug: "AI handover alerts are not arriving."
 *
 * Three of the assistant's handovers wrote a note and moved the thread to
 * Pending but never called the staff alert at all, so nobody on WhatsApp or
 * Telegram heard of them:
 *  - the assistant could not write a reply (provider error / refusal),
 *  - it ran out of replies for this exchange (turn limit),
 *  - this month's AI budget is used up.
 * Each must alert, with the reason in the alert.
 */

const h = vi.hoisted(() => ({
  state: {
    config: null as Record<string, unknown> | null,
    budgetOver: false,
    botReplies: [] as Array<{ created_at: Date }>,
    alerts: [] as Array<{ reason: string; customerMessage: string }>,
  },
}));

vi.mock("./budget", async (orig) => ({
  ...(await orig<typeof import("./budget")>()),
  aiBudgetState: async () => ({ limitUsd: 10, spentUsd: 1, month: "2026-11", ratio: 0.1, over: h.state.budgetOver }),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    aiConfig: { findUnique: () => Promise.resolve(h.state.config) },
    conversation: {
      findFirst: () => Promise.resolve({ assigned_agent_id: null, status: "open" }),
      update: () => Promise.resolve({ contact_id: "contact-1" }),
    },
    message: {
      findFirst: () => Promise.resolve(null),
      findMany: () => Promise.resolve(h.state.botReplies),
      create: () => Promise.resolve({ id: "n1" }),
      count: () => Promise.resolve(0),
      updateMany: () => Promise.resolve({ count: 0 }),
    },
    contact: { findUnique: () => Promise.resolve({ name: "Anu", phone: "919800000000" }) },
    leadSettings: { findUnique: () => Promise.resolve(null) },
  },
}));

vi.mock("@/lib/socket", () => ({ emitToAccount: () => {} }));
vi.mock("@/lib/flows/meta-send", () => ({
  engineSendText: () => Promise.resolve({ whatsapp_message_id: "wamid.1" }),
  engineSendVoiceNote: () => Promise.resolve({ whatsapp_message_id: "wamid.2" }),
}));
vi.mock("./customer-pipeline", () => ({
  runCustomerTurn: () => Promise.reject(new Error("provider refused")),
  formatTurnTimings: () => "",
}));
vi.mock("./handoff-alert", () => ({
  sendHandoffAlert: (a: { reason: string; customerMessage: string }) => {
    h.state.alerts.push({ reason: a.reason, customerMessage: a.customerMessage });
    return Promise.resolve({ sent: 1, failed: [], skipped: null });
  },
}));
vi.mock("./team-hours", () => ({ tellHandover: () => Promise.resolve({ closed: false }) }));
vi.mock("./handover-log", () => ({ logHandover: () => Promise.resolve() }));
vi.mock("@/lib/audit/actors", () => ({ agentHandover: () => Promise.resolve() }));
vi.mock("./usage", () => ({ recordAiUsage: () => Promise.resolve() }));
vi.mock("./speech", () => ({ speak: () => Promise.reject(new Error("no")) }));
vi.mock("./providers/registry", () => ({ getProviderKeys: () => ({}) }));
vi.mock("@/lib/whatsapp/encryption", () => ({ decrypt: (v: string) => v }));
vi.mock("./registration-draft-state", () => ({ activeDraftWaitingFor: () => Promise.resolve(null) }));
vi.mock("@/lib/leads/ai-detect", () => ({ detectLead: () => Promise.resolve() }));

import { autoReplyToMessage } from "./auto-reply";

const INPUT = {
  accountId: "acct-1",
  userId: "user-1",
  conversationId: "conv-1",
  contactId: "contact-1",
  message: "What are the fees?",
  channel: "whatsapp",
};

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  h.state.config = {
    id: "ai-1",
    ai_auto_reply_enabled: true,
    ai_auto_reply_channels: ["whatsapp"],
    ai_auto_reply_pause_on_agent: true,
    ai_auto_reply_max_turns: 10,
    history_depth_default: 6,
    low_confidence_message: null,
    low_confidence_assign_to: null,
    active_provider: "gemini",
  };
  h.state.budgetOver = false;
  h.state.botReplies = [];
  h.state.alerts = [];
});

describe("handovers that alert the team", () => {
  it("alerts when the assistant could not write a reply", async () => {
    expect(await autoReplyToMessage(INPUT)).toBe("handed_off");
    await flush();
    expect(h.state.alerts).toEqual([{ reason: "generation_failed", customerMessage: "What are the fees?" }]);
  });

  it("alerts when the assistant is out of replies for this exchange", async () => {
    h.state.config = { ...h.state.config, ai_auto_reply_max_turns: 2 };
    h.state.botReplies = [{ created_at: new Date() }, { created_at: new Date() }];
    expect(await autoReplyToMessage(INPUT)).toBe("skipped_turn_limit");
    await flush();
    expect(h.state.alerts.map((a) => a.reason)).toEqual(["turn_limit"]);
  });

  it("alerts when this month's AI budget is used up", async () => {
    h.state.budgetOver = true;
    expect(await autoReplyToMessage(INPUT)).toBe("skipped_budget");
    await flush();
    expect(h.state.alerts.map((a) => a.reason)).toEqual(["ai_budget_used_up"]);
  });
});
