import { z } from "zod";
import { identitySchema, type Identity } from "./identity-rules";
/** Preserve editable metadata after rejection, while keeping credentials out of payloads. */
export function reopenDefaults(
  raw: Record<string, unknown>,
  fallback: Identity,
  credentials: string[],
): Identity {
  const safe = (value: unknown): boolean =>
    typeof value === "string"
      ? !credentials.some((secret) => secret && value.includes(secret))
      : Array.isArray(value)
        ? value.every(safe)
        : value && typeof value === "object"
          ? Object.values(value).every(safe)
          : true;
  const next = { ...fallback, clientSecret: "" };
  for (const key of [
    "name",
    "siteUrl",
    "clientId",
    "infisicalProjectId",
    "environment",
  ] as const)
    if (typeof raw[key] === "string" && safe(raw[key])) next[key] = raw[key];
  for (const key of ["readable", "autoInject"] as const)
    if (typeof raw[key] === "boolean") next[key] = raw[key];
  const scope = identitySchema.shape.scope.safeParse(raw.scope);
  if (scope.success && safe(scope.data)) next.scope = scope.data;
  const expiry = identitySchema.shape.clientSecretExpiresAt.safeParse(
    raw.clientSecretExpiresAt,
  );
  if (expiry.success && safe(expiry.data))
    next.clientSecretExpiresAt = expiry.data;
  for (const key of ["secretPaths", "keys"] as const) {
    const parsed = z.array(z.string()).safeParse(raw[key]);
    if (parsed.success && safe(parsed.data)) next[key] = parsed.data;
  }
  const mappings = z
    .array(
      z.object({ match: z.string(), key: z.string(), username: z.string() }),
    )
    .safeParse(raw.gitMappings);
  if (mappings.success && safe(mappings.data)) next.gitMappings = mappings.data;
  if (!next.readable) next.autoInject = false;
  return next;
}
