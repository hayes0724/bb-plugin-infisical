import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { homedir } from "node:os";
import { join } from "node:path";
import { hostContract } from "./src/host-contract";
import { configureGitHelper } from "./src/git-helper";
const path = () =>
  join(homedir(), ".local", "lib", "bb-infisical", "git-credential");
export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    uninstallGitHelper: async ({ prefixes }) =>
      configureGitHelper(path(), prefixes, "uninstall"),
    gitHelperStatus: async ({ prefixes }) =>
      configureGitHelper(path(), prefixes, "status"),
  },
});
