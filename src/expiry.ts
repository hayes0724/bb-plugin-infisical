/** Expiry is a calendar date; legacy ISO timestamps retain their written date. */
export function parseExpiryDate(value: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/.exec(value);
  const date = match ? new Date(0) : new Date(value);
  if (match)
    date.setFullYear(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  date.setHours(12, 0, 0, 0);
  return date;
}
export const calendarDateKey = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
export const expiryDay = (value: string) =>
  calendarDateKey(parseExpiryDate(value));
export const formatExpiryDate = (value: string) =>
  parseExpiryDate(value).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
const ordinal = (date: Date) =>
  Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;
export const daysUntilExpiry = (value: string | null, now = new Date()) =>
  value === null
    ? null
    : Math.round(ordinal(parseExpiryDate(value)) - ordinal(now));
export function expiryAfterDays(count: number, now = new Date()) {
  const date = new Date(now);
  date.setDate(date.getDate() + count);
  return calendarDateKey(date);
}
