import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { generateTypeId } from "../dist/index.js";

const identifier = /^[a-z_][a-z0-9_]*$/;

function quote(value) {
  if (!identifier.test(value)) throw new TypeError(`Unsupported PostgreSQL identifier: ${value}`);
  return `"${value}"`;
}

function tableName(schema, table) {
  return schema ? `${quote(schema)}.${quote(table)}` : quote(table);
}

function validateConfig(config) {
  if (!config || typeof config !== "object" || !Array.isArray(config.collections)) {
    throw new TypeError('Configuration must contain a "collections" array.');
  }
  if (
    config.schema !== undefined &&
    (!identifier.test(config.schema) || config.schema.length > 63)
  ) {
    throw new TypeError('"schema" must be a simple lowercase PostgreSQL identifier.');
  }
  const batchSize = config.batchSize ?? 250;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 5000) {
    throw new TypeError('"batchSize" must be an integer from 1 to 5000.');
  }
  const slugs = new Set();
  const tables = new Set();
  const prefixes = new Set();
  for (const collection of config.collections) {
    if (
      !collection ||
      typeof collection.slug !== "string" ||
      !identifier.test(collection.table) ||
      collection.table.length > 63 ||
      typeof collection.prefix !== "string" ||
      (collection.versionsTable !== undefined &&
        (!identifier.test(collection.versionsTable) || collection.versionsTable.length > 63))
    ) {
      throw new TypeError(
        "Each collection needs a slug, simple table name, prefix, and optional versionsTable.",
      );
    }
    // The TypeID codec allows an empty prefix, but a managed collection never does: the plugin and
    // the final validation reject prefixless identities, so they must not be written at all.
    if (collection.prefix === "") {
      throw new TypeError(
        `Collection "${collection.slug}" needs a non-empty prefix; managed TypeID collections cannot be prefixless.`,
      );
    }
    if (
      slugs.has(collection.slug) ||
      tables.has(collection.table) ||
      prefixes.has(collection.prefix)
    ) {
      throw new TypeError("Migration collection slugs, tables, and prefixes must be unique.");
    }
    slugs.add(collection.slug);
    tables.add(collection.table);
    prefixes.add(collection.prefix);
    generateTypeId(collection.prefix);
  }
  return { batchSize, schema: config.schema, collections: config.collections };
}

async function assertExistingValues(pool, collection, schema) {
  const documents = tableName(schema, collection.table);
  const expectedPattern = `^${collection.prefix}_[0-7][0-9a-hjkmnp-tv-z]{25}$`;
  const malformed = await pool.query(
    `SELECT id FROM ${documents} WHERE type_id IS NOT NULL AND type_id !~ $1 LIMIT 1`,
    [expectedPattern],
  );
  if (malformed.rows.length > 0) {
    throw new TypeError(
      `Collection "${collection.slug}" contains a TypeID with an invalid format or prefix. Resolve existing values before backfill.`,
    );
  }
  const duplicate = await pool.query(
    `SELECT type_id FROM ${documents} WHERE type_id IS NOT NULL GROUP BY type_id HAVING count(*) > 1 LIMIT 1`,
  );
  if (duplicate.rows.length > 0) {
    throw new TypeError(
      `Collection "${collection.slug}" contains duplicate type_id values. Resolve ownership before backfill.`,
    );
  }

  if (!collection.versionsTable) return;
  const versions = tableName(schema, collection.versionsTable);
  const conflict = await pool.query(
    `SELECT version.id
       FROM ${versions} version
       JOIN ${documents} document ON document.id = version.parent_id
      WHERE version.version_type_id IS NOT NULL
        AND (document.type_id IS NULL OR version.version_type_id <> document.type_id)
      LIMIT 1`,
  );
  if (conflict.rows.length > 0) {
    throw new TypeError(
      `Version table "${collection.versionsTable}" contains a type_id that conflicts with its document in collection "${collection.slug}". Resolve it before backfill.`,
    );
  }
}

async function fillDocuments(pool, collection, schema, batchSize) {
  const table = tableName(schema, collection.table);
  const idColumn = await pool.query(
    `SELECT pg_catalog.format_type(attribute.atttypid, attribute.atttypmod) AS id_type
       FROM pg_catalog.pg_attribute attribute
      WHERE attribute.attrelid = pg_catalog.to_regclass($1)
        AND attribute.attname = 'id'
        AND attribute.attnum > 0
        AND NOT attribute.attisdropped`,
    [table],
  );
  const idType = idColumn.rows[0]?.id_type;
  if (typeof idType !== "string") {
    throw new TypeError(
      `Collection "${collection.slug}" has no readable PostgreSQL id column in table ${table}.`,
    );
  }
  let assigned = 0;
  for (;;) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `SELECT id FROM ${table} WHERE type_id IS NULL ORDER BY id LIMIT $1 FOR UPDATE`,
        [batchSize],
      );
      if (rows.length > 0) {
        const values = Array.from({ length: rows.length }, (_, index) => {
          const idParameter = index * 2 + 1;
          const typeIdParameter = idParameter + 1;
          return `($${idParameter}::${idType}, $${typeIdParameter}::text)`;
        });
        const parameters = rows.flatMap(({ id }) => [id, generateTypeId(collection.prefix)]);
        const result = await client.query(
          `UPDATE ${table} AS document
             SET type_id = batch.type_id
            FROM (VALUES ${values.join(", ")}) AS batch(id, type_id)
           WHERE document.id = batch.id
             AND document.type_id IS NULL
           RETURNING document.id`,
          parameters,
        );
        if (result.rowCount !== rows.length) {
          throw new Error(
            `Concurrent change prevented identity assignment for collection "${collection.slug}".`,
          );
        }
      }
      await client.query("COMMIT");
      assigned += rows.length;
      if (rows.length === 0) break;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  return assigned;
}

async function fillVersions(pool, collection, schema, batchSize) {
  if (!collection.versionsTable) return 0;
  const versions = tableName(schema, collection.versionsTable);
  const documents = tableName(schema, collection.table);
  let updated = 0;
  for (;;) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query(
        `WITH batch AS (
           SELECT version.id, document.type_id
             FROM ${versions} version
             JOIN ${documents} document ON document.id = version.parent_id
            WHERE version.version_type_id IS DISTINCT FROM document.type_id
            ORDER BY version.id
            LIMIT $1
            FOR UPDATE OF version
         )
         UPDATE ${versions} version
            SET version_type_id = batch.type_id
           FROM batch
          WHERE version.id = batch.id
         RETURNING version.id`,
        [batchSize],
      );
      await client.query("COMMIT");
      updated += result.rows.length;
      if (result.rows.length === 0) break;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  return updated;
}

export async function backfillSecondaryTypeIds({ pool, config }) {
  const validated = validateConfig(config);
  for (const collection of validated.collections) {
    await assertExistingValues(pool, collection, validated.schema);
  }

  const results = [];
  for (const collection of validated.collections) {
    const assigned = await fillDocuments(pool, collection, validated.schema, validated.batchSize);
    const versionsUpdated = await fillVersions(
      pool,
      collection,
      validated.schema,
      validated.batchSize,
    );
    results.push({ slug: collection.slug, assigned, versionsUpdated });
  }
  for (const collection of validated.collections) {
    await assertExistingValues(pool, collection, validated.schema);
  }
  return results;
}

async function main() {
  const [configPath] = process.argv.slice(2);
  if (!configPath || process.argv.length !== 3) {
    throw new Error("Usage: node backfill-secondary.mjs <migration-config.json>");
  }
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL must point to the migration database.");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const adapterURL = import.meta.resolve("@payloadcms/db-postgres");
  const { Pool } = createRequire(adapterURL)("pg");
  const pool = new Pool({ connectionString, max: 2 });
  try {
    const results = await backfillSecondaryTypeIds({ pool, config });
    for (const result of results) {
      console.info(
        `${result.slug}: assigned ${result.assigned} document identities; updated ${result.versionsUpdated} version identities.`,
      );
    }
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : "Secondary TypeID backfill failed.");
    process.exitCode = 1;
  });
}
