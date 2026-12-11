import { open } from "node:fs/promises";
/** Audit reads are bounded even after years of command use. Ignore a partial first line. */
export async function recentUse(
  path: string,
): Promise<Record<string, unknown>[]> {
  try {
    const file = await open(path, "r");
    try {
      const { size } = await file.stat(),
        start = Math.max(0, size - 65536);
      const buffer = Buffer.alloc(size - start);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
      const lines = buffer
        .subarray(0, bytesRead)
        .toString("utf8")
        .trimEnd()
        .split("\n");
      if (start > 0) lines.shift();
      return lines
        .slice(-20)
        .reverse()
        .flatMap((line) => {
          try {
            const value = JSON.parse(line);
            return value && typeof value === "object" && !Array.isArray(value)
              ? [value]
              : [];
          } catch {
            return [];
          }
        });
    } finally {
      await file.close();
    }
  } catch {
    return [];
  }
}
