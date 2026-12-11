import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "../../components/ui/select";
import {
  Collapsible,
  CollapsibleTrigger,
  CollapsibleContent,
} from "../../components/ui/collapsible";
import { useEffect, useRef, useState } from "react";
import {
  useRpc,
  UrlLink,
  type PluginPendingInteractionProps,
} from "@get-bb/plugin-sdk/app";
import { contract, type Check } from "../../src/contracts";
import {
  identitySchema,
  secretInMetadata,
  keyLabel,
  normalizeSiteUrl,
  siteUrlValid,
  SITE_SECRET_MESSAGE,
  SITE_URL_INVALID_MESSAGE,
  type Identity,
} from "../../src/identity-rules";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Switch } from "../../components/ui/switch";
import { Label } from "../../components/ui/label";
import { Alert, AlertDescription } from "../../components/ui/alert";
import { Field } from "./Field";
import { SecretField } from "./SecretField";
import { ExpiryField } from "./ExpiryField";
import { ScopeField } from "./ScopeField";
import { FolderList } from "./FolderList";
import { GitMappings } from "./GitMappings";
import { KeysFilter } from "./KeysFilter";
import { formFailureMessage } from "../shared/backend";
/** After this long, say the check is still running (Infisical allows 10 s). */
export const SLOW_CHECK_MS = 5000;
export type FormPayload = {
  action: "add" | "update" | "remove";
  defaults: Identity;
  projects: { id: string; name: string }[];
  existingNames?: string[];
  firstIdentity?: boolean;
  currentProjectId?: string;
  error?: string;
  errors?: { field: string; message: string }[];
  scopeLabel?: string;
  lastKeyCount?: number | null;
};
export function IdentityForm({
  interaction,
  submit,
  cancel,
}: PluginPendingInteractionProps) {
  const p = interaction.payload as unknown as FormPayload;
  // Secret is always initialized empty, even if an erroneous payload supplies one.
  const [draft, setDraft] = useState<Identity>({
    ...p.defaults,
    clientSecret: "",
  });
  const [errors, setErrors] = useState<Record<string, string>>(
    Object.fromEntries((p.errors ?? []).map((e) => [e.field, e.message])),
  );
  const [busy, setBusy] = useState(false),
    // Submitting a save: too late to cancel without racing it.
    [saving, setSaving] = useState(false),
    [status, setStatus] = useState("Not checked yet");
  const [check, setCheck] = useState<Check>();
  const [discovery, setDiscovery] = useState<NonNullable<Check["discovery"]>>(
    [],
  );
  const checked = useRef(""),
    form = useRef<HTMLFormElement>(null);
  const rpc = useRpc<typeof contract>();
  const editing = p.action === "update";
  useEffect(() => {
    const field = form.current?.querySelector<HTMLInputElement>(
      "input:not([readonly])",
    );
    const empty = Array.from(
      form.current?.querySelectorAll<HTMLInputElement>(
        "input:not([readonly])",
      ) ?? [],
    ).find((i) => i.value === "");
    (empty ?? field)?.focus();
  }, []);
  const change = <K extends keyof Identity>(key: K, value: Identity[K]) => {
    setDraft((d) => ({
      ...d,
      [key]: value,
      ...(key === "readable" && value === false ? { autoInject: false } : {}),
    }));
    setCheck(undefined);
    if (
      ["siteUrl", "clientId", "clientSecret", "infisicalProjectId"].includes(
        key,
      )
    )
      setDiscovery([]);
    checked.current = "";
  };
  function validate(only?: string) {
    const next: Record<string, string> = {};
    const parsed = identitySchema.safeParse({
      ...draft,
      clientSecret:
        editing && draft.clientSecret === ""
          ? "placeholder-for-stored-secret"
          : draft.clientSecret,
    });
    if (!parsed.success)
      for (const issue of parsed.error.issues) {
        const field = String(issue.path[0] ?? "clientSecret");
        next[field] =
          field === "name"
            ? "Use lowercase letters, digits and dashes only."
            : field === "secretPaths"
              ? "Folders must start with /, have no duplicates and must not overlap."
              : field === "siteUrl"
                ? SITE_URL_INVALID_MESSAGE
                : field === "gitMappings"
                ? "Use host/owner, e.g. github.com/owner."
                : field === "clientSecret"
                  ? "Client Secret must be at least 16 characters and must not appear in another field."
                  : "This field is required.";
      }
    if (!editing && p.existingNames?.includes(draft.name))
      next.name = `An identity called ${draft.name} already exists.`;
    // The stored secret stays with its site; a new site needs it typed again.
    if (
      editing &&
      draft.clientSecret === "" &&
      normalizeSiteUrl(draft.siteUrl) !== p.defaults.siteUrl
    )
      next.clientSecret = SITE_SECRET_MESSAGE;
    if (secretInMetadata(draft))
      next.clientSecret =
        "This secret appears in another field. Check you pasted it in the right place.";
    if (only)
      setErrors((previous) => {
        const updated = { ...previous };
        delete updated[only];
        if (next[only]) updated[only] = next[only];
        return updated;
      });
    else setErrors(next);
    return next;
  }
  async function perform(save: boolean) {
    if (busy) return;
    const invalid = validate();
    if (Object.keys(invalid).length) {
      setStatus(`${Object.keys(invalid).length} fields need attention`);
      form.current
        ?.querySelector<HTMLElement>(`[id="${Object.keys(invalid)[0]}"]`)
        ?.focus();
      return;
    }
    setBusy(true);
    let slow: ReturnType<typeof setTimeout> | undefined;
    try {
      const { keys, ...rest } = draft;
      const submission = { ...rest, ...(keys !== undefined ? { keys } : {}) };
      const fingerprint = JSON.stringify(submission);
      let result = check;
      if (checked.current !== fingerprint || !result?.ok) {
        setStatus("Checking sign-in and folders…");
        slow = setTimeout(
          () => setStatus("Still checking… Infisical can take up to 10 s."),
          SLOW_CHECK_MS,
        );
        result = await rpc.call("identity.check", {
          draft: submission,
          ...(editing ? { existingName: p.defaults.name } : {}),
          // Save needs sign-in and folder access only; pickers need discovery.
          discover: !save,
        });
        clearTimeout(slow);
        setCheck(result);
        if (result.ok) {
          checked.current = fingerprint;
          if (result.discovery) setDiscovery(result.discovery);
        }
      }
      if (!result.ok) {
        setStatus(result.message);
        if (result.field) setErrors({ [result.field]: result.message });
        return;
      }
      setStatus(
        `Checked ${new Date(result.checkedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`,
      );
      if (save) {
        setStatus("Saving…");
        setSaving(true);
        await submit(submission);
      }
    } catch (error) {
      setStatus(
        formFailureMessage(
          error,
          "Could not complete the request. Check the connection and try again.",
        ),
      );
    } finally {
      clearTimeout(slow);
      setSaving(false);
      setBusy(false);
    }
  }
  const names = check?.folders.flatMap((f) => f.keyNames ?? []) ?? [];
  const input = (
    key: "name" | "siteUrl" | "clientId" | "infisicalProjectId" | "environment",
    label: string,
    hint?: string,
  ) => (
    <Field key={key} id={key} label={label} hint={hint} error={errors[key]}>
      <Input
        id={key}
        name={key}
        value={draft[key]}
        autoFocus={!editing && key === "name"}
        readOnly={editing && key === "name"}
        onChange={(e) => change(key, e.target.value)}
        aria-invalid={!!errors[key]}
        aria-describedby={
          [hint ? `${key}-hint` : "", errors[key] ? `${key}-error` : ""]
            .filter(Boolean)
            .join(" ") || undefined
        }
        className="font-mono"
      />
      {key === "environment" && discovery.length > 0 && (
        <Select
          value={draft.environment}
          onValueChange={(value) => change("environment", value)}
        >
          <SelectTrigger aria-label="Choose environment">
            <SelectValue placeholder="Choose environment" />
          </SelectTrigger>
          <SelectContent>
            {discovery.map((env) => (
              <SelectItem key={env.slug} value={env.slug}>
                {env.name} ({env.slug})
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
    </Field>
  );
  return (
    <form
      ref={form}
      className="infisical-form space-y-5 text-sm"
      onSubmit={(e) => e.preventDefault()}
      onBlur={(e) => {
        const name = e.target instanceof HTMLInputElement ? e.target.name : "";
        if (name) validate(name);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          void perform(true);
        } else if (
          e.key === "Enter" &&
          (e.target as HTMLElement).tagName === "INPUT"
        )
          e.preventDefault();
      }}
    >
      <p className="text-xs text-muted-foreground">
        Only you can submit this form. The Client Secret is stored on this bb
        server only and is never shown again.
      </p>
      {p.error && (
        <Alert variant="destructive">
          <AlertDescription>{p.error}</AlertDescription>
        </Alert>
      )}
      <Collapsible defaultOpen={!editing && p.firstIdentity}>
        <CollapsibleTrigger asChild>
          <Button type="button" variant="ghost">
            Before you start
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <ol className="my-2 list-decimal space-y-2 pl-5">
            <li>
              Switch to the right Infisical organization. Organization → Access
              Control → Identities → Create identity; org role No Access.
            </li>
            <li>
              Add Universal Auth: Access Token TTL 3600, Max TTL 3600, Num Uses
              0. Trusted IPs need an Infisical license; leave the defaults.
            </li>
            <li>
              Client Secrets → Create. Match its TTL to the expiry below: TTL 0
              means Never; TTL 7776000 means 90 days. Copy the secret once, and
              copy the Client ID from the Universal Auth panel, not the Identity
              ID.
            </li>
            <li>
              Create or open your Secrets Management project and folders. In the
              project → Access Control → Machine Identities, add the identity
              with role Viewer or the narrowest folder-read role. Type secret
              values only in Infisical. Project Settings → copy the Project ID.
            </li>
          </ol>
          {siteUrlValid(draft.siteUrl) && (
            <UrlLink href={draft.siteUrl}>Open Infisical</UrlLink>
          )}
        </CollapsibleContent>
      </Collapsible>
      <fieldset disabled={busy} className="space-y-5">
        <section className="space-y-3 border-t pt-4">
          <h3 className="font-medium">Name and scope</h3>
          {input(
            "name",
            "Identity name",
            editing
              ? "To rename, remove this identity and add it again."
              : "Lowercase letters, digits and dashes. Agents use it in --identity, and it appears in errors.",
          )}
          <ScopeField
            value={draft.scope}
            onChange={(v) => change("scope", v)}
            projects={p.projects}
            currentProjectId={p.currentProjectId}
          />
        </section>
        <section className="space-y-3 border-t pt-4">
          <h3 className="font-medium">Universal Auth credentials</h3>
          <p className="text-xs text-muted-foreground">
            From the identity’s Universal Auth page in Infisical.
          </p>
          {input(
            "siteUrl",
            "Infisical site URL",
            editing
              ? "The Infisical server this identity signs in to. Changing it needs the Client Secret again."
              : "The Infisical server this identity signs in to, e.g. https://app.infisical.com.",
          )}
          {input(
            "clientId",
            "Client ID",
            "Copy from the Universal Auth panel, not the Identity ID shown at the top.",
          )}
          <SecretField
            value={draft.clientSecret}
            onChange={(v) => change("clientSecret", v)}
            editing={editing}
            error={errors.clientSecret}
            reopened={!!p.error}
          />
          <ExpiryField
            value={draft.clientSecretExpiresAt}
            onChange={(v) => change("clientSecretExpiresAt", v)}
          />
        </section>
        <section className="space-y-3 border-t pt-4">
          <h3 className="font-medium">Where the secrets are</h3>
          {input(
            "infisicalProjectId",
            "Infisical project ID",
            "Project → Settings → Copy project ID.",
          )}
          {input(
            "environment",
            "Environment slug",
            "Project → Settings → Environments, the slug column.",
          )}
          <FolderList
            value={draft.secretPaths}
            onChange={(v) => change("secretPaths", v)}
            check={check}
            choices={
              discovery.find((env) => env.slug === draft.environment)
                ?.folders ?? []
            }
            error={errors.secretPaths}
          />
        </section>
        <section className="space-y-3 border-t pt-4">
          <h3 className="font-medium">What agents may do</h3>
          <p className="text-xs text-muted-foreground">
            Agents can always run commands with these secrets (bb infisical run)
            and use them as git passwords. Values are masked in output.
          </p>
          <div className="flex items-center gap-2">
            <Switch
              id="readable"
              checked={draft.readable}
              onCheckedChange={(v) => change("readable", v)}
            />
            <Label htmlFor="readable">Agents can read values</Label>
          </div>
          <p className="text-xs text-muted-foreground">
            Allows bb infisical get NAME, which prints a value to the agent.
            Turn off for work identities.
          </p>
          <div
            className="flex items-center gap-2"
            title={
              !draft.readable ? "Needs 'Agents can read values'." : undefined
            }
          >
            <Switch
              id="autoInject"
              checked={draft.autoInject}
              disabled={!draft.readable}
              onCheckedChange={(v) => change("autoInject", v)}
            />
            <Label htmlFor="autoInject">
              Add to every agent session automatically
            </Label>
          </div>
          <p className="text-xs text-muted-foreground">
            Converts secret names to UPPER_SNAKE and puts up to 32 keys into
            every agent in scope. Values appear in plain text in the session’s
            environment event.
          </p>
          {!draft.readable && (
            <p className="text-xs text-muted-foreground">
              Turned off: needs 'Agents can read values'.
            </p>
          )}
        </section>
        <KeysFilter
          value={draft.keys}
          onChange={(v) => change("keys", v)}
          names={names}
        />
        <GitMappings
          value={draft.gitMappings}
          onChange={(v) => change("gitMappings", v)}
          names={names}
        />
        {errors.gitMappings && (
          <p role="alert" className="text-destructive">
            {errors.gitMappings}
          </p>
        )}
      </fieldset>
      {check && (
        <Alert role="status" variant={check.ok ? "default" : "destructive"}>
          <AlertDescription>
            {check.message}
            {check.folders.map((f) => (
              <p key={f.path}>
                {f.path}: {f.keyCount} keys
                {f.keyNames?.length
                  ? `: ${f.keyNames.map(keyLabel).join(", ")}`
                  : ""}
              </p>
            ))}
            {check.warnings.map((w) => (
              <p key={w}>{w}</p>
            ))}
          </AlertDescription>
        </Alert>
      )}
      <footer className="infisical-footer sticky bottom-0 flex flex-wrap items-center gap-2 border-t bg-background py-3">
        <span role="status" className="mr-auto text-xs text-muted-foreground">
          {status}
        </span>
        {/* Cancel stays available while a slow check runs, not while saving. */}
        <Button
          type="button"
          variant="ghost"
          disabled={saving}
          onClick={() => void cancel()}
        >
          Cancel
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={() => void perform(false)}
        >
          Test connection
        </Button>
        <Button
          type="button"
          disabled={busy}
          onClick={() => void perform(true)}
        >
          {busy ? "Working…" : editing ? "Save changes" : "Save identity"}
        </Button>
        <span className="text-xs text-muted-foreground">⌘/Ctrl+Enter</span>
      </footer>
    </form>
  );
}
