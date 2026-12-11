// Test fixtures choose their own process config and config files. Preserve PATH
// and other runtime variables, but never inherit the caller's Git overrides.
export function isolatedGitEnv(base: NodeJS.ProcessEnv = process.env) {
  return Object.fromEntries(
    Object.entries(base).filter(([name]) => !/^GIT_CONFIG(?:_|$)/.test(name)),
  );
}
