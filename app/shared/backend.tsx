import { useEffect, useRef, useState } from "react";
import { Button } from "../../components/ui/button";
/**
 * Why a plugin RPC failed, from bb 0.50.1's observed responses:
 * - starting: bb answered 503 `plugin "id" is not running (status: starting`
 *   (or loading). bb refreshes every read of this plugin when it loads, so
 *   keep old data and wait; our backoff is only a fallback.
 * - stopped: the same 503 with any other status (error, disabled,
 *   needs-configuration, …): nothing will change on its own, so no retry loop.
 * - reconnecting: transport_error without a status; bb itself is unreachable.
 *   The SDK retries and bb refreshes all reads on reconnect.
 * - restarted: a 500 "was reloaded or disabled" race with a reload.
 * - failed: any other 500 from a handler.
 * - mismatch: anything else (unknown method, schema or version skew).
 */
export type BackendState =
  "starting" | "stopped" | "reconnecting" | "restarted" | "failed" | "mismatch";
/** The plugin status in bb's 503 message, e.g. "error" or "starting". */
export function pluginStatus(error: unknown) {
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === "string"
    ? (/\(status: ([a-z-]+)/.exec(message)?.[1] ?? null)
    : null;
}
export function backendState(error: unknown): BackendState | null {
  if (typeof error !== "object" || error === null) return null;
  const { code, status, message } = error as {
    code?: unknown;
    status?: unknown;
    message?: unknown;
  };
  if (typeof code !== "string") return null;
  if (code === "transport_error" && typeof status !== "number")
    return "reconnecting";
  if (status === 503) {
    const reported = pluginStatus(error);
    return !reported || /^(starting|loading|reloading)$/.test(reported)
      ? "starting"
      : "stopped";
  }
  if (status === 500 && /was reloaded or disabled/.test(String(message)))
    return "restarted";
  if (code === "handler_error" && (status === 500 || status === undefined))
    return "failed";
  return "mismatch";
}
/** The plugin is (re)starting or bb is reconnecting: wait, don't alarm. */
export function isBackendUnavailable(error: unknown) {
  const state = backendState(error);
  return state === "starting" || state === "reconnecting";
}
/** A stopped plugin: say its status and where to look; it won't recover alone. */
export const stoppedMessage = (error: unknown) => {
  switch (pluginStatus(error)) {
    case "error":
      return "The Infisical plugin failed to load. Open Settings → Plugins for the error, then Retry.";
    case "disabled":
      return "The Infisical plugin is turned off. Turn it on in Settings → Plugins.";
    default:
      return "The Infisical plugin isn’t running. Open Settings → Plugins to see why, then Retry.";
  }
};
/** Other 4xx answers land here too, so don't claim more than "may". */
export const MISMATCH_MESSAGE =
  "This window may have an older version of the Infisical plugin. Reload the window, then try again.";
/** Waiting text for sections below Status, which alone counts down. */
export const QUIET_WAIT = "Waiting for the Infisical plugin to start…";
export const RESTARTED_MESSAGE =
  "The Infisical plugin restarted. Cancel and open the form again.";
/** Copy for a failed one-off call (button or form), by backend state. */
export function callFailureMessage(error: unknown, fallback: string) {
  switch (backendState(error)) {
    case "starting":
      return "The Infisical plugin is starting. Try again in a few seconds.";
    case "reconnecting":
      return "Reconnecting to bb… Try again in a moment.";
    case "restarted":
      return "The Infisical plugin restarted. Try again.";
    case "stopped":
      return stoppedMessage(error);
    case "mismatch":
      return MISMATCH_MESSAGE;
    default:
      return fallback;
  }
}
/** Copy for a pending form whose plugin went away underneath it. */
export function formFailureMessage(error: unknown, fallback: string) {
  const state = backendState(error);
  return state === "starting" || state === "restarted"
    ? RESTARTED_MESSAGE
    : state === "reconnecting"
      ? "Reconnecting to bb… Try again in a moment."
      : state === "stopped"
        ? `${stoppedMessage(error)} Cancel this form first.`
        : state === "mismatch"
          ? "This window may have an older version of the Infisical plugin. Cancel, reload the window and open the form again."
          : fallback;
}
/** Backoff between automatic retries, in seconds; the last value repeats. */
export const BACKOFF_SECONDS = [2, 5, 10];
/**
 * "Infisical plugin is starting…" / "Reconnecting to bb…" with automatic
 * backoff retries (a fallback to bb's own refresh) and Retry now.
 */
export function PluginStarting({
  retry,
  state = "starting",
  compact = false,
}: {
  retry: () => Promise<unknown> | void;
  state?: "starting" | "reconnecting";
  compact?: boolean;
}) {
  const attempt = useRef(0);
  const [remaining, setRemaining] = useState(BACKOFF_SECONDS[0]);
  const [retrying, setRetrying] = useState(false);
  const run = async () => {
    setRetrying(true);
    try {
      await retry();
    } finally {
      attempt.current++;
      setRemaining(
        BACKOFF_SECONDS[Math.min(attempt.current, BACKOFF_SECONDS.length - 1)],
      );
      setRetrying(false);
    }
  };
  useEffect(() => {
    if (retrying) return;
    const timer = setTimeout(
      () => (remaining <= 1 ? void run() : setRemaining(remaining - 1)),
      1000,
    );
    return () => clearTimeout(timer);
  });
  return (
    <p
      className={`flex flex-wrap items-center gap-2 text-xs text-muted-foreground ${compact ? "" : "py-1"}`}
    >
      {/* Announced once; the countdown changes every second, so it's hidden. */}
      <span role="status">
        {state === "reconnecting"
          ? "Reconnecting to bb…"
          : "Infisical plugin is starting…"}
      </span>
      <span aria-hidden="true">
        {retrying ? "retrying" : `retrying in ${remaining} s`}
      </span>
      <Button
        type="button"
        variant="link"
        size="sm"
        className="h-auto p-0 text-xs"
        disabled={retrying}
        onClick={() => void run()}
      >
        Retry now
      </Button>
    </p>
  );
}
/** Read-error block for a query: waiting states, or a real error with Retry. */
export function QueryProblem({
  error,
  retry,
  what,
  compact = false,
  quiet = false,
}: {
  error: unknown;
  retry: () => Promise<unknown> | void;
  what: string;
  compact?: boolean;
  /** Plain waiting text, no countdown or Retry (only Status counts down). */
  quiet?: boolean;
}) {
  const state = backendState(error);
  if (state === "starting" || state === "reconnecting")
    return quiet ? (
      <p className="text-xs text-muted-foreground">{QUIET_WAIT}</p>
    ) : (
      <PluginStarting state={state} retry={retry} compact={compact} />
    );
  return (
    <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      {state === "stopped"
        ? stoppedMessage(error)
        : state === "mismatch"
          ? `Couldn’t load ${what}. ${MISMATCH_MESSAGE}`
          : `Couldn’t load ${what}.`}
      <Button
        type="button"
        variant="link"
        size="sm"
        className="h-auto p-0 text-xs"
        onClick={() => void retry()}
      >
        Retry
      </Button>
    </p>
  );
}
/**
 * A refresh failed while earlier data is still on screen: keep the data and
 * say so. Waiting states show the starting/reconnecting line instead.
 */
export function RefreshProblem({
  error,
  retry,
  what,
  quiet = false,
}: {
  error: unknown;
  retry: () => Promise<unknown> | void;
  what: string;
  quiet?: boolean;
}) {
  if (!error) return null;
  const state = backendState(error);
  if (state === "starting" || state === "reconnecting")
    return quiet ? (
      <p className="text-xs text-muted-foreground">{QUIET_WAIT}</p>
    ) : (
      <PluginStarting compact state={state} retry={retry} />
    );
  return (
    <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      {`Couldn’t refresh ${what}.`}
      {state === "stopped" && <span>{stoppedMessage(error)}</span>}
      {state === "mismatch" && <span>{MISMATCH_MESSAGE}</span>}
      <Button
        type="button"
        variant="link"
        size="sm"
        className="h-auto p-0 text-xs"
        onClick={() => void retry()}
      >
        Retry
      </Button>
    </p>
  );
}
/** Thin hint while a background refetch runs, so a reconnect doesn't look frozen. */
export function Refreshing({ active }: { active: boolean }) {
  return active ? (
    <span className="text-xs text-muted-foreground">Refreshing…</span>
  ) : null;
}
