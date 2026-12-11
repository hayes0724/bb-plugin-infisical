import { forwardRef, type ReactNode } from "react";
import type { PluginRpcResult } from "@get-bb/plugin-sdk/app";
import type { contract, EnvMapRow } from "../../src/contracts";
import { Button } from "../../components/ui/button";
import { Pill } from "../../components/ui/pill";
import { ToggleGroup, ToggleGroupItem } from "../../components/ui/toggle-group";
import { checkAge, isStale } from "../shared/check-age";

type List = PluginRpcResult<(typeof contract)["identities.list"]>;
const time = (iso: string) =>
  new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** What happens to one key, as short phrases for the "Goes to" column. */
function destinations(row: EnvMapRow, providers: string[] | null): ReactNode {
  // State word as an outline pill, the reason after it as plain text.
  const stateLine = (word: string, reason: string) => (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <Pill variant="outline">{word}</Pill>
      <span>{reason}</span>
    </span>
  );
  switch (row.state) {
    case "filtered":
      return stateLine("Not loaded", "outside this identity’s key filter");
    case "skipped":
      return stateLine(
        "Skipped",
        row.reason === "empty" ? "empty name" : "protected name",
      );
    case "overridden":
      return stateLine(
        "Overridden",
        `by ${row.overriddenBy?.identity ?? "another identity"} in ${row.overriddenBy?.scope ?? "this project"}`,
      );
    case "conflict":
      return stateLine("Conflict", "see below");
  }
  const parts: ReactNode[] = [];
  if (row.agents === "injected")
    parts.push(
      <span
        key="agents"
        title={providers?.length ? providers.join(", ") : undefined}
      >
        {providers
          ? `Agents · ${providers.length} ${providers.length === 1 ? "provider" : "providers"}`
          : "Agents · all providers"}
      </span>,
    );
  if (row.agents === "capped")
    parts.push(
      <span key="capped" className="text-warning">
        Not injected · over the 32-key auto-inject limit · run / get still work
      </span>,
    );
  else if (row.agents === "conflict")
    parts.push(
      <span key="agent-conflict" className="text-warning">
        Not injected · conflict
      </span>,
    );
  else
    parts.push(
      <span key="access">
        {row.access === "run/get" ? "run / get" : "run only"}
      </span>,
    );
  for (const git of row.git)
    parts.push(
      <span
        key={git.match}
        className={git.status === "omitted" ? "text-warning" : undefined}
      >
        {git.status === "omitted"
          ? `Omitted · git · ${git.match}`
          : git.status === "pending"
            ? `git · ${git.match} (waiting for the login-shell environment)`
            : `git · ${git.match}`}
      </span>,
    );
  return <span className="flex flex-wrap gap-x-3">{parts}</span>;
}

/**
 * "Keys and where they go": every key the last checks found and what run/get,
 * auto-inject and agent git do with it. Built by the server from stored
 * checks; opening it never signs in. Check again signs in only on click.
 */
export const KeysView = forwardRef<
  HTMLElement,
  {
    data: List;
    now: number;
    scope: string;
    onScope: (id: string) => void;
    focus: string | null;
    onFocus: (name: string | null) => void;
    isChecking: (name: string) => boolean;
    onCheck: (name: string) => void;
    /** Check exactly these identities (the ones shown), never all of them. */
    onCheckMany: (names: string[]) => void;
  }
>(function KeysView(
  {
    data,
    now,
    scope,
    onScope,
    focus,
    onFocus,
    isChecking,
    onCheck,
    onCheckMany,
  },
  ref,
) {
  if (!data.items.length) return null;
  const view =
    data.envMap.find((s) => s.id === scope) ??
    data.envMap.find((s) => s.id === "any") ??
    data.envMap[0];
  if (!view) return null;
  const inView = [
    ...new Set([...view.rows.map((r) => r.identity), ...view.unchecked]),
  ];
  const shown = focus && inView.includes(focus) ? [focus] : inView;
  const items = data.items.filter((i) => shown.includes(i.name));
  const rows = view.rows.filter((r) => shown.includes(r.identity));
  const unchecked = view.unchecked.filter((n) => shown.includes(n));
  // Freshness comes from the last real result the rows were built from, not
  // from a later paused one.
  const checked = items.filter(
    (i) =>
      i.keysFrom?.ok && i.keysFrom.hasKeys && !view.unchecked.includes(i.name),
  );
  const stale = checked.some((i) => isStale(i.keysFrom!.checkedAt, now));
  const checking = items.filter((i) => isChecking(i.name));
  const oldest = checked
    .map((i) => i.keysFrom!.checkedAt)
    .sort()
    .at(0);
  const age = (iso: string) => checkAge(iso, now).replace(/^checked /, "");
  const conflicts = view.conflicts.filter((c) =>
    c.identities.some((n) => shown.includes(n)),
  );
  return (
    <section
      ref={ref}
      aria-labelledby="infisical-keys-heading"
      className="space-y-3 border-t pt-4"
    >
      <h3
        id="infisical-keys-heading"
        tabIndex={-1}
        className="text-sm font-medium focus:outline-none"
      >
        Keys and where they go
      </h3>
      <div className="flex flex-wrap items-center gap-3 text-xs">
        <span className="text-muted-foreground">View as</span>
        <ToggleGroup
          type="single"
          size="sm"
          aria-label="View as"
          value={view.id}
          onValueChange={(value) => value && onScope(value)}
        >
          {data.envMap.map((s) => (
            <ToggleGroupItem key={s.id} value={s.id} aria-label={s.label}>
              {s.label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <ToggleGroup
          type="single"
          size="sm"
          aria-label="Identity"
          value={focus && inView.includes(focus) ? focus : "all"}
          onValueChange={(value) =>
            value && onFocus(value === "all" ? null : value)
          }
        >
          <ToggleGroupItem value="all" aria-label="All identities">
            All identities
          </ToggleGroupItem>
          {inView.map((name) => (
            <ToggleGroupItem key={name} value={name} aria-label={name}>
              {name}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>
      <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {stale && (
          <Pill variant="outline" className="text-warning">
            Stale
          </Pill>
        )}
        <span>
          {checked.length === 0
            ? "No successful check yet · names only, never values"
            : checked.length === 1
              ? `From the last check, ${time(oldest!)} · ${age(oldest!)} · names only, never values`
              : `From the last checks · ${checked
                  .map((i) => `${i.name} ${age(i.keysFrom!.checkedAt)}`)
                  .join(" · ")} · names only, never values`}
          {stale ? ". Keys may have changed in Infisical." : ""}
        </span>
        <Button
          type="button"
          variant="link"
          size="sm"
          className="h-auto p-0 text-xs"
          disabled={checking.length > 0}
          onClick={() =>
            shown.length === 1 ? onCheck(shown[0]) : onCheckMany(shown)
          }
        >
          {shown.length === 1
            ? `↻ Check ${shown[0]}`
            : `↻ Check ${shown.length} identities`}
        </Button>
      </p>
      {checking.length > 0 && (
        <p role="status" className="text-xs text-muted-foreground">
          {`Checking ${checking.map((i) => i.name).join(", ")}… rows below are from ${oldest ? age(oldest) : "earlier checks"} and update when the check finishes.`}
        </p>
      )}
      <table className="w-full text-left text-xs">
        <thead className="text-muted-foreground">
          <tr>
            <th className="py-1 pr-3 font-normal">Key</th>
            <th className="py-1 pr-3 font-normal">From</th>
            <th className="py-1 font-normal">Goes to</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            // Muted text, not opacity: opacity on muted text fails contrast.
            const muted = ["overridden", "filtered", "skipped"].includes(
              row.state,
            )
              ? " text-muted-foreground"
              : "";
            return (
              <tr
                key={`${row.identity}\0${row.original}`}
                className="border-t align-top"
              >
                <td className={`py-1.5 pr-3${muted}`}>
                  <code className="font-mono">{row.key}</code>
                  {row.original !== row.key && (
                    <span className="block text-muted-foreground">{`from ${row.original}`}</span>
                  )}
                </td>
                <td className={`py-1.5 pr-3${muted}`}>
                  <span className="block">{row.identity}</span>
                  <span className="block font-mono text-muted-foreground">
                    {row.folder}
                  </span>
                  {row.importedFrom && (
                    <span className="block text-muted-foreground">{`imported from ${row.importedFrom.environment}:${row.importedFrom.path || "/"}`}</span>
                  )}
                </td>
                <td className="py-1.5">{destinations(row, data.providers)}</td>
              </tr>
            );
          })}
          {unchecked.map((name) => {
            const i = data.items.find((x) => x.name === name);
            return (
              <tr key={`unchecked\0${name}`} className="border-t align-top">
                <td className="py-1.5 pr-3 text-muted-foreground">—</td>
                <td className="py-1.5 pr-3">
                  <span className="block">{name}</span>
                  <span className="block font-mono text-muted-foreground">
                    {i?.secretPaths.join(", ")}
                  </span>
                </td>
                <td className="py-1.5">
                  <span className="mr-2">
                    {!i?.keysFrom
                      ? "Never checked. Check this identity to see its keys."
                      : i.keysFrom.ok
                        ? `Signed in OK when saved, ${age(i.keysFrom.checkedAt)}. Check it to list its keys.`
                        : "The last check failed. Check it again to see its keys."}
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={isChecking(name)}
                    aria-label={`Check ${name}`}
                    onClick={() => onCheck(name)}
                  >
                    Check
                  </Button>
                </td>
              </tr>
            );
          })}
          {!rows.length && !unchecked.length && (
            <tr>
              <td colSpan={3} className="py-2 text-muted-foreground">
                The last checks found no keys here.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {conflicts.map((c) => (
        <p
          key={`${c.affects}\0${c.key}`}
          role="alert"
          className="text-xs text-destructive"
        >
          {c.affects === "agents"
            ? `Conflict: ${c.key} is loaded by both ${c.identities.join(" and ")}. Auto-inject adds no keys to agent threads in this project until one key is renamed in Infisical or auto-inject is turned off for one of them.`
            : `Conflict: ${c.key} is loaded by both ${c.identities.join(" and ")}. run and get fail in this project until one key is renamed in Infisical or --identity is used.`}
        </p>
      ))}
      {view.gitWarnings.map((w) => (
        <p key={w} className="text-xs text-warning">
          {w}
        </p>
      ))}
      {!items.some((i) => i.autoInject) && (
        <p className="text-xs text-muted-foreground">
          Auto-inject is off for these identities, so no key reaches agent
          threads automatically. Agents use{" "}
          <code className="font-mono">bb infisical run</code>.
        </p>
      )}
    </section>
  );
});
