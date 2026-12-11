import { expect, test } from "vitest";
import {
  daysUntilExpiry,
  expiryDay,
  formatExpiryDate,
  parseExpiryDate,
  expiryAfterDays,
} from "../src/expiry";
test("review: expiry preserves written dates, including legacy ISO records, in the process timezone", () => {
  for (const expiry of ["2030-01-15", "2030-01-15T00:00:00.000Z"]) {
    expect(formatExpiryDate(expiry)).toBe("15 Jan 2030");
    expect(expiryDay(expiry)).toBe("2030-01-15");
    expect(parseExpiryDate(expiry).getDate()).toBe(15);
  }
});
test("review: expiry days compare local calendar dates throughout the day", () => {
  for (const hour of [0, 23]) {
    const now = new Date(2030, 0, 15, hour, 55);
    expect(daysUntilExpiry("2030-01-15", now)).toBe(0);
    expect(daysUntilExpiry("2030-01-14", now)).toBe(-1);
    expect(daysUntilExpiry("2030-01-29", now)).toBe(14);
    expect(daysUntilExpiry(null, now)).toBeNull();
  }
});
test("review: calendar arithmetic crosses DST without changing the expiry day", () => {
  expect(daysUntilExpiry("2027-03-15", new Date(2027, 2, 13, 23, 55))).toBe(2);
  expect(expiryAfterDays(1, new Date(2027, 2, 13, 23, 55))).toBe("2027-03-14");
  expect(expiryAfterDays(1, new Date(2027, 10, 6, 0, 5))).toBe("2027-11-07");
});
