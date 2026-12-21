// Security review 2026-12-21 (M3): when every programme had ended, the
// photo flow asked for the programme as free text and answered "invalid"
// to every reply, round and round. It should hand over once, plainly.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// ── Fakes ───────────────────────────────────────────────────────────
const h = vi.hoisted(() => {
  const state = {
    draft: null as null | Record<string, unknown>,
    sent: [] as { kind: string; body: string; ids: string[]; titles: string[] }[],
    notes: [] as string[],
    submitted: [] as Record<string, unknown>[],
    submitResult: { saved: true, say: "Registered for Training registration." } as Record<string, unknown>,
    handedOver: [] as string[],
  };
  return { state };
});

function sqlText(q: { strings?: string[] }): string {
  return (q.strings ?? []).join("?");
}

vi.mock("@/lib/db", () => ({
  prisma: {
    $executeRawUnsafe: async () => 0,
    $executeRaw: async (q: { strings?: string[]; values?: unknown[] }) => {
      if (/DELETE FROM registration_drafts WHERE conversation_id/.test(sqlText(q))) h.state.draft = null;
      return 0;
    },
    $queryRaw: async (q: { strings?: string[]; values?: unknown[] }) => {
      const text = sqlText(q);
      const v = q.values ?? [];
      if (text.includes("SELECT id, account_id")) return h.state.draft ? [h.state.draft] : [];
      if (text.includes("INSERT INTO registration_drafts")) {
        const [account_id, conversation_id, contact_id, table_id, values_enc, step, field_key, month, page, lang, edits] = v;
        h.state.draft = {
          id: (h.state.draft?.id as string) ?? "0123456789ab-cdef-0000-000000000000",
          account_id, conversation_id, contact_id, table_id, values_enc, step, field_key, month, page, lang, edits,
        };
        return [{ id: h.state.draft.id }];
      }
      return [];
    },
    message: {
      create: async ({ data }: { data: { content_text: string } }) => {
        h.state.notes.push(data.content_text);
        return {};
      },
    },
    contact: { findUnique: async () => ({ phone: "919876543210" }) },
    dataField: {
      findFirst: async ({ where }: { where: { table_id: string; field_key?: string; field_type?: unknown } }) => {
        if (where.table_id === "t1" && where.field_key === "programme") {
          return { options: { source_table_id: "t2", source_field_key: "title" } };
        }
        if (where.table_id === "t2" && where.field_type) return { field_key: "from_date" };
        return null;
      },
    },
    dataRecord: {
      findMany: async () =>
        [{ data: { title: "Old batch", from_date: "2026-09-01" } }],
    },
  },
}));
vi.mock("@/lib/db/schema-patch", () => ({ onceSchemaPatch: async () => {} }));
vi.mock("@/lib/whatsapp/encryption", () => ({ encrypt: (s: string) => `enc:${s}`, decrypt: (s: string) => s.replace(/^enc:/, "") }));
vi.mock("@/lib/flows/meta-send", () => ({
  engineSendText: async (a: { text: string }) => {
    h.state.sent.push({ kind: "text", body: a.text, ids: [], titles: [] });
    return { whatsapp_message_id: "w1" };
  },
  engineSendInteractiveButtons: async (a: { bodyText: string; buttons: { id: string; title: string }[] }) => {
    h.state.sent.push({ kind: "buttons", body: a.bodyText, ids: a.buttons.map((b) => b.id), titles: a.buttons.map((b) => b.title) });
    return { whatsapp_message_id: "w2" };
  },
  engineSendInteractiveList: async (a: { bodyText: string; sections: { rows: { id: string; title: string }[] }[] }) => {
    const rows = a.sections.flatMap((s) => s.rows);
    h.state.sent.push({ kind: "list", body: a.bodyText, ids: rows.map((r) => r.id), titles: rows.map((r) => r.title) });
    return { whatsapp_message_id: "w3" };
  },
}));
vi.mock("./registration-tools", () => ({
  REGISTRATION_TOOLS: {
    submit_registration: {
      run: async (args: { values: Record<string, unknown> }) => {
        h.state.submitted.push(args.values);
        return h.state.submitResult;
      },
    },
  },
}));
vi.mock("./auto-reply", () => ({
  handOver: async (a: { note: string }) => {
    h.state.handedOver.push(a.note);
  },
}));
vi.mock("./registration", async () => {
  const actual = await vi.importActual<typeof import("./registration")>("./registration");
  return { ...actual, listRegistrationForms: async () => [FORM] };
});

const FORM = {
  table_id: "t1",
  name: "Training registration",
  slug: "training",
  description: null,
  required_fields: [
    { key: "name", label: "Name", type: "text", required: true },
    { key: "designation", label: "Designation", type: "text", required: true },
    { key: "whatsapp", label: "WhatsApp number", type: "phone", required: true },
    { key: "bank", label: "Bank name", type: "text", required: true },
    { key: "programme", label: "Programme", type: "select", required: true, options: [], none_open: true },
  ],
  optional_fields: [],
  unique_by: [],
  capacity_by: [],
  capacity_limit: null,
};

import { startRegistrationFromImage } from "./registration-draft";

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-21T03:33:00Z"));
});
afterAll(() => vi.useRealTimers());

beforeEach(() => {
  h.state.draft = null;
  h.state.sent = [];
  h.state.notes = [];
  h.state.submitted = [];
  h.state.handedOver = [];
});

describe("photo registration when nothing is open", () => {
  it("hands over once with the nothing-open message, and saves nothing", async () => {
    await startRegistrationFromImage({
      accountId: "a1", userId: "u1", conversationId: "c1", contactId: "p1",
      sourceMessageId: "11111111-1111-1111-1111-111111111111",
      extract: { tableId: "t1", people: 1, values: { name: "Asha K", designation: "Clerk", bank: "SBI" } },
      languageSample: "",
    });
    expect(h.state.handedOver.join(" ")).toMatch(/nothing open/i);
    expect(h.state.sent.at(-1)?.body).toMatch(/nothing open to register/i);
    expect(h.state.submitted).toHaveLength(0);
  });
});
