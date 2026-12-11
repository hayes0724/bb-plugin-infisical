import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
const importSource = z.object({ environment: z.string(), path: z.string() });
/** One fetched key of a saved-configuration check: names only, never values. */
export const keyDetailSchema = z.object({
  /** Original Infisical name. */
  name: z.string(),
  /** Converted UPPER_SNAKE name used in env and get. */
  alias: z.string(),
  /** Real folder it was read from (a subfolder under /**). */
  folder: z.string(),
  /** Set when the winning value came from a direct secret import. */
  importedFrom: importSource.optional(),
  state: z.enum(["loaded", "filtered", "protected", "empty"]),
});
export type KeyDetail = z.infer<typeof keyDetailSchema>;
export const checkSchema = z.object({
  ok: z.boolean(),
  checkedAt: z.string(),
  message: z.string(),
  field: z.string().optional(),
  /**
   * Why a check failed when the message alone is not enough: Infisical timed
   * out or was unreachable, or it refused the sign-in (locked, rejected,
   * expired, usage limit, busy), or we paused checks to avoid a lockout.
   */
  code: z
    .enum([
      "unreachable",
      "rejected",
      "locked",
      "expired",
      "usage_limit",
      "busy",
      "paused",
    ])
    .optional(),
  folders: z.array(
    z.object({
      path: z.string(),
      keyCount: z.number(),
      keyNames: z.array(z.string()).optional(),
      status: z.enum(["ok", "warn", "fail"]),
    }),
  ),
  warnings: z.array(z.string()),
  discovery: z
    .array(
      z.object({
        slug: z.string(),
        name: z.string(),
        folders: z.array(z.string()),
      }),
    )
    .optional(),
  /** Saved-configuration checks only; never on draft checks. */
  keys: z.array(keyDetailSchema).optional(),
});
export type Check = z.infer<typeof checkSchema>;
/** One key in one view of "Keys and where they go". */
export const envMapRowSchema = z.object({
  key: z.string(),
  original: z.string(),
  identity: z.string(),
  folder: z.string(),
  importedFrom: importSource.optional(),
  /** For run/get: wins, loses to another identity, skipped, filtered or in conflict. */
  state: z.enum(["active", "overridden", "skipped", "filtered", "conflict"]),
  reason: z.enum(["protected", "empty"]).optional(),
  /** Identity whose key wins instead (run/get), and where. */
  overriddenBy: z
    .object({ identity: z.string(), scope: z.string() })
    .optional(),
  /** Agent threads: injected, over the 32-key limit, not opted in, or blocked. */
  agents: z.enum(["injected", "capped", "off", "conflict"]),
  access: z.enum(["run/get", "run only"]),
  /** host/owner prefixes whose git password is this key. */
  git: z.array(
    z.object({
      match: z.string(),
      /** pending: the login-shell env (which shifts the budget) isn't captured yet. */
      status: z.enum(["ok", "omitted", "pending"]),
    }),
  ),
});
export const envMapScopeSchema = z.object({
  /** "any", "none" (global identities only) or a bb project id. */
  id: z.string(),
  label: z.string(),
  rows: z.array(envMapRowSchema),
  /** Identities in this view without a key list from a successful check. */
  unchecked: z.array(z.string()),
  /** Converted-name collisions that stop run/get or auto-inject here. */
  conflicts: z.array(
    z.object({
      key: z.string(),
      identities: z.array(z.string()),
      affects: z.enum(["run", "agents"]),
    }),
  ),
  gitWarnings: z.array(z.string()),
});
export type EnvMapRow = z.infer<typeof envMapRowSchema>;
export type EnvMapScope = z.infer<typeof envMapScopeSchema>;
export const contract = defineRpcContract({
  "identity.check": {
    input: z.object({
      draft: z.json(),
      existingName: z.string().optional(),
      /** Folder discovery for pickers; Save sends false. Never widens disclosure. */
      discover: z.boolean().optional(),
    }),
    output: checkSchema,
  },
  "status.get": {
    input: z.object({}),
    output: z.object({
      /** Every site in use answered. */
      ok: z.boolean(),
      message: z.string(),
      checkedAt: z.string(),
      /** One probe per distinct identity site (or the default site if none). */
      sites: z.array(
        z.object({ siteUrl: z.string(), ok: z.boolean(), message: z.string() }),
      ),
      /** Login-shell environment capture: still running, done, or host fallback. */
      env: z.enum(["pending", "captured", "fallback"]),
      /** Git environment warnings from the last checks.run, schedule or doctor. */
      gitWarnings: z
        .object({ items: z.array(z.string()), checkedAt: z.string() })
        .nullable(),
    }),
    tags: () => ["status"],
  },
  "identities.list": {
    input: z.object({}),
    output: z.object({
      invalidCount: z.number(),
      /** Provider ids with auto-inject; null until bb's catalog has answered. */
      providers: z.array(z.string()).nullable(),
      /** Computed from stored checks; never signs in. */
      envMap: z.array(envMapScopeSchema),
      items: z.array(
        z.object({
          name: z.string(),
          siteUrl: z.string(),
          scopeLabel: z.string(),
          environment: z.string(),
          secretPaths: z.array(z.string()),
          readable: z.boolean(),
          autoInject: z.boolean(),
          expiresAt: z.string().nullable(),
          daysUntilExpiry: z.number().nullable(),
          gitMatches: z.array(z.string()),
          gitMappings: z.array(
            z.object({ match: z.string(), key: z.string() }),
          ),
          /** Last result: in memory (may carry key names) or the on-disk summary. */
          lastCheck: checkSchema.nullable(),
          /** A check of this identity is queued or running. */
          checking: z.boolean(),
          /** The last real (not paused) result, which the keys view uses. */
          keysFrom: z
            .object({
              ok: z.boolean(),
              checkedAt: z.string(),
              hasKeys: z.boolean(),
            })
            .nullable(),
        }),
      ),
    }),
    tags: () => ["identities"],
  },
  "checks.run": {
    input: z.object({ name: z.string().optional() }),
    output: z.array(checkSchema),
  },
  "identity.openForm": {
    input: z.object({
      action: z.enum(["add", "update", "remove"]),
      name: z.string().optional(),
      threadId: z.string().min(1),
    }),
    output: z.object({ threadId: z.string(), busy: z.boolean() }),
  },
  "activity.list": {
    input: z.object({}),
    output: z.array(
      z.object({
        time: z.string(),
        command: z.string(),
        identities: z.array(z.string()),
        threadId: z.string().optional(),
        exitCode: z.number(),
        argv0: z.string().optional(),
      }),
    ),
    tags: () => ["activity"],
  },
});
