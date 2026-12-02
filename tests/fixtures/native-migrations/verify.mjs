import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { isTypeId } from "@klnap/payload-typeid";
import { getPayload } from "payload";
import config from "./payload.config.ts";

const strategy = process.env.TYPEID_STRATEGY ?? "primary";
const schema = process.env.TYPEID_SCHEMA_NAME ?? "public";
const table = "typeid_acceptance_articles";
const quote = (value) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(value))
    throw new TypeError(`Unsupported fixture identifier: ${value}`);
  return `"${value}"`;
};
const relation = `${quote(schema)}.${quote(table)}`;
const payload = await getPayload({ config });
let verificationError;

try {
  const columns = await payload.db.pool.query(
    `SELECT a.attname, a.attnotnull, format_type(a.atttypid, a.atttypmod) AS data_type
       FROM pg_attribute a
      WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped`,
    [relation],
  );
  const identityColumn = strategy === "primary" ? "id" : "type_id";
  const identity = columns.rows.find(({ attname }) => attname === identityColumn);
  assert.ok(identity, `${identityColumn} column must exist`);
  assert.equal(identity.attnotnull, true, `${identityColumn} must be required`);
  assert.ok(
    ["text", "character varying"].includes(identity.data_type),
    "identity must use text-compatible storage",
  );
  if (strategy === "secondary") {
    const nativeID = columns.rows.find(({ attname }) => attname === "id");
    assert.ok(nativeID, "secondary mode must preserve the native id column");
    const nativeIDType = process.env.TYPEID_NATIVE_ID_TYPE ?? "serial";
    assert.equal(
      nativeID.data_type,
      nativeIDType === "uuid" ? "uuid" : "integer",
      `secondary mode must preserve the configured ${nativeIDType} native ID type`,
    );
  }
  if (process.env.MIGRATION_ACCEPTANCE_EXTRA_FIELD === "true") {
    assert.ok(columns.rows.some(({ attname }) => attname === "migration_marker"));
  }

  if (strategy === "secondary") {
    const versionTable = `_${table}_v`;
    const versions = await payload.db.pool.query(
      `SELECT a.attname, a.attnotnull
         FROM pg_attribute a
        WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped`,
      [`${quote(schema)}.${quote(versionTable)}`],
    );
    const versionIdentity = versions.rows.find(({ attname }) => attname === "version_type_id");
    assert.ok(versionIdentity, "version_type_id column must exist");
    assert.equal(versionIdentity.attnotnull, true, "version_type_id must be required");
    const versionIndexes = await payload.db.pool.query(
      `SELECT i.indisunique, a.attname AS key_column
         FROM pg_index i
         CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS key(attnum, ordinal)
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = key.attnum
          AND key.ordinal <= i.indnkeyatts
        WHERE i.indrelid = to_regclass($1)
        GROUP BY i.indexrelid, i.indisunique, a.attname`,
      [`${quote(schema)}.${quote(versionTable)}`],
    );
    assert.ok(
      versionIndexes.rows.every(
        ({ indisunique, key_column }) => !indisunique || key_column !== "version_type_id",
      ),
      "historical version identities must not have a document-unique index",
    );
    const indexes = await payload.db.pool.query(
      `SELECT i.indisunique, i.indisvalid, i.indisready, i.indpred, i.indexprs,
              i.indnkeyatts, i.indnatts, a.attname AS key_column
         FROM pg_index i
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
        WHERE i.indrelid = to_regclass($1)
        GROUP BY i.indexrelid, i.indisunique, i.indisvalid, i.indisready,
                 i.indnkeyatts, i.indnatts, i.indpred, i.indexprs, a.attname`,
      [relation],
    );
    assert.ok(
      indexes.rows.some(
        ({
          indisunique,
          indisvalid,
          indisready,
          indpred,
          indexprs,
          indnkeyatts,
          indnatts,
          key_column,
        }) =>
          indisunique &&
          indisvalid &&
          indisready &&
          Number(indnkeyatts) === 1 &&
          Number(indnatts) === 1 &&
          key_column === "type_id" &&
          indpred === null &&
          indexprs === null,
      ),
      `a valid unique document type_id index must exist; found ${JSON.stringify(indexes.rows)}`,
    );
  }

  const suffix = randomUUID();
  const created = await payload.create({
    collection: "articles",
    data: { title: `Migration fixture ${suffix}` },
    overrideAccess: true,
  });
  const createdIdentity = strategy === "primary" ? created.id : created.type_id;
  assert.equal(
    isTypeId(createdIdentity, "article"),
    true,
    "native Payload create should generate the configured identity",
  );
  if (strategy === "secondary") {
    const related = await payload.create({
      collection: "articles",
      data: { title: `Migration relationship ${suffix}`, related: created.id },
      overrideAccess: true,
    });
    const relatedID =
      typeof related.related === "object" && related.related !== null
        ? related.related.id
        : related.related;
    assert.equal(String(relatedID), String(created.id), "native relationships must use native IDs");
  }
  if (strategy === "secondary") {
    await payload.update({
      collection: "articles",
      id: created.id,
      data: { title: `Migration fixture update ${suffix}` },
      overrideAccess: true,
    });
    await payload.update({
      collection: "articles",
      id: created.id,
      data: { title: `Migration fixture draft ${suffix}` },
      draft: true,
      overrideAccess: true,
    });
    const versionRows = await payload.db.pool.query(
      `SELECT version_type_id FROM ${quote(schema)}.${quote(`_${table}_v`)} WHERE parent_id = $1`,
      [created.id],
    );
    assert.ok(versionRows.rows.length >= 2, "document lifecycle must persist multiple versions");
    assert.ok(versionRows.rows.every(({ version_type_id }) => version_type_id === created.type_id));
  }

  console.log(
    `Native migration fixture verified for ${strategy} (${process.env.TYPEID_NATIVE_ID_TYPE ?? "uuid"}).`,
  );
} catch (error) {
  verificationError = error;
} finally {
  await payload.db.destroy();
}

if (verificationError) {
  console.error(verificationError);
  process.exit(1);
}

// Payload 3.1.1's adapter destroy hook resets Drizzle state but leaves its pg pool open.
// This verifier is a short-lived child process with an isolated database, so exit after
// all assertions and adapter teardown have completed to release that process-owned pool.
process.exit(0);
