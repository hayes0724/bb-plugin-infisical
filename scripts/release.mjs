import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

export function bumpVersion(version, kind) {
  if (
    !/^\d+\.\d+\.\d+$/.test(version) ||
    !["patch", "minor", "major"].includes(kind)
  )
    throw Error("Expected a stable version and patch|minor|major");
  const parts = version.split(".").map(Number);
  const index = { major: 0, minor: 1, patch: 2 }[kind];
  parts[index]++;
  for (let i = index + 1; i < 3; i++) parts[i] = 0;
  return parts.join(".");
}
export function extractSection(changelog, version) {
  const heading = `## [${version}]`;
  const start = changelog
    .split("\n")
    .findIndex((line) => line === heading || line.startsWith(heading + " - "));
  if (start < 0) throw Error(`Missing changelog section ${version}`);
  const lines = changelog.split("\n").slice(start + 1);
  const end = lines.findIndex((line) => line.startsWith("## ["));
  return lines
    .slice(0, end < 0 ? undefined : end)
    .join("\n")
    .trim();
}
export function moveUnreleased(changelog, version, date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw Error("Expected YYYY-MM-DD");
  const notes = extractSection(changelog, "Unreleased");
  if (!notes) throw Error("Unreleased changelog is empty");
  if (changelog.includes(`## [${version}]`))
    throw Error("Version already in changelog");
  return changelog.replace(
    /^## \[Unreleased\]\s*$/m,
    `## [Unreleased]\n\n## [${version}] - ${date}`,
  );
}
/** "owner/repo" of a GitHub origin (HTTPS, scp-style or ssh:// URL). */
export function releaseRepo(origin) {
  let host, path;
  const scp = origin.match(/^(?:[^@/]+@)?([^/:]+):([^/].*)$/);
  if (scp && !origin.includes("://")) [, host, path] = scp;
  else {
    const url = new URL(origin);
    if (
      !["https:", "ssh:"].includes(url.protocol) ||
      url.password ||
      (url.protocol !== "ssh:" && url.username) ||
      url.search ||
      url.hash
    )
      throw Error("Unsupported origin");
    host = url.hostname;
    path = url.pathname.replace(/^\//, "");
  }
  if (host.toLowerCase() !== "github.com")
    throw Error("Expected a github.com origin");
  const parts = path.replace(/\.git$/, "").split("/");
  if (
    parts.length !== 2 ||
    parts.some((p) => !/^[\w.-]+$/.test(p) || p === "." || p === "..")
  )
    throw Error("Expected origin owner/repo");
  return parts.join("/");
}
export function dryRunPlan({ version, origin, publishOnly = false }) {
  const tag = `v${version}`;
  return [
    ...(publishOnly
      ? [`Verify existing ${tag} tag and package.json version at that tag`]
      : [
          "Verify main branch, clean tree, and origin/main equals HEAD (fetch origin first)",
          `Verify ${tag} does not exist, package/lock versions match and Unreleased notes are nonempty`,
          "Run npm test",
          "Run npm run build",
          "Verify checks left the tree clean",
          `Bump package.json and package-lock.json to ${version}`,
          `Move CHANGELOG Unreleased notes to ${version} with today's date`,
          "Stage package.json, package-lock.json and CHANGELOG.md",
          `Commit Release ${tag}`,
          `Create annotated tag ${tag}`,
          `Push main and ${tag} atomically to origin`,
        ]),
    `gh release create ${tag} --repo ${releaseRepo(origin)} with that tag's CHANGELOG section`,
  ];
}
const git = (...args) => {
  try {
    return execFileSync("git", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    throw Error(`git ${args[0]} failed`);
  }
};
/** Creates the GitHub release with the GitHub CLI, which handles auth. */
function publish(tag, origin, changelog) {
  const body = extractSection(changelog, tag.slice(1));
  try {
    execFileSync(
      "gh",
      [
        "release",
        "create",
        tag,
        "--repo",
        releaseRepo(origin),
        "--title",
        tag,
        "--verify-tag",
        "--notes-file",
        "-",
      ],
      { input: body, stdio: ["pipe", "inherit", "inherit"] },
    );
  } catch {
    throw Error(
      `GitHub release failed; check gh auth status, then retry npm run release:publish -- ${tag}`,
    );
  }
  console.log(`Published ${tag}`);
}
export async function main(argv = process.argv.slice(2)) {
  const dry = argv.includes("--dry-run");
  const args = argv.filter((a) => a !== "--dry-run");
  const publishOnly = args[0] === "publish";
  const value = args[publishOnly ? 1 : 0];
  if (
    args.length !== (publishOnly ? 2 : 1) ||
    (publishOnly && !/^v\d+\.\d+\.\d+$/.test(value))
  )
    throw Error(
      "Usage: release.mjs [publish] <patch|minor|major|vX.Y.Z> [--dry-run]",
    );
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  const origin = git("remote", "get-url", "origin");
  releaseRepo(origin); // Validate before any mutation.
  const version = publishOnly
    ? value.slice(1)
    : bumpVersion(pkg.version, value);
  const tag = `v${version}`;
  if (dry) {
    console.log(
      dryRunPlan({ version, origin, publishOnly }).join("\n"),
    );
    return;
  }
  if (publishOnly) {
    const taggedPkg = JSON.parse(git("show", `${tag}:package.json`));
    if (taggedPkg.version !== version)
      throw Error("Tag does not match package.json version");
    const changelog = git("show", `${tag}:CHANGELOG.md`);
    publish(tag, origin, changelog);
    return;
  }
  if (git("branch", "--show-current") !== "main")
    throw Error("Release requires main");
  if (git("status", "--porcelain"))
    throw Error("Release requires a clean tree");
  git("fetch", "origin");
  if (git("rev-parse", "HEAD") !== git("rev-parse", "refs/remotes/origin/main"))
    throw Error("main must be in sync with origin/main");
  if (git("tag", "--list", tag)) throw Error("Tag already exists; never retag");
  const changelog = moveUnreleased(
    readFileSync("CHANGELOG.md", "utf8"),
    version,
    new Date().toISOString().slice(0, 10),
  );
  const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
  if (lock.version !== pkg.version || lock.packages[""].version !== pkg.version)
    throw Error("Package lock version mismatch");
  console.log("Running tests and build");
  for (const command of [["test"], ["run", "build"]])
    execFileSync("npm", command, { stdio: "inherit" });
  // Refuse to include unexpected tracked or untracked output from checks.
  if (git("status", "--porcelain"))
    throw Error("Checks changed the working tree");
  pkg.version = lock.version = lock.packages[""].version = version;
  writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");
  writeFileSync("package-lock.json", JSON.stringify(lock, null, 2) + "\n");
  writeFileSync("CHANGELOG.md", changelog);
  git("add", "--", "package.json", "package-lock.json", "CHANGELOG.md");
  console.log(`Committing Release ${tag}`);
  git("commit", "-m", `Release ${tag}`);
  console.log(`Creating annotated tag ${tag}`);
  git("tag", "-a", tag, "-m", `Release ${tag}`);
  console.log(`Pushing main and ${tag}`);
  git("push", "--atomic", "origin", "main", tag);
  publish(tag, origin, changelog);
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    console.error(error.message);
    console.error(
      "Release failed; inspect git status before retrying. No tags are ever moved.",
    );
    process.exitCode = 1;
  });
}
