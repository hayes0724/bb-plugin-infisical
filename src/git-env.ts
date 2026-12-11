import { mappedPrefixes } from "./git-helper";
const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
export function gitEnvironment(
  items: Parameters<typeof mappedPrefixes>[0],
  base: NodeJS.ProcessEnv,
  available = Infinity,
  occupied: string[] = [],
  selectedIdentities: readonly string[] = [],
) {
  const warnings: string[] = [];
  const prefixes = mappedPrefixes(items);
  const env: Record<string, string> = {};
  if (!prefixes.length) return { env, warnings };
  if (
    Object.keys(base).some((k) =>
      /^GIT_CONFIG_(COUNT|KEY_|VALUE_|PARAMETERS)/.test(k),
    )
  )
    warnings.push(
      "Captured git config environment exists; Infisical appends after it. GIT_CONFIG_PARAMETERS and explicit git -c can override helpers.",
    );
  const count =
    base.GIT_CONFIG_COUNT === undefined ? 0 : Number(base.GIT_CONFIG_COUNT);
  if (
    !Number.isSafeInteger(count) ||
    count < 0 ||
    count > 10000 ||
    (base.GIT_CONFIG_COUNT !== undefined &&
      !/^\d+$/.test(base.GIT_CONFIG_COUNT))
  )
    return {
      env,
      warnings: [
        ...warnings,
        "Invalid captured GIT_CONFIG_COUNT; git environment omitted",
      ],
    };
  for (let i = 0; i < count; i++) {
    if (
      !base[`GIT_CONFIG_KEY_${i}`] ||
      base[`GIT_CONFIG_VALUE_${i}`] === undefined
    )
      return {
        env: {},
        warnings: [
          ...warnings,
          "Incomplete captured git config; git environment omitted",
        ],
      };
    env[`GIT_CONFIG_KEY_${i}`] = base[`GIT_CONFIG_KEY_${i}`]!;
    env[`GIT_CONFIG_VALUE_${i}`] = base[`GIT_CONFIG_VALUE_${i}`]!;
  }
  // Refuse wildcard/URL syntax and control characters; shell punctuation is quoted.
  if (
    prefixes.some(
      (p) =>
        !/^[a-z0-9.-]+(?::[0-9]+)?\/[A-Za-z0-9._~!$&'()+,;=@-]+$/i.test(p) ||
        [".", ".."].includes(p.split("/")[1]),
    )
  )
    return {
      env: {},
      warnings: [
        ...warnings,
        "Unsafe git mapping prefix; git environment omitted",
      ],
    };
  if (
    Object.keys(base).some(
      (k) =>
        /^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(k) &&
        Number(k.split("_").at(-1)) >= count,
    )
  )
    return {
      env: {},
      warnings: [
        ...warnings,
        "Orphan captured git config entries; git environment omitted",
      ],
    };
  const selection = selectedIdentities
    .map((name) => ` --identity ${quote(name)}`)
    .join("");
  let index = count;
  for (const prefix of prefixes) {
    const [host, owner] = prefix.split("/");
    const urlOwner = encodeURIComponent(owner).replace(
      /[!'()*]/g,
      (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
    );
    const key = `credential.https://${host}/${urlOwner}.helper`;
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index++}`] = "";
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index++}`] =
      `!f() { cat >/dev/null; test "$1" = get || exit 0; exec "\${BB_CLI:-bb}" infisical git-credential get --protocol https --host ${quote(host)} --path ${quote(owner)}${selection}; }; f`;
  }
  env.GIT_CONFIG_COUNT = String(index);
  // Disable terminal prompts only in agent/run processes (research E3/E12).
  env.GIT_TERMINAL_PROMPT = "0";
  if (occupied.some((name) => name in env))
    return {
      env: {},
      warnings: [
        ...warnings,
        "Secret environment names conflict with git configuration; git environment omitted",
      ],
    };
  if (Object.keys(env).length > available)
    return {
      env: {},
      warnings: [
        ...warnings,
        "Git helper environment exceeds the shared 32-entry provider budget; no git config contributed. Use bb infisical run -- git …",
      ],
    };
  return { env, warnings };
}
