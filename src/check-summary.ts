// The last check of each identity, persisted so Settings shows a result right
// after a restart without signing in. Only a whitelisted shape is written:
// fixed messages, statuses, counts and key names. Key names are metadata, not
// secrets (spec §6.2); checkDraft already drops any name that contains the
// Client Secret, and stored-secret draft checks never carry names. Values,
// tokens, credentials and discovery are never written. New Check fields are not
// persisted unless added here.
import { z } from "zod";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { keyDetailSchema, type Check } from "./contracts";
import { waitLabel, writePrivateJson, type SignInPause } from "./engine";
import { SITE_SECRET_MESSAGE, SITE_URL_INVALID_MESSAGE } from "./identity-rules";
export { SITE_SECRET_MESSAGE, SITE_URL_INVALID_MESSAGE };

/** Settings rows: each identity has its own site URL, set in its form. */
export const UNREACHABLE_MESSAGE =
  "Can't check: Infisical didn't answer within 10 s or can't be reached. Check this identity's site URL.";
/** The identity form, which has the site URL field. */
export const UNREACHABLE_FORM_MESSAGE =
  "Can't check: Infisical didn't answer within 10 s or can't be reached. Check the site URL.";
const COLLISION_MESSAGE =
  "Two keys collide after conversion. Rename one key in Infisical.";
export const GENERIC_FAILURE =
  "Can't check this identity. Check its site URL, folder access and duplicate keys.";
export const GENERIC_FORM_FAILURE =
  "Can't check this identity. Check the site URL, folder access and duplicate keys.";
/** Copy from when the site URL was one global setting, as stored by v1.2. */
const LEGACY_MESSAGES = new Map<string, string>([
  [
    "Can't check: Infisical didn't answer within 10 s or can't be reached. Check the site URL above.",
    UNREACHABLE_MESSAGE,
  ],
  [
    "Can't check this identity. Check the site URL above, folder access and duplicate keys.",
    GENERIC_FAILURE,
  ],
]);
/** Fixed sign-in failure copy, by Infisical's refusal (see signInRefusal). */
export const SIGN_IN_MESSAGES = {
  rejected:
    "Infisical rejected the Client ID or Client Secret (401). Check both. Checks of this secret pause for 5 minutes, because 3 failed sign-ins lock the identity everywhere.",
  locked:
    "Infisical has temporarily locked this identity after 3 failed sign-ins (401). Even the right secret fails until it unlocks in about 5 minutes; an Infisical admin can reset its lockouts sooner.",
  expired:
    "This Client Secret has expired in Infisical (401). Create a new one and save it here.",
  usage_limit:
    "This Client Secret reached its usage limit in Infisical (401). Create a new one and save it here.",
  busy: "Infisical is busy recording failed sign-ins for this identity (429). Wait a minute and check again.",
  paused:
    "This check was paused after Infisical refused a sign-in, so retries couldn't lock the identity. Check again to see its current state.",
} as const;
export const RATE_LIMITED_MESSAGE =
  "Infisical is rate-limiting requests (429). Wait a minute and check again.";
/** While Infisical's lock lasts: no "save a new secret", it wouldn't help. */
export const lockedWaitMessage = (ms: number) =>
  `Infisical has temporarily locked this identity after 3 failed sign-ins. It unlocks in about ${waitLabel(ms)}; an Infisical admin can reset its lockouts sooner.`;
/** A pause we hold to avoid a lockout, with the real time left. */
export function pausedMessage(pause: SignInPause) {
  const wait = waitLabel(pause.until - Date.now());
  return pause.reason === "rejected"
    ? `Infisical refused this Client Secret. Checks of it are paused for ${wait} so retries can't lock the identity. Save a new Client Secret, or try again later.`
    : pause.reason === "busy"
      ? `Infisical is busy recording failed sign-ins for this identity. Wait ${wait} and check again.`
      : `Infisical refused a sign-in for this identity moments ago. Wait ${wait} before trying another secret, so failures can't add up to a lockout.`;
}
// The same copy with the time left, recognised so it can be shown and stored
// (stored without the time, which would be wrong after a restart).
const TIMED_MESSAGES: Array<[RegExp, string]> = [
  [
    /^Infisical has temporarily locked this identity after 3 failed sign-ins\. It unlocks in about \d+ (s|min); an Infisical admin can reset its lockouts sooner\.$/,
    SIGN_IN_MESSAGES.locked,
  ],
  [
    /^Infisical refused this Client Secret\. Checks of it are paused for \d+ (s|min) so retries can't lock the identity\. Save a new Client Secret, or try again later\.$/,
    SIGN_IN_MESSAGES.paused,
  ],
  [
    /^Infisical is busy recording failed sign-ins for this identity\. Wait \d+ (s|min) and check again\.$/,
    SIGN_IN_MESSAGES.busy,
  ],
  [
    /^Infisical refused a sign-in for this identity moments ago\. Wait \d+ (s|min) before trying another secret, so failures can't add up to a lockout\.$/,
    SIGN_IN_MESSAGES.paused,
  ],
];
const timeless = (message: string) =>
  TIMED_MESSAGES.find(([pattern]) => pattern.test(message))?.[1];
export type CheckCode = "unreachable" | keyof typeof SIGN_IN_MESSAGES;
export const checkCodes = [
  "unreachable",
  ...(Object.keys(SIGN_IN_MESSAGES) as Array<keyof typeof SIGN_IN_MESSAGES>),
] as const;
/** True for copy that is safe to show or store verbatim (no names, no values). */
export const isFixedCheckMessage = (message: string) =>
  FIXED_MESSAGES.has(message) || timeless(message) !== undefined;
const FIXED_MESSAGES = new Set<string>([
  ...Object.values(SIGN_IN_MESSAGES),
  "Sign-in and folder access OK",
  COLLISION_MESSAGE,
  GENERIC_FAILURE,
  GENERIC_FORM_FAILURE,
  UNREACHABLE_MESSAGE,
  UNREACHABLE_FORM_MESSAGE,
  RATE_LIMITED_MESSAGE,
  SITE_SECRET_MESSAGE,
  SITE_URL_INVALID_MESSAGE,
  "Check the fields: use a valid name, credentials, absolute non-overlapping folders and readable access for auto-inject.",
  "The identity can't read a folder (403). Give its project role read access, or remove the folder.",
  "Infisical doesn't know this project ID or environment slug, or the identity isn't added to the project.",
  "Identity check failed. Check credentials, folder access and duplicate keys.",
]);
const SKIPPED_WARNING =
  "Some keys are skipped after conversion because their names are protected or empty.";
const FIXED_WARNINGS = new Set([
  "No keys here. Did you mean to include subfolders?",
  "Auto-inject is limited to 32 UPPERCASE keys.",
  "Client Secret expires soon or has expired.",
  SKIPPED_WARNING,
]);

export const checkSummarySchema = z.object({
  ok: z.boolean(),
  checkedAt: z.string(),
  message: z.string(),
  field: z.string().optional(),
  code: z.enum(checkCodes).optional(),
  folders: z.array(
    z.object({
      path: z.string(),
      keyCount: z.number(),
      keyNames: z.array(z.string()).optional(),
      status: z.enum(["ok", "warn", "fail"]),
    }),
  ),
  warnings: z.array(z.string()),
  /** Per-key names, folders, import sources and states; never values. */
  keys: z.array(keyDetailSchema).optional(),
});
export type CheckSummary = z.infer<typeof checkSummarySchema>;

/** Reduce a check to its non-secret, fixed-text summary. */
export function summarize(check: Check): CheckSummary {
  const message = FIXED_MESSAGES.has(check.message)
    ? check.message
    : timeless(check.message)
      ? timeless(check.message)!
      : check.ok
        ? "Sign-in and folder access OK"
        : check.field === "secretPaths"
          ? COLLISION_MESSAGE
          : GENERIC_FAILURE;
  return {
    ok: check.ok,
    checkedAt: check.checkedAt,
    message,
    ...(check.field ? { field: check.field } : {}),
    ...(check.code ? { code: check.code } : {}),
    folders: check.folders.map(({ path, keyCount, keyNames, status }) => ({
      path,
      keyCount,
      ...(keyNames ? { keyNames: [...keyNames] } : {}),
      status,
    })),
    warnings: [
      ...new Set(
        check.warnings.map((w) =>
          FIXED_WARNINGS.has(w) ? w : SKIPPED_WARNING,
        ),
      ),
    ],
    ...(check.keys
      ? {
          keys: check.keys.map((k) => ({
            name: k.name,
            alias: k.alias,
            folder: k.folder,
            ...(k.importedFrom
              ? {
                  importedFrom: {
                    environment: k.importedFrom.environment,
                    path: k.importedFrom.path,
                  },
                }
              : {}),
            state: k.state,
          })),
        }
      : {}),
  };
}

export class CheckSummaryStore {
  private writing: Promise<void> = Promise.resolve();
  constructor(readonly dir: string) {}
  get path() {
    return join(this.dir, "last-checks.json");
  }
  /** Unreadable or invalid summaries are ignored: they are only a display cache. */
  async load(): Promise<Map<string, CheckSummary>> {
    const result = new Map<string, CheckSummary>();
    try {
      const raw = z
        .record(z.string(), z.unknown())
        .parse(JSON.parse(await readFile(this.path, "utf8")));
      for (const [name, value] of Object.entries(raw)) {
        const parsed = checkSummarySchema.safeParse(value);
        if (parsed.success)
          result.set(name, {
            ...parsed.data,
            message:
              LEGACY_MESSAGES.get(parsed.data.message) ?? parsed.data.message,
          });
      }
    } catch {}
    return result;
  }
  /** Resolves once queued writes have landed. */
  flush() {
    return this.writing;
  }
  /** Serialized whole-file writes; the latest call wins. Never rejects. */
  save(entries: Iterable<[string, Check]>) {
    const data = Object.fromEntries(
      [...entries].map(([name, check]) => [name, summarize(check)]),
    );
    this.writing = this.writing
      .then(() => writePrivateJson(this.dir, "last-checks.json", data))
      .catch(() => {});
    return this.writing;
  }
}
