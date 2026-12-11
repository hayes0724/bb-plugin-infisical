import { experimental_execHostFile as exec } from "@get-bb/plugin-sdk/process";
import { experimental_sanitizeInheritedChildProcessEnv as sanitize } from "@get-bb/plugin-sdk/host";
export function cleanEnv(env: NodeJS.ProcessEnv) {
  const result = sanitize({ env });
  for (const k of Object.keys(result))
    if (/^(INFISICAL_|BB_|CODEX_|CLAUDECODE$|CLAUDE_CODE_)/.test(k))
      delete result[k];
  return result;
}
export async function captureEnv() {
  try {
    const { stdout } = await exec(
      process.env.SHELL || "/bin/sh",
      ["-ilc", "env -0"],
      { timeout: 10000, maxBuffer: 8 * 1024 * 1024 },
    );
    const env: NodeJS.ProcessEnv = {};
    for (const pair of stdout.split("\0")) {
      const eq = pair.indexOf("=");
      if (eq > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(pair.slice(0, eq)))
        env[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
    if (!env.PATH) throw Error();
    return { env: cleanEnv(env), captured: true };
  } catch {
    return { env: cleanEnv(process.env), captured: false };
  }
}
