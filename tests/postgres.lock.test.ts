import { expect, test } from "bun:test";
import { withInstallationLock } from "../src/postgres/shared.ts";

function fakePool(failing: string[] = []) {
  const log: string[] = [];
  const pool = {
    query: async () => ({ rows: [] }),
    connect: async () => ({
      query: async (text: string) => {
        log.push(text);
        if (failing.some((prefix) => text.startsWith(prefix))) throw new Error(`failed: ${text}`);
        return { rows: [] };
      },
      release: (destroy?: boolean) => log.push(`release(${String(destroy)})`),
    }),
  };
  return { pool, log };
}

test("runs work inside one transaction holding a transaction-scoped advisory lock", async () => {
  const { pool, log } = fakePool();
  await expect(
    withInstallationLock(pool, "key", async (connection) => {
      await connection.query("WORK");
      return 7;
    }),
  ).resolves.toBe(7);
  expect(log).toEqual([
    "BEGIN ISOLATION LEVEL READ COMMITTED",
    "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
    "WORK",
    "COMMIT",
    "release(false)",
  ]);
});

test("rolls back and keeps the original error when work fails", async () => {
  const { pool, log } = fakePool();
  await expect(
    withInstallationLock(pool, "key", async () => {
      throw new Error("work failed");
    }),
  ).rejects.toThrow("work failed");
  expect(log.slice(-2)).toEqual(["ROLLBACK", "release(false)"]);
});

test("destroys the connection when rollback fails, without hiding the original error", async () => {
  const { pool, log } = fakePool(["ROLLBACK"]);
  await expect(
    withInstallationLock(pool, "key", async () => {
      throw new Error("work failed");
    }),
  ).rejects.toThrow("work failed");
  expect(log.at(-1)).toBe("release(true)");
});

test("treats a failed COMMIT as a failed installation", async () => {
  const { pool, log } = fakePool(["COMMIT"]);
  await expect(withInstallationLock(pool, "key", async () => 1)).rejects.toThrow(/COMMIT/);
  expect(log.slice(-2)).toEqual(["ROLLBACK", "release(false)"]);
});

test("destroys the connection when COMMIT and ROLLBACK both fail", async () => {
  const { pool, log } = fakePool(["COMMIT", "ROLLBACK"]);
  await expect(withInstallationLock(pool, "key", async () => 1)).rejects.toThrow(/COMMIT/);
  expect(log.at(-1)).toBe("release(true)");
});

test("rejects a pool that cannot check out connections", async () => {
  await expect(
    withInstallationLock({ query: async () => ({ rows: [] }) }, "key", async () => 1),
  ).rejects.toThrow(/checked-out connections/);
});
