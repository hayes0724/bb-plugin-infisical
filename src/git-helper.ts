export const wrapperSource = `#!/bin/sh
case "$1" in store|erase) exit 0;; get) ;; *) exit 1;; esac
protocol= host= path=
while IFS= read -r line && [ -n "$line" ]; do
 case "$line" in protocol=*) protocol=\${line#protocol=};; host=*) host=\${line#host=};; path=*) path=\${line#path=};; esac
done
exec bb infisical git-credential get --protocol "$protocol" --host "$host" --path "$path"
`;

import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execute = promisify(execFile);
export const helperValue = (path: string) =>
  "!'" + path.replace(/'/g, "'\\''") + "'";
export function mappedPrefixes(
  identities: { gitMappings: { match: string }[] }[],
) {
  return [
    ...new Set(
      identities.flatMap((i) =>
        i.gitMappings.map((m) =>
          m.match.replace(/^[^/]+/, (host) => host.toLowerCase()),
        ),
      ),
    ),
  ].sort();
}
/** Only reads/writes invoking-host global config. Tests supply an isolated env. */
export async function configureGitHelper(
  path: string,
  _prefixes: string[],
  action: "uninstall" | "status",
  env: NodeJS.ProcessEnv = process.env,
) {
  const helper = helperValue(path);
  const git = async (args: string[], missing = false) => {
    try {
      return (await execute("git", ["config", "--global", ...args], { env }))
        .stdout;
    } catch (error) {
      if (missing && [1, 5].includes(Number((error as { code: unknown }).code)))
        return "";
      throw error;
    }
  };
  const values = async (key: string) =>
    (await git(["--get-all", key], true)).split("\n").slice(0, -1);
  const remove = (key: string, value: string) =>
    git(["--fixed-value", "--unset-all", key, value], true);
  const entries = (
    await git(
      [
        "--get-regexp",
        "^credential\\..*\\.(helper|bbinfisicalusehttppath|bbinfisicalreset)$",
      ],
      true,
    )
  ).split("\n");
  const owned = [
    ...new Set(
      entries.flatMap((line) => {
        const match = line.match(
          /^credential\.https:\/\/(.+)\.(helper|bbinfisicalusehttppath|bbinfisicalreset) (.*)$/,
        );
        return match &&
          (match[2] === "helper" ? match[3] === helper : match[3] === "true")
          ? [match[1]]
          : [];
      }),
    ),
  ];
  if (action !== "status") {
    // Only the old generic helper has identifiable ownership, not its boolean.
    await remove("credential.helper", helper);
    for (const prefix of [...new Set([...owned])]) {
      const key = `credential.https://${prefix}`;
      const helpers = await values(`${key}.helper`);
      const resetOwned = (await values(`${key}.bbInfisicalReset`)).includes(
        "true",
      );
      {
        // Remove our reset immediately preceding our wrapper, retaining pre-existing
        // empty resets and helpers in their original order within this subsection.
        const remaining = [...helpers];
        let resetRemoved = false;
        for (let i = remaining.length - 1; i >= 0; i--) {
          if (remaining[i] !== helper) continue;
          remaining.splice(i, 1);
          if (resetOwned && remaining[i - 1] === "") {
            remaining.splice(i - 1, 1);
            resetRemoved = true;
            i--;
          }
        }
        if (resetOwned && !resetRemoved && !helpers.includes(helper)) {
          const lastReset = remaining.lastIndexOf("");
          if (lastReset >= 0) remaining.splice(lastReset, 1);
        }
        if (JSON.stringify(remaining) !== JSON.stringify(helpers)) {
          await git(["--unset-all", `${key}.helper`], true);
          for (const value of remaining)
            await git(["--add", `${key}.helper`, value]);
        }
        await remove(`${key}.bbInfisicalReset`, "true");
      }
      if ((await values(`${key}.bbInfisicalUseHttpPath`)).includes("true")) {
        const previous = await values(`${key}.useHttpPath`);
        const ours = previous.lastIndexOf("true");
        if (ours >= 0) {
          previous.splice(ours, 1);
          await git(["--unset-all", `${key}.useHttpPath`], true);
          for (const value of previous)
            await git(["--add", `${key}.useHttpPath`, value]);
        }
        await remove(`${key}.bbInfisicalUseHttpPath`, "true");
      }
    }
  }
  const generic = (await values("credential.helper")).includes(helper);
  const configured =
    action === "uninstall"
      ? []
      : [...owned, ...(generic ? ["generic credential.helper"] : [])];
  return {
    prefixes: configured,
    warnings: configured.map(
      (prefix) =>
        `Legacy Infisical git helper remains for ${prefix}; run doctor --uninstall-git-helper on this host`,
    ),
  };
}
