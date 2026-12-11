import { formatExpiryDate } from "../../src/expiry";
import { useRef, useState } from "react";
import {
  experimental_useRpcQuery,
  experimental_useSidebarThreads,
  useBbNavigate,
  useRpc,
  experimental_copyToClipboard,
} from "@get-bb/plugin-sdk/app";
import { contract } from "../../src/contracts";
import { Button } from "../../components/ui/button";
import { Pill } from "../../components/ui/pill";
import { Alert, AlertDescription } from "../../components/ui/alert";
import {
  ResourceRow,
  ResourceListState,
  ResourceActionButton,
  ResourceOverflowMenu,
} from "../../components/ui/resource/row";
import { OpenFormPopover } from "./OpenFormPopover";
import { KeysView } from "./KeysView";
import { checkAge, isStale, useNow } from "../shared/check-age";
import {
  backendState,
  callFailureMessage,
  isBackendUnavailable,
  MISMATCH_MESSAGE,
  QueryProblem,
  RefreshProblem,
  Refreshing,
} from "../shared/backend";
/** Keys the identity loads: the per-key list when known, else folder counts. */
const keyCount = (check: {
  keys?: Array<{ state: string }>;
  folders: Array<{ keyCount: number }>;
}) =>
  check.keys
    ? check.keys.filter((k) => k.state === "loaded").length
    : check.folders.reduce((n, f) => n + f.keyCount, 0);
/** "infisical.example.com" or "host/prefix": the site without its scheme. */
export const siteLabel = (siteUrl: string) =>
  siteUrl.replace(/^https?:\/\//, "");
export function Settings() {
  const now = useNow();
  const list = experimental_useRpcQuery({
      contract,
      method: "identities.list",
      input: {},
    }),
    activity = experimental_useRpcQuery({
      contract,
      method: "activity.list",
      input: {},
    });
  const rpc = useRpc<typeof contract>(),
    navigate = useBbNavigate(),
    threads = experimental_useSidebarThreads();
  // Rows this window asked to check, until the server's own `checking` flag
  // (shared by every window and by Run checks) takes over.
  const [requested, setRequested] = useState<ReadonlySet<string>>(new Set()),
    [error, setError] = useState(""),
    [removing, setRemoving] = useState<string | null>(null);
  const [keysScope, setKeysScope] = useState("any"),
    [keysFocus, setKeysFocus] = useState<string | null>(null),
    keysSection = useRef<HTMLElement>(null);
  // Checks exactly the identities a view shows, one after another (the
  // server signs in one at a time anyway).
  const checkMany = async (names: string[]) => {
    setRequested((s) => new Set([...s, ...names]));
    setError("");
    try {
      for (const name of names) await rpc.call("checks.run", { name });
      await list.refetch();
    } catch (e) {
      setError(
        callFailureMessage(
          e,
          "Checks failed. Check the connection and try again.",
        ),
      );
    } finally {
      setRequested((s) => new Set([...s].filter((n) => !names.includes(n))));
    }
  };
  const check = async (name: string) => {
    setRequested((s) => new Set(s).add(name));
    setError("");
    try {
      await rpc.call("checks.run", { name });
      await list.refetch();
    } catch (e) {
      setError(
        callFailureMessage(
          e,
          `Couldn’t check ${name}. Check the connection and try again.`,
        ),
      );
    } finally {
      setRequested((s) => {
        const next = new Set(s);
        next.delete(name);
        return next;
      });
    }
  };
  return (
    <div className="infisical-settings space-y-5">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          Machine identities agents use. Only you can add, edit or remove them
          through a form in a thread you choose.
        </p>
        <OpenFormPopover action="add" label="+ Add identity" />
      </div>
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {list.isLoading ? (
        <ResourceListState state="loading" message="Loading identities…" />
      ) : list.error && !list.data ? (
        isBackendUnavailable(list.error) ? (
          <QueryProblem
            quiet
            error={list.error}
            retry={list.refetch}
            what="identities"
          />
        ) : (
          <ResourceListState
            state="error"
            message={
              backendState(list.error) === "mismatch"
                ? `Couldn’t load identities. ${MISMATCH_MESSAGE}`
                : "Couldn’t load identities"
            }
            onRetry={() => void list.refetch()}
          />
        )
      ) : list.data && list.error ? (
        // Keep the last list on screen; bb refreshes it when the plugin loads.
        <RefreshProblem
          quiet
          error={list.error}
          retry={list.refetch}
          what="identities"
        />
      ) : null}
      {!!list.data?.invalidCount && (
        <Alert variant="destructive">
          <AlertDescription>
            {list.data.invalidCount} stored identities can’t be read and are
            skipped. Repair identities.json in the plugin data folder, or remove
            it and add the identity again.
          </AlertDescription>
        </Alert>
      )}
      {list.data?.items.length === 0 && (
        <ResourceListState
          state="empty"
          message="No identities yet. Add a Universal Auth machine identity so agents can run commands with secrets from Infisical without seeing them. You’ll need its Client ID and Client Secret, the project ID, the environment and the folders."
        />
      )}
      {list.data && !list.isLoading && <Refreshing active={list.isFetching} />}
      {list.data?.items.map((i, _n, items) => {
        // Name the server only when identities use more than one.
        const site = items.some((x) => x.siteUrl !== i.siteUrl)
          ? `${siteLabel(i.siteUrl)} · `
          : "";
        const expiry = i.daysUntilExpiry;
        const checking = i.checking || requested.has(i.name);
        const stale = !!i.lastCheck?.ok && isStale(i.lastCheck.checkedAt, now);
        // While checking, the dot and pill keep the last result's colour.
        // We held the sign-in back (or Infisical was busy): a wait, not a failure.
        const paused =
          i.lastCheck?.ok === false &&
          (i.lastCheck.code === "paused" || i.lastCheck.code === "busy");
        const failed =
          (i.lastCheck?.ok === false && !paused) ||
          (expiry !== null && expiry <= 0);
        const warn =
          paused ||
          (expiry !== null && expiry <= 14) ||
          i.lastCheck?.folders.some((f) => f.keyCount === 0);
        const state = checking
          ? "Checking…"
          : paused
            ? "Paused"
            : i.lastCheck?.ok === false
              ? i.lastCheck.code === "unreachable"
                ? "Check failed"
                : i.lastCheck.code === "locked"
                  ? "Locked"
                  : i.lastCheck.field === "clientSecret"
                    ? "Sign-in failed"
                    : "Folder error"
              : expiry !== null && expiry <= 0
                ? "Expired"
                : expiry !== null && expiry <= 14
                  ? `Expires in ${expiry} days`
                  : warn
                    ? "0 keys"
                    : stale
                      ? "Stale"
                      : i.lastCheck?.ok
                        ? "OK"
                        : "Not checked";
        return (
          <ResourceRow
            className="infisical-identity-row"
            key={i.name}
            leading={
              <span
                className={
                  failed
                    ? "text-destructive"
                    : warn
                      ? "text-warning"
                      : i.lastCheck?.ok && !stale
                        ? "text-success"
                        : "text-muted-foreground"
                }
              >
                ●
              </span>
            }
            title={i.name}
            titleMeta={
              <span className="inline-flex gap-1">
                <Pill variant="secondary">{i.scopeLabel}</Pill>
                <Pill variant="secondary">
                  {i.readable ? "Readable" : "Run only"}
                </Pill>
                {i.autoInject && <Pill variant="secondary">Auto-inject</Pill>}
              </span>
            }
            description={
              <span className="block whitespace-normal break-words">
                {`${site}${i.environment} · ${i.secretPaths.join(", ")}${i.lastCheck?.ok === false ? " · " + i.lastCheck.message : ""} · `}
                {i.lastCheck?.ok ? (
                  <button
                    type="button"
                    className="underline underline-offset-2"
                    aria-label={`Show the ${keyCount(i.lastCheck)} keys of ${i.name}`}
                    onClick={() => {
                      // Jump to the keys view with only this identity.
                      setKeysScope("any");
                      setKeysFocus(i.name);
                      keysSection.current?.scrollIntoView({
                        behavior: "smooth",
                        block: "start",
                      });
                      // Keyboard focus follows the scroll.
                      keysSection.current
                        ?.querySelector<HTMLElement>("h3")
                        ?.focus();
                    }}
                  >
                    {`${keyCount(i.lastCheck)} keys ▸`}
                  </button>
                ) : i.lastCheck ? (
                  `${keyCount(i.lastCheck)} keys`
                ) : (
                  "keys not checked"
                )}
                {i.gitMatches.length
                  ? ` · git: ${i.gitMatches.join(", ")}`
                  : ""}
              </span>
            }
            trailingMeta={
              <span className="space-x-2 text-xs">
                <Pill
                  variant={failed ? "destructive" : "outline"}
                  className={warn ? "text-warning" : ""}
                >
                  <span aria-live="polite">{state}</span>
                </Pill>
                <span className="text-muted-foreground">
                  {i.expiresAt
                    ? `expires ${formatExpiryDate(i.expiresAt)}`
                    : "No expiry"}
                </span>
                <span className="block text-muted-foreground">
                  {i.lastCheck ? (
                    <time
                      dateTime={i.lastCheck.checkedAt}
                      title={new Date(i.lastCheck.checkedAt).toLocaleString()}
                    >
                      {checkAge(i.lastCheck.checkedAt, now)}
                    </time>
                  ) : (
                    "Not checked yet"
                  )}
                </span>
              </span>
            }
            actionsVisibility="always"
            actions={
              <>
                <ResourceActionButton
                  label={`Check ${i.name}`}
                  icon="Refresh"
                  disabled={checking}
                  onClick={() => void check(i.name)}
                />
                <OpenFormPopover action="update" name={i.name} label="Edit" />
                <OpenFormPopover
                  action="remove"
                  name={i.name}
                  label="Remove…"
                  controlledOpen={removing === i.name}
                  onOpenChange={(open) => setRemoving(open ? i.name : null)}
                  anchor={
                    <span>
                      <ResourceOverflowMenu
                        label={`Actions for ${i.name}`}
                        items={[
                          {
                            label: "Remove…",
                            tone: "destructive",
                            onSelect: () => setRemoving(i.name),
                          },
                          {
                            label: "Copy name",
                            onSelect: () =>
                              void experimental_copyToClipboard({
                                text: i.name,
                              })
                                .then((ok) => {
                                  if (!ok) setError("Could not copy name");
                                })
                                .catch(() => setError("Could not copy name")),
                          },
                        ]}
                      />
                    </span>
                  }
                />
              </>
            }
          />
        );
      })}
      {list.data && (
        <KeysView
          ref={keysSection}
          data={list.data}
          now={now}
          scope={keysScope}
          onScope={setKeysScope}
          focus={keysFocus}
          onFocus={setKeysFocus}
          isChecking={(name) =>
            requested.has(name) ||
            !!list.data?.items.find((i) => i.name === name)?.checking
          }
          onCheck={(name) => void check(name)}
          onCheckMany={(names) => void checkMany(names)}
        />
      )}
      <section className="space-y-2 border-t pt-4">
        <h3 className="text-sm font-medium">Recent use</h3>
        {activity.data && (
          <RefreshProblem
            quiet
            error={activity.error}
            retry={activity.refetch}
            what="recent use"
          />
        )}
        {activity.isLoading ? (
          <p role="status" className="text-xs text-muted-foreground">
            Loading recent use…
          </p>
        ) : activity.error && !activity.data ? (
          <QueryProblem
            quiet
            compact
            error={activity.error}
            retry={activity.refetch}
            what="recent use"
          />
        ) : !activity.data?.length ? (
          <p className="text-xs text-muted-foreground">No recent use</p>
        ) : (
          activity.data.map((r, n) => (
            <div
              key={n}
              className="flex flex-wrap gap-2 text-xs text-muted-foreground"
            >
              <span>{new Date(r.time).toLocaleString()}</span>
              <span>
                {r.command} {r.argv0}
              </span>
              <span>{r.identities.join(", ")}</span>
              <span>exit {r.exitCode}</span>
              {r.threadId && (
                <button
                  type="button"
                  className="underline"
                  onClick={() => navigate.toThread(r.threadId!)}
                >
                  {threads.threads.find((t) => t.id === r.threadId)
                    ?.displayTitle ?? "Open thread"}
                </button>
              )}
            </div>
          ))
        )}
      </section>
    </div>
  );
}
