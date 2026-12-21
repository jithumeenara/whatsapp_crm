import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

/**
 * Owner, 2026-12-21 (ACSTI chat): on 21 December the assistant asked a
 * customer for a participant name to register them for the "December"
 * programme that ran 14–18 December, then apologised when the customer
 * pointed out it was over.
 *
 * The Programme dropdown takes its options from the Training table, and
 * every row was read, including programmes whose dates had passed. So a
 * finished batch was still "on offer", and submit_registration would have
 * accepted it. Code, not the prompt, now leaves out rows whose dates are
 * all before today (in the business's own zone), for any business: a
 * table with no schedule dates is untouched, and a personal date such as
 * date of birth or joining date never hides a row.
 */

const h = vi.hoisted(() => ({
  tables: [] as Record<string, unknown>[],
  records: {} as Record<string, Array<Record<string, unknown>>>,
  /** What a newest-first read returns, when a test sets it. */
  newest: {} as Record<string, Array<Record<string, unknown>>>,
  dateFields: {} as Record<string, Array<{ field_key: string; label: string; field_type: string }>>,
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    dataTable: { findMany: () => Promise.resolve(h.tables) },
    dataRecord: {
      findMany: (a: { where: { table_id: string }; orderBy?: { created_at?: string } }) =>
        Promise.resolve(
          (a.orderBy?.created_at === "desc" ? h.newest[a.where.table_id] : undefined) ?? h.records[a.where.table_id] ?? [],
        ),
    },
    dataField: {
      findMany: (a: { where: { table_id: string } }) => Promise.resolve(h.dateFields[a.where.table_id] ?? []),
    },
    companyProfile: { findFirst: () => Promise.resolve({ timezone: "Asia/Kolkata" }) },
  },
}));

import { listRegistrationForms, invalidateRegistrationForms, validateValues } from "./registration";

const ACCOUNT = "acct-past";

function registrationTable(sourceTable: string, sourceKey: string) {
  return {
    id: "reg",
    name: "Training Registration",
    slug: "training-registration",
    description: null,
    ai_unique_by: [],
    ai_capacity_by: [],
    ai_capacity_limit: null,
    fields: [
      { field_key: "participant", label: "Name of Participant", field_type: "text", required: true, options: null },
      {
        field_key: "programme",
        label: "Programme",
        field_type: "select",
        required: true,
        options: { source_table_id: sourceTable, source_field_key: sourceKey },
      },
    ],
  };
}

const programmeField = async () => {
  const [f] = await listRegistrationForms(ACCOUNT);
  return [...f.required_fields, ...f.optional_fields].find((x) => x.key === "programme")!;
};

beforeEach(() => {
  invalidateRegistrationForms(ACCOUNT);
  h.tables = [];
  h.records = {};
  h.newest = {};
  h.dateFields = {};
  vi.useFakeTimers({ toFake: ["Date"] });
  // 21 Dec 2026, 09:03 in Kerala.
  vi.setSystemTime(new Date("2026-12-21T03:33:00Z"));
});
afterEach(() => vi.useRealTimers());

describe("programmes that have already ended are not on offer", () => {
  beforeEach(() => {
    h.tables = [registrationTable("training", "programme")];
    h.dateFields.training = [
      { field_key: "date_from", label: "Date from", field_type: "date" },
      { field_key: "date_to", label: "Date To", field_type: "date" },
    ];
  });

  it("leaves out a programme whose dates are all before today", async () => {
    h.records.training = [
      { data: { programme: "STP (M) December", date_from: "2026-12-14", date_to: "2026-12-18" } },
      { data: { programme: "STP (M) January", date_from: "2027-01-11", date_to: "2027-01-15" } },
    ];
    expect((await programmeField()).options).toEqual(["STP (M) January"]);
  });

  it("keeps one that is running today, and one ending today", async () => {
    h.records.training = [
      { data: { programme: "Running", date_from: "2026-12-19", date_to: "2026-12-23" } },
      { data: { programme: "Ends today", date_from: "2026-12-17", date_to: "2026-12-21" } },
      { data: { programme: "No dates yet" } },
    ];
    expect((await programmeField()).options).toEqual(["Running", "Ends today", "No dates yet"]);
  });

  it("refuses to register for the ended one", async () => {
    h.records.training = [
      { data: { programme: "STP (M) December", date_from: "2026-12-14", date_to: "2026-12-18" } },
      { data: { programme: "STP (M) January", date_from: "2027-01-11", date_to: "2027-01-15" } },
    ];
    const field = await programmeField();
    const check = validateValues([field], { programme: "STP (M) December" }, { requireAll: true });
    expect(check.ok).toBe(false);
  });

  it("when every one has ended, says nothing is open and refuses", async () => {
    h.records.training = [
      { data: { programme: "STP-S November", date_from: "2026-11-02", date_to: "2026-11-06" } },
      { data: { programme: "STP (M) December", date_from: "2026-12-14", date_to: "2026-12-18" } },
    ];
    const field = await programmeField();
    expect(field.options).toEqual([]);
    const check = validateValues([field], { programme: "STP (M) December" }, { requireAll: true });
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.problems.join(" ")).toMatch(/nothing is open/i);
  });
});

describe("dates that are not a schedule never hide a row", () => {
  it("a doctor list with date of birth and joining date keeps every doctor", async () => {
    h.tables = [registrationTable("doctors", "name")];
    h.dateFields.doctors = [
      { field_key: "dob", label: "Date of birth", field_type: "date" },
      { field_key: "joined", label: "Joined on", field_type: "date" },
    ];
    h.records.doctors = [
      { data: { name: "Dr. A", dob: "1980-02-01", joined: "2015-06-01" } },
      { data: { name: "Dr. B", dob: "1975-09-09", joined: "2019-01-15" } },
    ];
    expect((await programmeField()).options).toEqual(["Dr. A", "Dr. B"]);
  });

  it("a table with no date columns is read as before", async () => {
    h.tables = [registrationTable("products", "item")];
    h.records.products = [{ data: { item: "Shirt" } }, { data: { item: "Saree" } }];
    expect((await programmeField()).options).toEqual(["Shirt", "Saree"]);
  });
});

describe("security review 2026-12-21", () => {
  it("M1: an unknown date name (Available from) never hides a doctor", async () => {
    h.tables = [registrationTable("doctors", "name")];
    h.dateFields.doctors = [{ field_key: "available_from", label: "Available from", field_type: "date" }];
    h.records.doctors = [{ data: { name: "Dr. A", available_from: "2020-01-01" } }];
    const field = await programmeField();
    expect(field.options).toEqual(["Dr. A"]);
    expect(field.none_open).toBeFalsy();
  });

  it("M2 / re-review M1: a big table also reads its newest rows, so an open batch is offered", async () => {
    h.tables = [registrationTable("training", "programme")];
    h.dateFields.training = [{ field_key: "date_to", label: "Date To", field_type: "date" }];
    h.records.training = Array.from({ length: 500 }, (_, i) => ({ data: { programme: `Old ${i}`, date_to: "2025-01-01" } }));
    h.newest.training = [{ data: { programme: "STP (M) January", date_to: "2027-01-15" } }];
    const field = await programmeField();
    expect(field.options).toEqual(["STP (M) January"]);
    expect(field.none_open).toBeFalsy();
  });

  it("re-review M1: a big table whose newest rows have all ended says nothing is open", async () => {
    h.tables = [registrationTable("training", "programme")];
    h.dateFields.training = [{ field_key: "date_to", label: "Date To", field_type: "date" }];
    h.records.training = Array.from({ length: 500 }, (_, i) => ({ data: { programme: `Old ${i}`, date_to: "2025-01-01" } }));
    const field = await programmeField();
    expect(field.none_open).toBe(true);
  });
});
