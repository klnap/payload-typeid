import assert from "node:assert/strict";
import { getPayload } from "payload";
import config from "../src/payload.config.ts";

const expected = process.env.PAYLOAD_ACCEPTANCE_MIGRATION;
assert.ok(
  expected && expected.length >= 8,
  "Set PAYLOAD_ACCEPTANCE_MIGRATION to the exact native migration name applied to this database",
);

const payload = await getPayload({ config });
try {
  const { docs } = await payload.find({
    collection: "payload-migrations",
    depth: 0,
    limit: 500,
    pagination: false,
    overrideAccess: true,
  });
  const names = docs.map(({ name }) => String(name));
  assert.ok(names.length > 0, "Payload has no recorded native migrations");
  assert.ok(
    names.includes(expected),
    `Payload did not record the exact expected migration "${expected}". Applied names: ${names.join(", ")}`,
  );
  console.log(`Verified exact native Payload migration record "${expected}".`);
} finally {
  await payload.db.destroy();
}
