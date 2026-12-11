import { z } from "zod";
/** Shared rules for browser feedback and authoritative server validation. */
export const namePattern = /^[a-z0-9-]+$/;
export const mappingPattern = /^[^\s/]+\/[^\s/]+$/;
export const minimumSecretLength = 16;
export const normalizeFolder = (path: string) =>
  path.replace(/\/\*\*$/, "").replace(/\/+$/, "") || "/";
export function foldersValid(paths: string[]) {
  return (
    paths.length > 0 &&
    paths.every((p) => p.startsWith("/")) &&
    paths.every((p, n) =>
      paths.slice(n + 1).every((q) => {
        const a = normalizeFolder(p),
          b = normalizeFolder(q);
        return (
          a !== b &&
          !(p.endsWith("/**") && (a === "/" || b.startsWith(a + "/"))) &&
          !(q.endsWith("/**") && (b === "/" || a.startsWith(b + "/")))
        );
      }),
    )
  );
}
export function secretInMetadata(i: {
  clientSecret: string;
  [key: string]: unknown;
}) {
  const { clientSecret, ...metadata } = i;
  const strings = (v: unknown): string[] =>
    typeof v === "string"
      ? [v]
      : Array.isArray(v)
        ? v.flatMap(strings)
        : v && typeof v === "object"
          ? Object.values(v).flatMap(strings)
          : [];
  return (
    !!clientSecret && strings(metadata).some((v) => v.includes(clientSecret))
  );
}
/**
 * An Infisical site: http(s), no credentials, query or fragment. A path prefix
 * is kept for installs served below one. Trailing slashes are dropped so one
 * site has one spelling (caches and sign-in pauses are keyed by it).
 */
export function siteUrlValid(value: string) {
  try {
    const u = new URL(value);
    return (
      (u.protocol === "https:" || u.protocol === "http:") &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash
    );
  } catch {
    return false;
  }
}
/** An edit moved the site without a new secret; the stored one stays put. */
export const SITE_SECRET_MESSAGE =
  "Enter the Client Secret again to use this identity with a different site URL.";
export const SITE_URL_INVALID_MESSAGE =
  "Use an http:// or https:// site URL without credentials, query or fragment.";
export const normalizeSiteUrl = (value: string) => value.replace(/\/+$/, "");
export const siteUrlSchema = z
  .string()
  .refine(siteUrlValid, "Use an http(s) URL without credentials")
  .transform(normalizeSiteUrl);
export const injectionValid = (i: { autoInject: boolean; readable: boolean }) =>
  !i.autoInject || i.readable;

export const identitySchema = z
  .object({
    name: z.string().regex(namePattern),
    /** The Infisical server this identity signs in to. */
    siteUrl: siteUrlSchema,
    scope: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("global") }),
      z.object({ kind: z.literal("project"), projectId: z.string().min(1) }),
    ]),
    clientId: z.string().min(1),
    clientSecret: z.string().min(minimumSecretLength),
    clientSecretExpiresAt: z
      .string()
      .refine((v) => Number.isFinite(Date.parse(v)))
      .nullable(),
    infisicalProjectId: z.string().min(1),
    environment: z.string().min(1),
    secretPaths: z
      .array(z.string().startsWith("/"))
      .min(1)
      .refine(foldersValid, "Secret paths must be unique and must not overlap"),
    keys: z.array(z.string()).optional(),
    readable: z.boolean().default(true),
    autoInject: z.boolean().default(false),
    gitMappings: z
      .array(
        z.object({
          match: z.string().regex(mappingPattern),
          key: z.string(),
          username: z.string().regex(/^[^\r\n]+$/),
        }),
      )
      .default([]),
  })
  .refine((i) => !secretInMetadata(i), {
    message: "Client Secret must not appear in identity metadata",
  })
  .refine(injectionValid, {
    message: "autoInject requires readable",
  });
export type Identity = z.infer<typeof identitySchema>;

/** The one spelling used for environment variables and collision detection. */
export function envName(original: string) {
  const converted = original.toUpperCase().replace(/[^A-Z0-9_]/g, "_");
  return /^\d/.test(converted) ? "_" + converted : converted;
}
export const keyLabel = (original: string) =>
  envName(original) === original
    ? original
    : `${original} → ${envName(original)}`;
