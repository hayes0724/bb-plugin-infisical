import { tempDir } from "./temp";
import { expect, test } from "vitest";
import { wrapperSource } from "../src/git-helper";
import { spawnSync } from "node:child_process";
import { writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
test("git multiline stdin is parsed locally and forwarded as argv", async () => {
  const dir = await tempDir();
  try {
    writeFileSync(join(dir, "bb"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', {
      mode: 0o700,
    });
    const r = spawnSync("sh", ["-c", wrapperSource, "helper", "get"], {
      input: "protocol=https\nhost=git.example\npath=owner/repo\n\n",
      env: { ...process.env, PATH: dir + ":" + process.env.PATH },
      encoding: "utf8",
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(
      "infisical\ngit-credential\nget\n--protocol\nhttps\n--host\ngit.example\n--path\nowner/repo\n",
    );
  } finally {
    rmSync(dir, { recursive: true });
  }
});
