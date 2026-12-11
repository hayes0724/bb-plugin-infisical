import { useEffect, useState } from "react";
/** A saved result older than this asks for a manual Check; nothing signs in on its own. */
export const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
export function checkAge(checkedAt: string, now: number) {
  const minutes = Math.max(
    0,
    Math.floor((now - Date.parse(checkedAt)) / 60000),
  );
  return minutes < 1
    ? "checked just now"
    : minutes < 60
      ? `checked ${minutes} min ago`
      : minutes < 1440
        ? `checked ${Math.floor(minutes / 60)} h ago`
        : `checked ${Math.floor(minutes / 1440)} days ago`;
}
export const isStale = (checkedAt: string, now: number) =>
  now - Date.parse(checkedAt) > STALE_AFTER_MS;
/** Current time, refreshed every minute for "checked N min ago" labels. */
export function useNow() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60000);
    return () => clearInterval(timer);
  }, []);
  return now;
}
