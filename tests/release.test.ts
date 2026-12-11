import { test, expect } from "vitest";
import { isolatedGitEnv } from "./git-env";
// Plain Node module shared with the release CLI.
// @ts-expect-error release script intentionally has no TS build dependency
const release = await import("../scripts/release.mjs");
const { bumpVersion, moveUnreleased, extractSection, releaseRepo, dryRunPlan } =
  release;
test("bumps semver and rejects unsupported inputs", () => {
  expect(
    ["patch", "minor", "major"].map((k) => bumpVersion("1.2.3", k)),
  ).toEqual(["1.2.4", "1.3.0", "2.0.0"]);
  expect(() => bumpVersion("1.2.3", "next")).toThrow();
  expect(() => bumpVersion("bad", "patch")).toThrow();
});
test("moves and extracts only the selected changelog section", () => {
  const text =
    "# Changelog\n\n## [Unreleased]\n\n### Fixed\n- Thing\n\n## [1.0.0] - 2026-11-21\n\n- First\n";
  const next = moveUnreleased(text, "1.0.1", "2026-11-22");
  expect(extractSection(next, "Unreleased")).toBe("");
  expect(extractSection(next, "1.0.1")).toBe("### Fixed\n- Thing");
  expect(extractSection(next, "1.0.0")).toBe("- First");
  expect(next).toContain("## [1.0.1] - 2026-11-22");
  expect(() => moveUnreleased(next, "1.0.2", "2026-11-22")).toThrow();
  expect(() => extractSection(text, "9.0.0")).toThrow();
});
test.each([
  "https://github.com/owner/bb-plugin-infisical.git",
  "https://github.com/owner/bb-plugin-infisical",
  "git@github.com:owner/bb-plugin-infisical.git",
  "ssh://git@github.com/owner/bb-plugin-infisical.git",
])("derives the GitHub repo from %s", (origin) => {
  expect(releaseRepo(origin)).toBe("owner/bb-plugin-infisical");
});
test.each([
  "https://git.example.com/owner/repo.git",
  "https://user:secret@github.com/owner/repo.git",
  "https://github.com/owner/repo/extra.git",
  "http://github.com/owner/repo.git",
])("refuses origin %s", (origin) => {
  expect(() => releaseRepo(origin)).toThrow();
});
test("dry-run plans every release step and separate publication", () => {
  const input = {
    version: "1.0.1",
    origin: "https://github.com/owner/bb-plugin-infisical.git",
  };
  const plan = dryRunPlan(input).join("\n");
  for (const step of [
    "main branch",
    "npm test",
    "npm run build",
    "package-lock.json",
    "CHANGELOG",
    "Commit Release v1.0.1",
    "annotated tag",
    "atomically",
    "gh release create v1.0.1 --repo owner/bb-plugin-infisical",
  ])
    expect(plan).toContain(step);
  const publish = dryRunPlan({ ...input, publishOnly: true }).join("\n");
  expect(publish).toContain(
    "gh release create v1.0.1 --repo owner/bb-plugin-infisical",
  );
  expect(publish).not.toContain("Commit");
});

test("actual dry-run CLI leaves package, changelog and git state unchanged", async () => {
  const { execFileSync } = await import("node:child_process");
  const { writeFileSync, readFileSync } = await import("node:fs");
  const { join, resolve } = await import("node:path");
  const { tempDir } = await import("./temp");
  const dir = await tempDir();
  const env: NodeJS.ProcessEnv = {
    ...isolatedGitEnv(),
    HOME: dir,
    GIT_CONFIG_GLOBAL: join(dir, ".gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env, encoding: "utf8" });
  git("init", "-b", "main");
  git(
    "remote",
    "add",
    "origin",
    "https://github.com/owner/bb-plugin-infisical.git",
  );
  writeFileSync(join(dir, "package.json"), '{"version":"1.0.0"}\n');
  writeFileSync(join(dir, "CHANGELOG.md"), "## [Unreleased]\n\n- Example\n");
  const before = git("status", "--porcelain");
  const result = execFileSync(
    process.execPath,
    [resolve("scripts/release.mjs"), "patch", "--dry-run"],
    { cwd: dir, env, encoding: "utf8" },
  );
  expect(result).toContain("Commit Release v1.0.1");
  expect(git("status", "--porcelain")).toBe(before);
  expect(git("tag", "--list")).toBe("");
  expect(readFileSync(join(dir, "package.json"), "utf8")).toBe(
    '{"version":"1.0.0"}\n',
  );
  expect(readFileSync(join(dir, "CHANGELOG.md"), "utf8")).toBe(
    "## [Unreleased]\n\n- Example\n",
  );
});
