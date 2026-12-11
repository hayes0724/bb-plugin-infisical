import { test, expect, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp";
import { configureGitHelper, helperValue } from "../src/git-helper";
import { gitEnvironment } from "../src/git-env";
import { isolatedGitEnv } from "./git-env";
afterEach(() => vi.unstubAllEnvs());
const items = (owner = "Team") => [
  { gitMappings: [{ match: `git.test/${owner}` }] },
];
async function fixture() {
  const home = await tempDir();
  const env = {
    ...isolatedGitEnv(),
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_GLOBAL: join(home, "global"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    BB_CLI: join(home, "fake bb"),
  };
  const git = (...args: string[]) =>
    execFileSync("git", ["config", "--global", ...args], {
      env,
      encoding: "utf8",
    });
  writeFileSync(
    env.BB_CLI,
    '#!/bin/sh\nprintf "username=agent\\npassword=token\\n"\nprintf "%s\\n" "$@" > "$HOME/args"\n',
    { mode: 0o700 },
  );
  const normal = join(home, "normal");
  writeFileSync(
    normal,
    '#!/bin/sh\ncat >/dev/null\nprintf "username=someone\\npassword=personal\\n"\n',
    { mode: 0o700 },
  );
  // Always reset Apple's built-in keychain before any test helper.
  git("--add", "credential.helper", "");
  git("--add", "credential.helper", helperValue(normal));
  git("--add", "credential.https://github.com.helper", "");
  git("--add", "credential.https://github.com.helper", helperValue(normal));
  const fill = (path: string, extra = {}, host = "git.test") =>
    execFileSync("git", ["credential", "fill"], {
      env: { ...env, ...extra },
      cwd: home,
      input: `protocol=https\nhost=${host}\npath=${path}\n\n`,
      encoding: "utf8",
    });
  return { home, env, git, fill };
}
test("git fixtures ignore inherited process config and config-file overrides", async () => {
  const inherited = {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "x.y",
    GIT_CONFIG_VALUE_0: "z",
    GIT_CONFIG_KEY_1: "x.y",
    GIT_CONFIG_VALUE_1: "z",
    GIT_CONFIG_PARAMETERS: "'credential.helper=inherited-helper-must-not-run'",
    GIT_CONFIG_GLOBAL: "/nonexistent/inherited-global",
    GIT_CONFIG_SYSTEM: "/nonexistent/inherited-system",
  };
  for (const [name, value] of Object.entries(inherited))
    vi.stubEnv(name, value);
  const f = await fixture();
  expect(process.env.GIT_CONFIG_COUNT).toBe("2");
  for (const name of Object.keys(inherited)) {
    if (name === "GIT_CONFIG_GLOBAL") continue;
    expect(f.env).not.toHaveProperty(name);
  }
  expect(f.env.GIT_CONFIG_GLOBAL).toBe(join(f.home, "global"));
  const plan = gitEnvironment(items(), f.env);
  expect(plan.warnings).toEqual([]);
  expect(plan.env.GIT_CONFIG_COUNT).toBe("2");
  expect(f.fill("Team/repo", plan.env)).toContain("password=token");
  expect(f.fill("Other/repo", plan.env)).toContain("password=personal");
  expect(f.fill("Team/repo")).toContain("password=personal");
});
test("per-process config overrides mapped owners only, no files changed, and store/erase emit nothing", async () => {
  const f = await fixture();
  const before = f.git("--list");
  const plan = gitEnvironment(items(), f.env);
  expect(plan.warnings).toEqual([]);
  expect(f.fill("Team/repo", plan.env)).toContain("password=token");
  expect(f.fill("BB/repo", plan.env)).toContain("password=personal");
  expect(f.fill("team/repo", plan.env)).toContain("password=personal");
  expect(f.fill("Team-other/repo", plan.env)).toContain("password=personal");
  expect(f.fill("Team/repo", plan.env, "github.com")).toContain(
    "password=personal",
  );
  expect(f.fill("Team/repo")).toContain("password=personal");
  expect(f.git("--list")).toBe(before);
  for (const action of ["store", "erase"]) {
    const result = execFileSync(
      "sh",
      ["-c", plan.env.GIT_CONFIG_VALUE_1.slice(1) + " " + action],
      { env: f.env, input: "", encoding: "utf8" },
    );
    expect(result).toBe("");
  }
});
test("append existing captured pairs and preserve their values", async () => {
  const f = await fixture();
  const base = {
    ...f.env,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "test.existing",
    GIT_CONFIG_VALUE_0: "kept",
  };
  const plan = gitEnvironment(items(), base);
  expect(plan.env.GIT_CONFIG_COUNT).toBe("3");
  expect(plan.env.GIT_CONFIG_VALUE_0).toBe("kept");
  expect(plan.env.GIT_CONFIG_VALUE_1).toBe("");
  expect(plan.warnings.length).toBe(1);
  expect(f.fill("Team/repo", plan.env)).toContain("password=token");
});
test("provider budget emits full config or none, and rejects incomplete captures and wildcard mappings", () => {
  expect(Object.keys(gitEnvironment(items(), {}, 6).env)).toHaveLength(6);
  expect(gitEnvironment(items(), {}, 5).env).toEqual({});
  expect(gitEnvironment(items(), {}, 5).warnings.join("")).toContain(
    "32-entry",
  );
  expect(gitEnvironment(items(), { GIT_CONFIG_COUNT: "1" }).env).toEqual({});
  expect(gitEnvironment(items("*"), {}).env).toEqual({});
});
test("shell-quotes odd valid owner names without executing their punctuation", async () => {
  const f = await fixture();
  const owner = "we'rd;$(echo-owned)";
  const plan = gitEnvironment(items(owner), f.env);
  expect(plan.warnings).toEqual([]);
  expect(f.fill(owner + "/repo", plan.env)).toContain("password=token");
  const { readFileSync } = await import("node:fs");
  expect(readFileSync(join(f.home, "args"), "utf8")).toContain(
    "--path\n" + owner + "\n",
  );
});
test("uninstall removes generic, host and prefix legacy shapes only by exact ownership", async () => {
  const f = await fixture();
  const path = join(f.home, "old wrapper");
  const before = f.git("--list");
  f.git("--add", "credential.helper", helperValue(path));
  f.git("--add", "credential.https://git.test.helper", helperValue(path));
  f.git("--add", "credential.https://git.test.useHttpPath", "true");
  f.git("--add", "credential.https://git.test.bbInfisicalUseHttpPath", "true");
  f.git("--add", "credential.https://git.test/Team.helper", "");
  f.git("--add", "credential.https://git.test/Team.helper", helperValue(path));
  f.git("--add", "credential.https://git.test/Team.bbInfisicalReset", "true");
  f.git("--add", "credential.https://git.test/Team.useHttpPath", "true");
  f.git(
    "--add",
    "credential.https://git.test/Team.bbInfisicalUseHttpPath",
    "true",
  );
  expect(
    (await configureGitHelper(path, [], "status", f.env)).warnings,
  ).toHaveLength(3);
  await configureGitHelper(path, [], "uninstall", f.env);
  expect(f.git("--list")).toBe(before);
  await configureGitHelper(path, [], "uninstall", f.env);
  expect(f.git("--list")).toBe(before);
});
