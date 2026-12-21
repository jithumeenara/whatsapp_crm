import { describe, expect, it } from "vitest";

/**
 * Security review 2026-12-21 (H1): when every programme had ended, the
 * public web form turned the Programme dropdown into a text box and the
 * submit accepted any text, because the "nothing is open" mark was not
 * passed on to the check. A stranger could register for the ended batch.
 */

import { validateFormValues } from "./public-form-server";
import type { PublicFormField } from "./public-form";

const fields = [
  { key: "name", label: "Name", type: "text", required: true },
  { key: "programme", label: "Programme", type: "select", required: true, options: [], none_open: true },
] as unknown as PublicFormField[];

describe("web form when nothing is open", () => {
  it("refuses any programme, in plain words", () => {
    const r = validateFormValues(fields, { name: "Anu", programme: "STP (M) December" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problems.join(" ")).toMatch(/nothing is open/i);
  });
});
