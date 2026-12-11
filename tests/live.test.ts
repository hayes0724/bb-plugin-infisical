import { expect, test } from "vitest";
import { Client } from "../src/engine";
const env = process.env;
const required = [
  "SITE_URL",
  "CLIENT_ID",
  "CLIENT_SECRET",
  "PROJECT_ID",
  "ENVIRONMENT",
];
test.skipIf(!required.every((k) => env[`INFISICAL_LIVE_TEST_${k}`]))(
  "optional dedicated live identity",
  async () => {
    const client = new Client();
    const result = await client.secrets({
      name: "live",
      siteUrl: env.INFISICAL_LIVE_TEST_SITE_URL!,
      scope: { kind: "global" },
      clientId: env.INFISICAL_LIVE_TEST_CLIENT_ID!,
      clientSecret: env.INFISICAL_LIVE_TEST_CLIENT_SECRET!,
      clientSecretExpiresAt: "2099-01-01",
      infisicalProjectId: env.INFISICAL_LIVE_TEST_PROJECT_ID!,
      environment: env.INFISICAL_LIVE_TEST_ENVIRONMENT!,
      secretPaths: [env.INFISICAL_LIVE_TEST_PATH ?? "/"],
      readable: true,
      autoInject: false,
      gitMappings: [],
    });
    expect(typeof result).toBe("object");
  },
);
