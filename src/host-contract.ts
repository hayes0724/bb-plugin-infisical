import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
const operation = {
  input: z.object({ prefixes: z.array(z.string()) }),
  output: z.object({
    prefixes: z.array(z.string()),
    warnings: z.array(z.string()),
  }),
};
export const hostContract = defineRpcContract({
  uninstallGitHelper: operation,
  gitHelperStatus: operation,
});
