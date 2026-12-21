import { describe, expect, it } from "vitest";

/**
 * One rule for "has this row already ended?", shared by the assistant's
 * registration options, the public web form and the photo flow (security
 * review of the ended-programme guard, 2026-12-21).
 *
 * - Only columns whose names say they are a schedule decide anything. An
 *   unknown name (including a Malayalam one) decides nothing, so a
 *   misread can only ever offer a row, never hide one.
 * - A value with a time zone is read on the business's calendar.
 * - A date that cannot be real decides nothing.
 */

import { dateInZone, rowEnded, scheduleDateKeys, todayIn } from "./schedule-dates";

const TZ = "Asia/Kolkata";
const f = (label: string, field_key = label.toLowerCase().replace(/\W+/g, "_")) => ({ field_key, label, field_type: "date" });

describe("which date columns are a schedule", () => {
  it("counts the usual schedule names", () => {
    const keys = scheduleDateKeys([
      f("Date from"), f("Date To"), f("Start date"), f("End date"), f("Batch date"),
      f("Session"), f("Valid till"), f("Expiry"), f("Last date"),
    ]);
    expect(keys).toHaveLength(9);
  });

  it("never counts personal or record dates, or names it does not know", () => {
    const keys = scheduleDateKeys([
      f("Date of birth"), f("D.O.B.", "d_o_b"), f("Joined on"), f("Available from"),
      f("Listed on"), f("Last visit"), f("Qualified on"), f("Created"), f("തീയതി", "theeyathi"),
    ]);
    expect(keys).toEqual([]);
  });

  it("ignores columns that are not dates", () => {
    expect(scheduleDateKeys([{ field_key: "end", label: "End", field_type: "text" }])).toEqual([]);
  });
});

describe("reading a date on the business's calendar", () => {
  it("a UTC time late on the 20th is the 21st in Kerala", () => {
    expect(dateInZone("2026-12-20T19:30:00Z", TZ)).toBe("2026-12-21");
    expect(dateInZone("2026-12-20T19:30:00+00:00", TZ)).toBe("2026-12-21");
  });

  it("plain dates and day-first dates", () => {
    expect(dateInZone("2026-12-18", TZ)).toBe("2026-12-18");
    expect(dateInZone("2026-12-18T10:00", TZ)).toBe("2026-12-18");
    expect(dateInZone("18/12/2026", TZ)).toBe("2026-12-18");
    expect(dateInZone("8-1-2027", TZ)).toBe("2027-01-08");
  });

  it("a date that cannot be real decides nothing", () => {
    expect(dateInZone("04/25/2027", TZ)).toBeNull();
    expect(dateInZone("2026-13-01", TZ)).toBeNull();
    expect(dateInZone("soon", TZ)).toBeNull();
    expect(dateInZone(null, TZ)).toBeNull();
  });

  it("today is the business's today", () => {
    // 21 Dec 00:30 in Kerala is still 20 Dec in UTC.
    expect(todayIn(TZ, new Date("2026-12-20T19:00:00Z"))).toBe("2026-12-21");
  });
});

describe("has a row ended", () => {
  const keys = ["date_from", "date_to"];
  it("ended only when every schedule date is before today", () => {
    expect(rowEnded({ date_from: "2026-12-14", date_to: "2026-12-18" }, keys, "2026-12-21", TZ)).toBe(true);
    expect(rowEnded({ date_from: "2026-12-19", date_to: "2026-12-23" }, keys, "2026-12-21", TZ)).toBe(false);
    expect(rowEnded({ date_from: "2026-12-17", date_to: "2026-12-21" }, keys, "2026-12-21", TZ)).toBe(false);
  });
  it("a row with no readable date has not ended", () => {
    expect(rowEnded({ date_from: "", date_to: "TBA" }, keys, "2026-12-21", TZ)).toBe(false);
    expect(rowEnded({}, [], "2026-12-21", TZ)).toBe(false);
  });
});

describe("re-review 2026-12-21: names that only look like a schedule", () => {
  it("M2: leave, offers, contracts, warranties, subscriptions and a bare Date never count", () => {
    const keys = scheduleDateKeys([
      f("Leave till"), f("On leave until"), f("Contract end"), f("Offer ends"), f("Warranty till"),
      f("Discount until"), f("Subscription ends"), f("Start date of employment"), f("Date"), f("Event"), f("Slot"),
    ]);
    expect(keys).toEqual([]);
  });

  it("L3: a Malayalam heading still counts when its key is a schedule name", () => {
    expect(scheduleDateKeys([{ field_key: "date_to", label: "അവസാന തീയതി", field_type: "date" }])).toEqual(["date_to"]);
  });
});
