import { useState } from "react";
import { experimental_useRpcQuery, useRpc } from "@get-bb/plugin-sdk/app";
import { contract } from "../../src/contracts";
import { Button } from "../../components/ui/button";
import { Skeleton } from "../../components/ui/skeleton";
import { checkAge, useNow } from "../shared/check-age";
import {
  callFailureMessage,
  QueryProblem,
  RefreshProblem,
  Refreshing,
} from "../shared/backend";
const ENV_LABEL = {
  pending: "login-shell env capturing…",
  captured: "login-shell env captured",
  fallback: "login-shell env fallback (host environment)",
} as const;
const time = (iso: string) =>
  new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
/**
 * Three independent parts: Infisical reachability (a probe, no sign-in), the
 * login-shell environment, and git config warnings from the last full check.
 */
export function Status() {
  const status = experimental_useRpcQuery({
      contract,
      method: "status.get",
      input: {},
    }),
    rpc = useRpc<typeof contract>(),
    now = useNow();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const data = status.data;
  const git = data?.gitWarnings;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      {/* The visible line changes every minute ("checked N min ago"), so it
          isn't live; this announces only reachability and env changes. */}
      {data && (
        <span role="status" className="sr-only">
          {`Connection: ${data.ok ? "reachable" : "unreachable"}. Login-shell environment: ${data.env === "pending" ? "capturing" : data.env === "captured" ? "captured" : "host fallback"}.`}
        </span>
      )}
      <div
        className={`space-y-1 text-xs ${data?.ok === false ? "text-destructive" : "text-muted-foreground"}`}
      >
        {status.isLoading ? (
          <>
            <span className="sr-only">Checking connection…</span>
            <Skeleton className="h-4 w-64" />
          </>
        ) : status.error && !data ? (
          <QueryProblem
            error={status.error}
            retry={status.refetch}
            what="connection status"
          />
        ) : data ? (
          <p className="flex flex-wrap items-center gap-x-1">
            <span title={data.ok ? data.message : undefined}>
              <span
                aria-hidden="true"
                className={data.ok ? "text-success" : "text-destructive"}
              >
                ●
              </span>{" "}
              {data.ok
                ? data.sites.length > 1
                  ? `${data.sites.length} Infisical sites reachable`
                  : "Infisical reachable"
                : data.message}
            </span>
            <span className="text-muted-foreground">
              · {ENV_LABEL[data.env]}
            </span>
            <span className="text-muted-foreground">
              ·{" "}
              {git
                ? `git config: ${git.items.length ? `${git.items.length} ${git.items.length === 1 ? "warning" : "warnings"}` : "no warnings"} (as of ${time(git.checkedAt)})`
                : "git config: not checked yet"}
            </span>
            <span className="text-muted-foreground">
              ·{" "}
              <time
                dateTime={data.checkedAt}
                title={new Date(data.checkedAt).toLocaleString()}
              >
                {checkAge(data.checkedAt, now)}
              </time>
            </span>
            {!data.ok && (
              <Button
                type="button"
                variant="link"
                size="sm"
                className="h-auto p-0 text-xs"
                onClick={() => void status.refetch()}
              >
                Retry
              </Button>
            )}
            {!status.isLoading && <Refreshing active={status.isFetching} />}
          </p>
        ) : (
          "Not checked yet"
        )}
        {data && (
          <RefreshProblem
            error={status.error}
            retry={status.refetch}
            what="connection status"
          />
        )}
        {/* With several sites, say which ones failed. */}
        {data && data.sites.length > 1 && !data.ok && (
          <ul className="space-y-0.5">
            {data.sites.map((s) => (
              <li key={s.siteUrl} title={s.ok ? s.message : undefined}>
                <span
                  aria-hidden="true"
                  className={s.ok ? "text-success" : "text-destructive"}
                >
                  ●
                </span>{" "}
                {s.siteUrl.replace(/^https?:\/\//, "")}:{" "}
                {s.ok ? "reachable" : "can't reach"}
              </li>
            ))}
          </ul>
        )}
        {git?.items.map((warning) => (
          <p key={warning} className="text-warning">
            {warning}
          </p>
        ))}
        {error && <p role="alert">{error}</p>}
      </div>
      <Button
        variant="outline"
        size="sm"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError("");
          try {
            await rpc.call("checks.run", {});
            await status.refetch();
          } catch (e) {
            setError(
              callFailureMessage(
                e,
                "Checks failed. Check the connection and try again.",
              ),
            );
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? "Checking…" : "Run checks"}
      </Button>
    </div>
  );
}
