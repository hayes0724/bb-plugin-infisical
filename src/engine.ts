import { daysUntilExpiry, expiryDay } from "./expiry";
import { envName } from "./identity-rules";
export { envName } from "./identity-rules";
import { z } from "zod";
import {
  mkdir,
  readFile,
  open,
  rename,
  unlink,
  appendFile,
} from "node:fs/promises";
import { join, basename } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { constants } from "node:os";
import { experimental_spawnHostProcess as spawn } from "@get-bb/plugin-sdk/process";
export { identitySchema } from "./identity-rules";
import { identitySchema, type Identity } from "./identity-rules";
export type { Identity } from "./identity-rules";
export type Row = { identity: Identity; secrets: Record<string, string> };
export const days = (i: Identity) => daysUntilExpiry(i.clientSecretExpiresAt);
/** Atomic owner-only JSON write: 0700 directory, 0600 file, temp + fsync + rename. */
export async function writePrivateJson(
  dir: string,
  file: string,
  data: unknown,
) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `.${basename(file, ".json")}-${randomUUID()}`);
  try {
    const f = await open(temp, "wx", 0o600);
    try {
      await f.writeFile(JSON.stringify(data));
      await f.sync();
    } finally {
      await f.close();
    }
    await rename(temp, join(dir, file));
  } finally {
    await unlink(temp).catch(() => {});
  }
}
export class Store {
  invalidIdentityCount = 0;
  /** Identities stored before each one had its own site URL. */
  migratedCount = 0;
  constructor(readonly dir: string) {}
  /** `defaultSiteUrl` fills in the site of identities saved without one. */
  async load(defaultSiteUrl?: string): Promise<Identity[]> {
    this.invalidIdentityCount = 0;
    this.migratedCount = 0;
    try {
      const records = z
        .array(z.unknown())
        .parse(
          JSON.parse(await readFile(join(this.dir, "identities.json"), "utf8")),
        );
      const identities: Identity[] = [];
      for (const record of records) {
        let migrated =
          record &&
          typeof record === "object" &&
          !("secretPaths" in record) &&
          "secretPath" in record &&
          typeof record.secretPath === "string"
            ? { ...record, secretPaths: [record.secretPath] }
            : record;
        const needsSite =
          !!defaultSiteUrl &&
          !!migrated &&
          typeof migrated === "object" &&
          !("siteUrl" in migrated);
        if (needsSite)
          migrated = { ...(migrated as object), siteUrl: defaultSiteUrl };
        const parsed = identitySchema.safeParse(migrated);
        if (parsed.success) {
          identities.push(parsed.data);
          if (needsSite) this.migratedCount++;
        } else this.invalidIdentityCount++;
      }
      return identities;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw Error(
        "Identity storage invalid; ask the user to repair identities.json",
      );
    }
  }
  async save(items: Identity[]) {
    const parsed = z.array(identitySchema).safeParse(items);
    if (!parsed.success)
      throw Error(
        "Invalid identity: Client Secret must be at least 16 characters and must not appear in identity metadata; check fields; secretPaths requires at least one absolute folder, with no duplicates or overlaps; autoInject requires readable",
      );
    if (new Set(items.map((i) => i.name)).size !== items.length)
      throw Error("Identity names must be unique");
    await writePrivateJson(this.dir, "identities.json", parsed.data);
  }
  async audit(event: {
    command: string;
    identities: string[];
    argv0?: string;
    exitCode: number;
    threadId?: string;
    projectId?: string;
  }) {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await appendFile(
      join(this.dir, "run-log.jsonl"),
      JSON.stringify({
        time: new Date().toISOString(),
        threadId: event.threadId,
        projectId: event.projectId,
        command: event.command,
        identities: event.identities,
        argv0: event.argv0 ? basename(event.argv0) : undefined,
        exitCode: event.exitCode,
      }) + "\n",
      { mode: 0o600 },
    );
  }
}
export function applicable(
  items: Identity[],
  projectId?: string | null,
  names?: string[],
) {
  const rows = items.filter(
    (i) => i.scope.kind === "global" || i.scope.projectId === projectId,
  );
  for (const name of names ?? [])
    if (!rows.some((i) => i.name === name))
      throw Error(
        `Identity ${name} does not apply; run bb infisical identity list`,
      );
  return rows
    .filter((i) => !names?.length || names.includes(i.name))
    .sort(
      (a, b) =>
        Number(a.scope.kind === "project") - Number(b.scope.kind === "project"),
    );
}
/** Where one fetched key came from: its real folder, or a direct import. */
export type KeySource = {
  name: string;
  folder: string;
  importedFrom?: { environment: string; path: string };
};
export type KeyState = "loaded" | "filtered" | "protected" | "empty";
/** One key of a saved-configuration check. Names only, never values. */
export type KeyDetail = KeySource & { alias: string; state: KeyState };
/**
 * Label each fetched key the way Client.secrets and merge() treat it: outside
 * the identity's key filter, skipped (empty or protected name), or loaded.
 * `hide` drops names that must not be shown (e.g. containing the secret).
 */
export function describeKeys(
  i: Identity,
  sources: KeySource[],
  hide: (name: string) => boolean = () => false,
): KeyDetail[] {
  return sources
    .filter((s) => !hide(s.name))
    .map((s) => {
      const alias = envName(s.name);
      const state: KeyState =
        i.keys && !i.keys.some((k) => envName(k) === alias)
          ? "filtered"
          : validKey(s.name)
            ? "loaded"
            : /[A-Z0-9]/.test(alias)
              ? "protected"
              : "empty";
      return { ...s, alias, state };
    });
}
export function validKey(original: string) {
  const k = envName(original);
  return (
    /[A-Z0-9]/.test(k) &&
    !/^(PATH|HOME|SHELL|NODE_OPTIONS)$|^(LD_|DYLD_)/.test(k)
  );
}
// Keep folder provenance off the wire and out of serialized secret objects.
const provenance = new WeakMap<
  Record<string, string>,
  Record<string, string>
>();
export function merge(rows: Row[]) {
  const values: Record<string, string> = Object.create(null),
    owners: Record<string, Identity> = Object.create(null),
    originals: Record<string, string> = Object.create(null),
    locations: Record<string, string> = Object.create(null),
    warnings: string[] = [];
  for (const row of [...rows].sort(
    (a, b) =>
      Number(a.identity.scope.kind === "project") -
      Number(b.identity.scope.kind === "project"),
  )) {
    for (const [original, v] of Object.entries(row.secrets)) {
      const k = envName(original);
      const folder =
        provenance.get(row.secrets)?.[original] ??
        row.identity.secretPaths.join(", ");
      if (!validKey(original)) {
        warnings.push(
          `identity ${row.identity.name}: skipped ${original}: invalid or protected environment name (${k})`,
        );
        continue;
      }
      if (owners[k]?.scope.kind === row.identity.scope.kind)
        throw Error(
          `Key ${originals[k]} in identity ${owners[k].name} folder ${locations[k]} and ${original} in identity ${row.identity.name} folder ${folder} conflicts in identities after conversion to ${k}; select --identity or rename one key in Infisical`,
        );
      values[k] = v;
      owners[k] = row.identity;
      originals[k] = original;
      locations[k] = folder;
    }
  }
  return { values, owners, originals, warnings };
}
export function getValue(m: ReturnType<typeof merge>, requested: string) {
  const key = envName(requested);
  if (!m.owners[key])
    throw Error(`Missing key ${key}; ask the user to check the identity folder`);
  if (!m.owners[key].readable)
    throw Error(
      `identity ${m.owners[key].name} is run-only; use bb infisical run`,
    );
  return m.values[key];
}
export function maskFor(
  values: Record<string, string>,
  extra: [string, string][] = [],
  credentials: [string, string][] = [],
) {
  const variants = new Map<string, string>(),
    warnings: string[] = [];
  const entries = [
    ...[...Object.entries(values), ...extra].map(([key, value]) => ({
      key: envName(key),
      value,
      minimum: 4,
    })),
    ...credentials.map(([key, value]) => ({
      key: envName(key),
      value,
      minimum: 1,
    })),
  ];
  for (const { key, value: v, minimum } of entries) {
    if (v.length < minimum) {
      warnings.push(`Key ${key}: value under 4 characters cannot be masked`);
      continue;
    }
    const all = [
      v,
      v.trim(),
      envName(v),
      ...v.split(/\r?\n/).map((s) => s.trim()),
      JSON.stringify(v).slice(1, -1),
      encodeURIComponent(v),
      Buffer.from(v).toString("hex"),
    ];
    for (let o = 0; o < 3; o++) {
      const b = Buffer.from(v).subarray(o);
      for (const enc of ["base64", "base64url"] as const) {
        const raw = b.toString(enc);
        all.push(
          raw,
          raw.replace(/=+$/, ""),
          raw.replace(/=+$/, "").slice(0, Math.floor(b.length / 3) * 4),
        );
      }
    }
    for (const s of all)
      if (s.length >= minimum && !variants.has(s)) variants.set(s, key);
  }
  const escaped = [...variants.keys()]
    .sort((a, b) => b.length - a.length)
    .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  // A key can itself contain a value; never copy that value into a mask label.
  for (const [variant, key] of variants)
    if (
      [...variants.keys()].some(
        (value) =>
          value.length >= 4 &&
          (key.includes(value) || key.includes(envName(value))),
      )
    )
      variants.set(variant, "REDACTED");
  const re = escaped.length ? new RegExp(escaped.join("|"), "g") : null;
  const mask = (s: string) =>
    re ? s.replace(re, (s) => `[infisical:${variants.get(s)}]`) : s;
  mask.warnings = warnings;
  const edge = (text: string, head: boolean) => {
    let best = "",
      key = "";
    for (const [v, k] of variants) {
      for (let n = Math.min(v.length - 1, text.length); n > best.length; n--) {
        const fragment = head ? v.slice(0, n) : v.slice(-n);
        if (head ? text.endsWith(fragment) : text.startsWith(fragment)) {
          best = fragment;
          key = k;
          break;
        }
      }
    }
    return best
      ? head
        ? mask(text.slice(0, -best.length)) + `[infisical:${key}]`
        : `[infisical:${key}]` + mask(text.slice(best.length))
      : mask(text);
  };
  mask.head = (text: string) => edge(text, true);
  mask.tail = (text: string) => edge(text, false);
  return mask;
}
export type SignInRefusal =
  "invalid" | "locked" | "expired" | "usage_limit" | "busy";
/**
 * Classify a failed Universal Auth login by Infisical's fixed error messages
 * (identity-ua-service.ts; they carry no secret data). Unknown text → null.
 */
export function signInRefusal(
  status: number,
  message: unknown,
): SignInRefusal | null {
  const text = typeof message === "string" ? message : "";
  if (status === 429 && /acquire lock/i.test(text)) return "busy";
  if (status !== 401) return null;
  if (/temporarily locked/i.test(text)) return "locked";
  if (/expired client secret/i.test(text)) return "expired";
  if (/usage limit/i.test(text)) return "usage_limit";
  if (/invalid credentials/i.test(text)) return "invalid";
  return null;
}
/** Why sign-ins for an identity are paused, and until when. */
export type SignInPause = {
  /** locked: Infisical's lock; rejected: this secret was refused; recent: any
   * 401 for this Client ID just now; busy: a 429 for this Client ID. */
  reason: "locked" | "rejected" | "recent" | "busy";
  until: number;
};
/** Infisical locks for 300 s after 3 failures, each within 30 s of the last. */
export const PAUSE_MS = {
  locked: 300_000,
  rejected: 300_000,
  // Longer than the 30 s failure window: this plugin can't cause 3 in a row.
  recent: 35_000,
  busy: 60_000,
} as const;
/**
 * Refused sign-ins, shared by every Client for one Infisical site (Settings
 * checks, form drafts, run/get/list, auto-inject, doctor), so no path can
 * retry its way into a lockout.
 */
export class SignInPauses {
  private entries = new Map<string, SignInPause>();
  // One sign-in per Client ID at a time, across every Client and identity
  // name: callers that start together can't add up to 3 refusals.
  private turns = new Map<string, Promise<void>>();
  get size() {
    return this.entries.size;
  }
  /** Run `fn` after any sign-in already in progress for this Client ID. */
  async exclusive<T>(clientId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.turns.get(clientId) ?? Promise.resolve();
    let done!: () => void;
    const mine = new Promise<void>((r) => (done = r));
    const tail = previous.then(() => mine);
    this.turns.set(clientId, tail);
    try {
      await previous;
      return await fn();
    } finally {
      done();
      if (this.turns.get(clientId) === tail) this.turns.delete(clientId);
    }
  }
  private static key(i: Pick<Identity, "clientId" | "clientSecret">) {
    return `${i.clientId}\0${createHash("sha256").update(i.clientSecret).digest("hex")}`;
  }
  /** The longest active pause for this Client ID and secret, if any. */
  get(i: Pick<Identity, "clientId" | "clientSecret">, now = Date.now()) {
    let found: SignInPause | undefined;
    for (const key of [i.clientId, SignInPauses.key(i)]) {
      const pause = this.entries.get(key);
      if (!pause) continue;
      if (pause.until <= now) {
        this.entries.delete(key);
        continue;
      }
      // A lock outranks everything; otherwise the longest wait wins.
      if (
        !found ||
        (pause.reason === "locked" && found.reason !== "locked") ||
        (found.reason !== "locked" && pause.until > found.until)
      )
        found = pause;
    }
    return found;
  }
  record(
    i: Pick<Identity, "clientId" | "clientSecret">,
    status: number,
    refusal: SignInRefusal | null,
    now = Date.now(),
  ) {
    const set = (key: string, reason: SignInPause["reason"]) => {
      const until = now + PAUSE_MS[reason];
      const previous = this.entries.get(key);
      if (!previous || previous.until < until || reason === "locked")
        this.entries.set(key, { reason, until });
    };
    if (status === 429) set(i.clientId, "busy");
    else if (refusal === "locked") set(i.clientId, "locked");
    else if (status === 401) {
      set(SignInPauses.key(i), "rejected");
      set(i.clientId, "recent");
    }
  }
  /** A successful sign-in ends the Client ID pauses (not other refused secrets). */
  succeeded(i: Pick<Identity, "clientId">) {
    this.entries.delete(i.clientId);
  }
}
const pausesBySite = new Map<string, SignInPauses>();
/** Tests only: forget every pause (they are process-wide by design). */
export function clearSignInPauses() {
  pausesBySite.clear();
}
/** One pause book per Infisical site for the whole plugin process. */
export function signInPauses(siteUrl: string) {
  const site = siteUrl.replace(/\/+$/, "");
  let book = pausesBySite.get(site);
  if (!book) pausesBySite.set(site, (book = new SignInPauses()));
  return book;
}
/** "35 s", "4 min": the time left on a pause, rounded up. */
export function waitLabel(ms: number) {
  const seconds = Math.max(1, Math.ceil(ms / 1000));
  return seconds < 90 ? `${seconds} s` : `${Math.ceil(seconds / 60)} min`;
}
/** Thrown instead of signing in while a pause is active. */
export class SignInPausedError extends Error {
  constructor(
    readonly identity: string,
    readonly pause: SignInPause,
  ) {
    super(
      `identity ${identity}: sign-in paused for ${waitLabel(pause.until - Date.now())} because Infisical ${
        pause.reason === "locked"
          ? "has temporarily locked it after failed sign-ins"
          : pause.reason === "busy"
            ? "is busy recording failed sign-ins"
            : "refused its Client Secret"
      }; retrying could lock it. Ask the user to run bb infisical identity update ${identity} if the secret changed`,
    );
  }
}
/**
 * Talks to every Infisical site: each identity carries its own siteUrl, and
 * tokens, caches and sign-in pauses follow it.
 */
export class Client {
  private generation = 0;
  private masker?: { signature: string; value: ReturnType<typeof maskFor> };
  mask(rows: Row[]) {
    const entries = rows.flatMap((r) => Object.entries(r.secrets));
    const credentials: [string, string][] = rows.map((r) => [
      `client-${r.identity.name}`,
      r.identity.clientSecret,
    ]);
    for (const [name, token] of this.tokens)
      credentials.push([`token-${name}`, token.value]);
    const signature = createHash("sha256")
      .update(
        JSON.stringify([
          rows.flatMap((r) =>
            r.identity.secretPaths.map(
              (path) => this.cache.get(this.cacheKey(r.identity, path))?.etag,
            ),
          ),
          entries,
          credentials,
        ]),
      )
      .digest("hex");
    if (this.masker?.signature !== signature)
      this.masker = { signature, value: maskFor({}, entries, credentials) };
    return this.masker.value;
  }
  redact(text: string, identities: Identity[], failures: Error[] = []) {
    const entries: [string, string][] = [
      ...[...this.cache.values()].flatMap((c) => Object.entries(c.body)),
      ...failures.flatMap((error) => this.conflictValues.get(error) ?? []),
    ];
    const credentials: [string, string][] = identities.map((i) => [
      `client-${i.name}`,
      i.clientSecret,
    ]);
    for (const [name, token] of this.tokens)
      credentials.push([`token-${name}`, token.value]);
    return maskFor({}, entries, credentials)(text);
  }

  private tokens = new Map<string, { value: string; until: number }>();
  private flights = new Map<string, Promise<string>>();
  // Failed folder responses must mask diagnostics without becoming usable cache entries.
  private conflictValues = new WeakMap<Error, [string, string][]>();
  private cache = new Map<
    string,
    {
      etag: string | null;
      body: Record<string, string>;
      folders: Record<string, string>;
      imports: Record<string, { environment: string; path: string }>;
    }
  >();
  constructor(readonly timeout = 10000) {}
  /** The sign-in pause book of the identity's site. */
  pauses(i: Pick<Identity, "siteUrl">) {
    return signInPauses(i.siteUrl);
  }
  private cacheKey(i: Identity, path: string) {
    return JSON.stringify([
      i.name,
      i.siteUrl,
      i.infisicalProjectId,
      i.environment,
      path,
      i.keys,
    ]);
  }
  clear(name?: string) {
    this.generation++;
    if (name) this.flights.delete(name);
    else this.flights.clear();
    this.masker = undefined;
    if (name) {
      this.tokens.delete(name);
      for (const key of this.cache.keys())
        if (JSON.parse(key)[0] === name) this.cache.delete(key);
    } else {
      this.tokens.clear();
      this.cache.clear();
    }
  }
  private async fetch(site: string, path: string, options: RequestInit = {}) {
    try {
      return await fetch(site.replace(/\/+$/, "") + path, {
        ...options,
        signal: AbortSignal.timeout(this.timeout),
      });
    } catch {
      throw Error(`Infisical unreachable at ${site}; check connectivity`);
    }
  }
  /** One unauthenticated request: reachability and API version, no sign-in. */
  async probe(site: string) {
    const response = await this.fetch(site, "/api/v4/secrets");
    if (response.status === 404)
      throw Error(
        "server too old (needs ≥ v0.150.0); ask the user to upgrade Infisical",
      );
    if (response.status >= 500)
      throw Error("Infisical service unavailable; check server health");
    return `reachability OK; TLS ${site.startsWith("https:") ? "OK" : "local HTTP"}; v4 route present (folder authorization checked per identity)`;
  }
  private login(i: Identity): Promise<string> {
    const cached = this.tokens.get(i.name);
    if (cached && cached.until > Date.now())
      return Promise.resolve(cached.value);
    const existing = this.flights.get(i.name);
    if (existing) return existing;
    const pauses = this.pauses(i);
    const pause = pauses.get(i);
    if (pause) return Promise.reject(new SignInPausedError(i.name, pause));
    const generation = this.generation;
    const promise = pauses.exclusive(i.clientId, async () => {
      // Another caller may have just been refused while this one waited.
      const waited = pauses.get(i);
      if (waited) throw new SignInPausedError(i.name, waited);
      const r = await this.fetch(i.siteUrl, "/api/v1/auth/universal-auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          clientId: i.clientId,
          clientSecret: i.clientSecret,
        }),
      });
      if (!r.ok) {
        let reason: SignInRefusal | null = null;
        try {
          reason = signInRefusal(r.status, (await r.json())?.message);
        } catch {}
        pauses.record(i, r.status, reason);
        throw Error(
          `identity ${i.name} could not sign in (${r.status}${reason ? `, ${reason}` : ""})${days(i) !== null && days(i)! <= 0 ? " (Client Secret expired)" : ""}; ask the user to run bb infisical identity update ${i.name}`,
        );
      }
      let b;
      try {
        b = await r.json();
      } catch {
        throw Error(
          `identity ${i.name}: invalid sign-in response; ask the user to check Infisical`,
        );
      }
      if (typeof b.accessToken !== "string" || !Number.isFinite(b.expiresIn))
        throw Error(
          `identity ${i.name}: invalid token response; ask the user to update identity`,
        );
      pauses.succeeded(i);
      if (generation === this.generation)
        this.tokens.set(i.name, {
          value: b.accessToken,
          until: Date.now() + b.expiresIn * 800,
        });
      return b.accessToken as string;
    });
    this.flights.set(i.name, promise);
    void promise
      .finally(() => {
        if (this.flights.get(i.name) === promise) this.flights.delete(i.name);
      })
      .catch(() => {});
    return promise;
  }
  /** Environment/folder metadata requires project membership, not environment-read permission. */
  async discover(i: Identity) {
    const token = await this.login(i);
    const response = await this.fetch(
      i.siteUrl,
      `/api/v1/projects/${encodeURIComponent(i.infisicalProjectId)}/environment-folder-tree`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (!response.ok) throw Error("Discovery unavailable");
    const schema = z.record(
      z.string(),
      z.object({
        slug: z.string(),
        name: z.string(),
        folders: z.array(z.object({ path: z.string() })),
      }),
    );
    const tree = schema.safeParse(await response.json());
    if (!tree.success) throw Error("Discovery unavailable");
    return Object.values(tree.data).map((env) => ({
      slug: env.slug,
      name: env.name,
      folders: env.folders.map((f) => f.path),
    }));
  }
  async secrets(
    i: Identity,
    report?: (
      path: string,
      error?: Error,
      count?: number,
      names?: string[],
      details?: KeySource[],
    ) => void,
  ): Promise<Record<string, string>> {
    const results = await Promise.allSettled(
      i.secretPaths.map(async (path) => {
        try {
          const result = await this.folder(i, path);
          report?.(
            path,
            undefined,
            Object.keys(result.body).length,
            Object.keys(result.body),
            Object.keys(result.body).map((name) => ({
              name,
              folder: result.folders[name],
              ...(result.imports[name]
                ? { importedFrom: result.imports[name] }
                : {}),
            })),
          );
          return result;
        } catch (error) {
          report?.(path, error as Error);
          throw error;
        }
      }),
    );
    const failed = results.find((r) => r.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
    const body: Record<string, string> = Object.create(null);
    const folders: Record<string, string> = Object.create(null);
    const normalized: Record<string, string> = Object.create(null);
    for (const result of results) {
      if (result.status !== "fulfilled") continue;
      for (const [key, value] of Object.entries(result.value.body)) {
        const previous = normalized[envName(key)];
        if (previous !== undefined)
          throw this.folderConflict(
            i,
            previous === key ? key : `${previous} and ${key} (${envName(key)})`,
            folders[previous],
            result.value.folders[key],
          );
        normalized[envName(key)] = key;
        body[key] = value;
        folders[key] = result.value.folders[key];
      }
    }
    const filtered = Object.fromEntries(
      Object.entries(body).filter(
        ([key]) =>
          !i.keys ||
          i.keys.some((requested) => envName(requested) === envName(key)),
      ),
    );
    provenance.set(filtered, folders);
    return filtered;
  }
  private folderConflict(
    i: Identity,
    key: string,
    first: string,
    second: string,
    entries: [string, string][] = [],
  ) {
    const mask = maskFor({}, entries, [[`client-${i.name}`, i.clientSecret]]);
    const error = Error(
      this.redact(
        mask(
          `identity ${i.name}: key ${key} occurs in folders ${first} and ${second}; rename one key in Infisical`,
        ),
        [i],
      ),
    );
    this.conflictValues.set(error, entries);
    return error;
  }
  private async folder(
    i: Identity,
    path: string,
  ): Promise<{
    body: Record<string, string>;
    folders: Record<string, string>;
    /** Keys whose winning value came from a direct secret import. */
    imports: Record<string, { environment: string; path: string }>;
  }> {
    const generation = this.generation;
    try {
      const q = new URLSearchParams({
        projectId: i.infisicalProjectId,
        environment: i.environment,
        secretPath: path.endsWith("/**") ? path.slice(0, -3) || "/" : path,
        includeImports: "true",
        expandSecretReferences: "true",
        recursive: String(path.endsWith("/**")),
        viewSecretValue: "true",
        includePersonalOverrides: "false",
      });
      const cacheKey = this.cacheKey(i, path);
      const cached = this.cache.get(cacheKey);
      let r: Response | undefined;
      for (let n = 0; n < 2; n++) {
        const token = await this.login(i);
        r = await this.fetch(i.siteUrl, "/api/v4/secrets?" + q, {
          headers: {
            Authorization: `Bearer ${token}`,
            ...(cached?.etag ? { "If-None-Match": cached.etag } : {}),
          },
        });
        if (r.status !== 401) break;
        if (this.tokens.get(i.name)?.value === token)
          this.tokens.delete(i.name);
      }
      if (r!.status === 304 && cached) return cached;
      if (r!.status === 404) throw Error("server too old (needs ≥ v0.150.0)");
      if (!r!.ok) throw Error(`folder list failed (${r!.status})`);
      const schema = z.object({
        secrets: z.array(
          z.object({
            secretKey: z.string(),
            secretValue: z.string(),
            secretPath: z.string().optional(),
          }),
        ),
        imports: z
          .array(
            z.object({
              secretPath: z.string().optional(),
              environment: z.string().optional(),
              secrets: z.array(
                z.object({
                  secretKey: z.string(),
                  secretValue: z.string(),
                  secretPath: z.string().optional(),
                }),
              ),
            }),
          )
          .optional(),
      });
      const b = schema.safeParse(await r!.json());
      if (!b.success) throw Error("invalid folder response");
      const base = path.endsWith("/**") ? path.slice(0, -3) || "/" : path;
      const groups = new Map<string, Record<string, string>>();
      const group = (folder: string) => {
        if (!groups.has(folder)) groups.set(folder, Object.create(null));
        return groups.get(folder)!;
      };
      // Imports belong to the importing folder; their source paths do not
      // introduce an additional selected folder. The last import wins, and the
      // folder's own secrets beat imports. Each import names only its first hop
      // (Infisical flattens nested imports into it).
      const imports: Record<string, { environment: string; path: string }> =
        Object.create(null);
      for (const imported of b.data.imports ?? [])
        for (const secret of imported.secrets) {
          group(base)[secret.secretKey] = secret.secretValue;
          imports[secret.secretKey] = {
            environment: imported.environment ?? i.environment,
            path: imported.secretPath ?? "",
          };
        }
      for (const secret of b.data.secrets) {
        group(secret.secretPath ?? base)[secret.secretKey] = secret.secretValue;
        if ((secret.secretPath ?? base) === base)
          delete imports[secret.secretKey];
      }
      const body: Record<string, string> = Object.create(null);
      const folders: Record<string, string> = Object.create(null);
      const normalized: Record<string, string> = Object.create(null);
      for (const [folder, secrets] of groups) {
        for (const [key, value] of Object.entries(secrets)) {
          const previous = normalized[envName(key)];
          if (previous !== undefined)
            throw this.folderConflict(
              i,
              previous === key
                ? key
                : `${previous} and ${key} (${envName(key)})`,
              folders[previous],
              folder,
              [...groups.values()].flatMap((secrets) =>
                Object.entries(secrets),
              ),
            );
          normalized[envName(key)] = key;
          body[key] = value;
          folders[key] = folder;
        }
      }
      for (const key of Object.keys(imports))
        if (folders[key] !== base) delete imports[key];
      const result = { body, folders, imports, etag: r!.headers.get("etag") };
      if (generation === this.generation) this.cache.set(cacheKey, result);
      return result;
    } catch (e) {
      const msg = e instanceof Error ? e.message : "";
      if (msg.startsWith("identity ")) throw e;
      if (
        msg.startsWith("Infisical unreachable") ||
        (e instanceof Error &&
          ["AbortError", "TimeoutError", "TypeError"].includes(e.name))
      )
        throw Error(
          `identity ${i.name}, folder ${path}: Infisical unreachable at ${i.siteUrl}; check connectivity and run bb infisical doctor`,
        );
      throw Error(
        `identity ${i.name}, folder ${path}: ${/^(server too old|folder list failed|invalid folder response)/.test(msg) ? msg : "invalid response"}; ask the user to run bb infisical identity update ${i.name}`,
      );
    }
  }
}
export function credential(rows: Row[], host: string, path: string) {
  const matches = rows.flatMap((r) =>
    r.identity.gitMappings
      .filter(
        (m) =>
          m.match.split("/")[0].toLowerCase() === host.toLowerCase() &&
          m.match.split("/")[1] === path.split("/")[0],
      )
      .map((m) => ({ r, m })),
  );
  if (matches.length > 1)
    throw Error(
      `Conflicting git mappings in identities ${matches.map((x) => x.r.identity.name).join(", ")}; select --identity`,
    );
  const found = matches[0];
  if (!found) return "quit=1\n";
  const value = merge([found.r]).values[envName(found.m.key)];
  if (value === undefined) return "quit=1\n";
  if (/[\r\n]/.test(value))
    throw Error(
      `identity ${found.r.identity.name}: git credential contains a newline; ask the user to update the key`,
    );
  return `username=${found.m.username}\npassword=${value}\n`;
}
export function checkHost(host: string, server: string) {
  if (host !== server)
    throw Error(
      `run only works for threads on ${server}. Turn on autoInject for this identity, or run the thread on ${server}.`,
    );
}
export async function autoEntries(
  items: Identity[],
  client: Pick<Client, "secrets">,
  threadId: string | null,
  onFailure: (i: Identity) => void = () => {},
) {
  if (!threadId) return [];
  const rows: Row[] = [];
  await Promise.all(
    items
      .filter((i) => i.autoInject && i.readable)
      .map(async (identity) => {
        try {
          const secrets = await Promise.race([
            client.secrets(identity),
            new Promise<never>((_, reject) => {
              const t = setTimeout(() => reject(Error("timeout")), 4900);
              t.unref();
            }),
          ]);
          rows.push({ identity, secrets });
        } catch (error) {
          // A paused identity is skipped quietly: the refusal was already
          // reported, and signing in again could lock it.
          if (error instanceof SignInPausedError) return;
          try {
            onFailure(identity);
          } catch {}
        }
      }),
  );
  try {
    return Object.entries(
      merge(
        rows.sort(
          (a, b) => items.indexOf(a.identity) - items.indexOf(b.identity),
        ),
      ).values,
    )
      .slice(0, 32)
      .map(([name, value]) => ({
        name,
        value,
        reason: "Infisical opt-in identity",
      }));
  } catch {
    for (const row of rows) {
      try {
        onFailure(row.identity);
      } catch {}
    }
    return [];
  }
}
export async function doctor(
  items: Identity[],
  client: Client,
  captured: boolean,
  scopeLabel: (identity: Identity) => string = (identity) =>
    identity.scope.kind === "global" ? "All projects" : "Project",
  /** Probed when no identity is selected, so doctor still checks a server. */
  fallbackSite?: string,
) {
  const sites = [...new Set(items.map((i) => i.siteUrl))];
  if (!sites.length && fallbackSite) sites.push(fallbackSite);
  const lines = [
    `Infisical  ${sites.join(", ") || "(no identities)"}`,
    `  ${captured ? "✓" : "!"} login-shell environment ${captured ? "captured" : "fallback to host environment"}`,
  ];
  const checks: {
    identity?: string;
    check: string;
    status: "ok" | "warn" | "fail";
    detail: string;
  }[] = [];
  const identityChecks: {
    identity: string;
    ok: boolean;
    folders: {
      path: string;
      keyCount: number;
      status: "ok" | "warn" | "fail";
      keyNames?: string[];
    }[];
    warnings: string[];
    message: string;
    checkedAt: string;
    /** Per-key details, like a saved-configuration check (names only). */
    keys?: KeyDetail[];
    code?: "paused" | "locked";
  }[] = [];
  let exitCode = 0;
  const failures: Error[] = [];
  const autoRows: Row[] = [];
  // With several sites, each line and check names its site.
  const at = (site: string) => (sites.length > 1 ? `${site}: ` : "");
  for (const site of sites)
    try {
      lines.push(`  ✓ ${at(site)}${await client.probe(site)}`);
      checks.push({
        check: "connection",
        status: "ok",
        detail: `${at(site)}Reachable · API v4`,
      });
    } catch (e) {
      checks.push({
        check: "connection",
        status: "fail",
        detail: `${at(site)}Infisical unreachable or API v4 unsupported`,
      });
      exitCode = 1;
      lines.push(`${at(site)}${(e as Error).message}`);
    }
  for (const i of items) {
    const diagnostic: (typeof identityChecks)[number] = {
      identity: i.name,
      ok: true,
      folders: [],
      warnings: [],
      message: "Sign-in and folder access OK",
      checkedAt: new Date().toISOString(),
    };
    identityChecks.push(diagnostic);
    const remaining = days(i);
    checks.push({
      identity: i.name,
      check: "expiry",
      status: remaining !== null && remaining <= 14 ? "warn" : "ok",
      detail:
        remaining === null
          ? "never expires"
          : `${expiryDay(i.clientSecretExpiresAt!)} (${remaining} days)`,
    });
    if (remaining !== null && remaining <= 14)
      diagnostic.warnings.push("Client Secret expires soon or has expired.");
    lines.push(
      `\n${i.name} (${scopeLabel(i)} · ${i.environment}${sites.length > 1 ? ` · ${i.siteUrl}` : ""})`,
      `  ${remaining !== null && remaining <= 14 ? "!" : "✓"} Client Secret ${remaining === null ? "never expires" : `expires ${expiryDay(i.clientSecretExpiresAt!)} (expires in ${remaining} days)`}`,
    );
    try {
      const sources = new Map<string, KeySource[]>();
      const secrets = await client.secrets(
        i,
        (path, error, count, names, details) => {
          if (details) sources.set(path, details);
          diagnostic.folders.push({
            path,
            keyCount: count ?? 0,
            status: error ? "fail" : count === 0 ? "warn" : "ok",
            ...(names
              ? {
                  keyNames: names.filter(
                    (name) => client.redact(name, [i]) === name,
                  ),
                }
              : {}),
          });
          checks.push({
            identity: i.name,
            check: "folder",
            status: error ? "fail" : count === 0 ? "warn" : "ok",
            detail: error ? "Folder access failed" : `${path}: ${count} keys`,
          });
          if (count === 0)
            diagnostic.warnings.push(
              "No keys here. Did you mean to include subfolders?",
            );
          if (error) failures.push(error);
          lines.push(
            `  ${error ? "✕" : count === 0 ? "!" : "✓"} folder ${path}: list ${error ? "failed: " + error.message : `OK; ${count} keys${count === 0 ? "; No keys here. / is the root folder only; use /** to include subfolders" : ""}`}`,
          );
        },
      );
      diagnostic.keys = describeKeys(
        i,
        i.secretPaths.flatMap((path) => sources.get(path) ?? []),
        (name) => client.redact(name, [i]) !== name,
      );
      const m = merge([{ identity: i, secrets }]);
      diagnostic.warnings.push(...m.warnings.map((w) => client.redact(w, [i])));
      for (const warning of diagnostic.warnings)
        checks.push({
          identity: i.name,
          check: "warning",
          status: "warn",
          detail: warning,
        });
      if (i.autoInject) autoRows.push({ identity: i, secrets });
      lines.push(
        `  ✓ signed in; folder list OK; v4 present; TLS ${i.siteUrl.startsWith("https:") ? "OK" : "local HTTP"}; ${days(i) === null ? "never expires" : `expires in ${days(i)} days`}`,
        ...m.warnings,
      );
      const keys = Object.keys(m.values);
      if (i.autoInject) {
        if (keys.length > 32)
          lines.push(`identity ${i.name}: provider limited to 32 entries`);
      }
    } catch (e) {
      diagnostic.ok = false;
      diagnostic.message =
        "Identity check failed. Check credentials, folder access and duplicate keys.";
      // A pause means Infisical wasn't asked: mark it so it never replaces the
      // last real result (a lock is real and is kept).
      if (e instanceof SignInPausedError)
        diagnostic.code = e.pause.reason === "locked" ? "locked" : "paused";
      checks.push({
        identity: i.name,
        check: "identity",
        status: "fail",
        detail: "Sign-in or folder access failed",
      });
      exitCode = 1;
      lines.push((e as Error).message);
    }
  }
  try {
    const count = Object.keys(merge(autoRows).values).filter((k) =>
      /^[A-Z_][A-Z0-9_]*$/.test(k),
    ).length;
    if (count > 32)
      lines.push(
        "Auto-inject limited to first 32 entries across applicable identities",
      );
  } catch (e) {
    exitCode = 1;
    lines.push((e as Error).message);
  }
  checks.push({
    check: "environment",
    status: captured ? "ok" : "warn",
    detail: captured
      ? "Login-shell environment captured"
      : "Fallback to host environment",
  });
  const failed = identityChecks.filter((i) => !i.ok).length;
  const warningCount = identityChecks.reduce(
    (n, i) => n + i.warnings.length,
    0,
  );
  lines.push(
    `\n${items.length} ${items.length === 1 ? "identity" : "identities"} · ${failed} failed · ${warningCount} warnings`,
  );
  return {
    checks,
    identityChecks,
    exitCode,
    stdout: client.redact(lines.join("\n") + "\n", items, failures),
  };
}
const CAP = 8 * 1024 * 1024;
class Capture {
  head = Buffer.alloc(0);
  tail = Buffer.alloc(0);
  total = 0;
  add(b: Buffer) {
    this.total += b.length;
    const room = CAP / 2 - this.head.length;
    if (room > 0) this.head = Buffer.concat([this.head, b.subarray(0, room)]);
    this.tail = Buffer.concat([this.tail, b]).subarray(-CAP / 2);
  }
  text() {
    return this.total <= this.head.length
      ? this.head.toString()
      : this.total <= CAP
        ? Buffer.concat([
            this.head,
            this.tail.subarray(-(this.total - this.head.length)),
          ]).toString()
        : this.head.toString() + this.tail.toString();
  }
}
export async function run(
  argv: string[],
  env: NodeJS.ProcessEnv,
  options: {
    cwd?: string;
    timeout: number;
    grace?: number;
    signal?: AbortSignal;
    mask: ReturnType<typeof maskFor>;
  },
) {
  if (!argv.length) throw Error("Supply a command after --");
  return await new Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
  }>((resolve) => {
    let timed = false,
      done = false;
    const out = new Capture(),
      err = new Capture();
    const child = spawn(argv[0], argv.slice(1), {
      cwd: options.cwd,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let kill: NodeJS.Timeout | undefined, drain: NodeJS.Timeout | undefined;
    const term = () => {
      if (timed) return;
      timed = true;
      try {
        process.kill(-child.pid!, "SIGTERM");
      } catch {}
      kill = setTimeout(() => {
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {}
      }, options.grace ?? 5000);
    };
    const timer = setTimeout(term, options.timeout);
    options.signal?.addEventListener("abort", term, { once: true });
    if (options.signal?.aborted) term();
    child.stdout!.on("data", (b) => out.add(b));
    child.stderr!.on("data", (b) => err.add(b));
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(drain);
      options.signal?.removeEventListener("abort", term);
      if (!timed) clearTimeout(kill);
      else kill?.unref();
      const render = (c: Capture) => {
        const masked =
          c.total > CAP
            ? options.mask.head(c.head.toString()) +
              options.mask.tail(c.tail.toString())
            : options.mask(c.text());
        const limit = CAP - 1024;
        return c.total > CAP || Buffer.byteLength(masked) > limit
          ? Buffer.from(masked)
              .subarray(0, limit / 2)
              .toString() +
              `\n[… ${Math.max(0, c.total - limit)} bytes truncated …]\n` +
              Buffer.from(masked)
                .subarray(-limit / 2)
                .toString()
          : masked;
      };
      resolve({
        exitCode: timed
          ? 124
          : (code ?? 128 + (signal ? constants.signals[signal] : 1)),
        stdout: render(out),
        stderr:
          render(err) +
          (timed ? "\nCommand timed out or aborted\n" : "") +
          options.mask(options.mask.warnings.join("\n")),
      });
    };
    child.on("error", () => {
      err.add(Buffer.from("Could not start command; check executable and cwd"));
      finish(1, null);
    });
    child.on("exit", (c, s) => {
      drain = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(c, s);
      }, 2000);
    });
    child.on("close", finish);
  });
}
