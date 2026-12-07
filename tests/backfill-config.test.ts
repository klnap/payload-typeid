import { expect, test } from "bun:test";
// @ts-expect-error The operator script is plain JavaScript without declarations.
import { backfillSecondaryTypeIds } from "../migrations/backfill-secondary.mjs";
import { generateTypeId } from "../src/index.ts";

// Any use of the pool counts: invalid configuration must be rejected before the first query.
function untouchedPool() {
  const calls: string[] = [];
  const pool = {
    query: async (text: string) => {
      calls.push(text);
      return { rows: [] };
    },
    connect: async () => {
      calls.push("connect");
      throw new Error("connect must not be called");
    },
  };
  return { pool, calls };
}

const valid = { slug: "authors", table: "authors", prefix: "author" };

const invalid: Array<[string, unknown, RegExp]> = [
  [
    "empty prefix after a valid collection",
    [valid, { slug: "notes", table: "notes", prefix: "" }],
    /non-empty prefix/,
  ],
  ["empty prefix on the only collection", [{ ...valid, prefix: "" }], /non-empty prefix/],
  [
    "uppercase prefix",
    [valid, { slug: "notes", table: "notes", prefix: "Note" }],
    /Invalid TypeID prefix/,
  ],
  [
    "trailing underscore prefix",
    [valid, { slug: "notes", table: "notes", prefix: "note_" }],
    /Invalid TypeID prefix/,
  ],
  ["duplicate prefix", [valid, { slug: "notes", table: "notes", prefix: "author" }], /unique/],
];

for (const [name, collections, message] of invalid) {
  test(`backfill rejects ${name} without touching the database`, async () => {
    const { pool, calls } = untouchedPool();
    await expect(backfillSecondaryTypeIds({ pool, config: { collections } })).rejects.toThrow(
      message,
    );
    expect(calls).toEqual([]);
  });
}

test("the public codec still supports an empty prefix", () => {
  expect(generateTypeId("")).toMatch(/^[0-7][0-9a-hjkmnp-tv-z]{25}$/);
});
