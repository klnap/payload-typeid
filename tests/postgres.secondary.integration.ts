import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { postgresAdapter } from "@payloadcms/db-postgres";
import { Pool } from "pg";
import { buildConfig, getPayload } from "payload";
import { generateTypeId, isTypeId, typeId } from "@klnap/payload-typeid";

const databaseURL = process.env.PAYLOAD_TYPEID_TEST_DATABASE_URL;
if (!databaseURL) {
  throw new Error(
    "PAYLOAD_TYPEID_TEST_DATABASE_URL must point to a disposable PostgreSQL database.",
  );
}

const schemaName = `typeid_secondary_${process.pid}`;
const freshSchemaName = `${schemaName}_fresh`;
const articleTable = "typeid_secondary_articles";
const authorTable = "typeid_secondary_authors";
const versionTable = "_typeid_secondary_articles_v";
const quoteIdentifier = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;
const qualified = (table: string) => `${quoteIdentifier(schemaName)}.${quoteIdentifier(table)}`;

type Queryable = {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: T[]; rowCount?: number | null }>;
};
type ConnectedClient = Queryable & { release(): void };
type PoolLike = Queryable & { connect(): Promise<ConnectedClient> };

function firstRow<T>(rows: T[], label: string): T {
  const row = rows[0];
  if (row === undefined) {
    throw new Error(`Expected ${label} query to return a row.`);
  }
  return row;
}

let legacyPayload: Awaited<ReturnType<typeof getPayload>> | undefined;
let secondaryPayload: Awaited<ReturnType<typeof getPayload>> | undefined;
let freshSecondaryPayload: Awaited<ReturnType<typeof getPayload>> | undefined;
const cleanupPool = new Pool({ connectionString: databaseURL });

const commonCollections = () => [
  {
    slug: "existing-authors",
    dbName: authorTable,
    fields: [{ name: "name", type: "text" as const, required: true }],
  },
  {
    slug: "existing-articles",
    dbName: articleTable,
    versions: { drafts: { autosave: true }, maxPerDoc: 20 },
    fields: [
      { name: "title", type: "text" as const, required: true, localized: true },
      {
        name: "author",
        type: "relationship" as const,
        relationTo: "existing-authors",
        required: true,
      },
    ],
  },
];

function makeConfig(strategy: "legacy" | "secondary", idType: "serial" | "uuid" = "serial") {
  return buildConfig({
    secret: "payload-typeid-secondary-integration-only",
    localization: { locales: ["en", "fr"], defaultLocale: "en" },
    collections: commonCollections(),
    plugins:
      strategy === "secondary"
        ? [
            typeId({
              strategy: "secondary",
              collections: { "existing-authors": "author", "existing-articles": "article" },
            }),
          ]
        : [],
    db: postgresAdapter({
      idType,
      schemaName,
      push: strategy === "legacy",
      pool: { connectionString: databaseURL },
    }),
    typescript: { autoGenerate: false },
  });
}

async function finalizeSecondarySchema(
  pool: PoolLike,
  table: string,
  versionsTable?: string,
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`ALTER TABLE ${qualified(table)} ALTER COLUMN type_id SET NOT NULL`);
    if (versionsTable) {
      await client.query(
        `ALTER TABLE ${qualified(versionsTable)} ALTER COLUMN version_type_id SET NOT NULL`,
      );
    }
    await client.query(
      `CREATE UNIQUE INDEX ${quoteIdentifier(`${table}_type_id_idx`)} ON ${qualified(table)} (type_id)`,
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function runSecondaryBackfill(config: {
  schema: string;
  batchSize: number;
  collections: Array<{ slug: string; table: string; prefix: string; versionsTable?: string }>;
}): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const directory = await mkdtemp(join(tmpdir(), "payload-typeid-secondary-"));
  const configPath = join(directory, "migration.json");
  await writeFile(configPath, JSON.stringify(config));
  try {
    const processResult = spawnSync(
      process.execPath,
      [
        fileURLToPath(
          new URL(
            "../migrations/backfill-secondary.mjs",
            import.meta.resolve("@klnap/payload-typeid"),
          ),
        ),
        configPath,
      ],
      { encoding: "utf8", timeout: 30000, env: { ...process.env, DATABASE_URL: databaseURL } },
    );
    return {
      status: processResult.status,
      stdout: processResult.stdout,
      stderr: processResult.stderr,
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

afterAll(async () => {
  await secondaryPayload?.db.destroy?.();
  await freshSecondaryPayload?.db.destroy?.();
  await legacyPayload?.db.destroy?.();
  await cleanupPool.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schemaName)} CASCADE`);
  await cleanupPool.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(freshSchemaName)} CASCADE`);
  await cleanupPool.end();
});

test("fresh Secondary schema push generates required document and version identity columns", async () => {
  freshSecondaryPayload = await getPayload({
    config: buildConfig({
      secret: "payload-typeid-secondary-integration-only",
      localization: { locales: ["en", "fr"], defaultLocale: "en" },
      collections: commonCollections(),
      plugins: [
        typeId({
          strategy: "secondary",
          collections: { "existing-authors": "author", "existing-articles": "article" },
        }),
      ],
      db: postgresAdapter({
        idType: "serial",
        schemaName: freshSchemaName,
        push: true,
        pool: { connectionString: databaseURL },
      }),
      typescript: { autoGenerate: false },
    }),
    key: `typeid-secondary-fresh-${process.pid}`,
  });
  const pool = (freshSecondaryPayload.db as unknown as { pool: PoolLike }).pool;
  const columns = await pool.query<{
    table_name: string;
    column_name: string;
    is_nullable: string;
  }>(
    `SELECT table_name, column_name, is_nullable FROM information_schema.columns
      WHERE table_schema = $1 AND (column_name = 'type_id' OR column_name = 'version_type_id')`,
    [freshSchemaName],
  );
  expect(columns.rows).toContainEqual({
    table_name: "typeid_secondary_authors",
    column_name: "type_id",
    is_nullable: "NO",
  });
  expect(columns.rows).toContainEqual({
    table_name: "typeid_secondary_articles",
    column_name: "type_id",
    is_nullable: "NO",
  });
  expect(columns.rows).toContainEqual({
    table_name: "_typeid_secondary_articles_v",
    column_name: "version_type_id",
    is_nullable: "NO",
  });

  const author = await freshSecondaryPayload.create({
    collection: "existing-authors",
    data: { name: "Fresh author" },
    overrideAccess: true,
  });
  const article = await freshSecondaryPayload.create({
    collection: "existing-articles",
    data: { title: "Fresh article", author: author.id },
    overrideAccess: true,
    draft: true,
  });
  expect(isTypeId(article.type_id, "article")).toBe(true);
  const relatedAuthorId =
    typeof article.author === "object" && article.author !== null
      ? article.author.id
      : article.author;
  expect(relatedAuthorId).toBe(author.id);
});

test("secondary strategy adopts existing serial documents without changing native identity", async () => {
  legacyPayload = await getPayload({
    config: await makeConfig("legacy"),
    key: `typeid-secondary-legacy-${process.pid}`,
  });
  const legacyPool = (legacyPayload.db as unknown as { pool: PoolLike }).pool;

  const author = await legacyPayload.create({
    collection: "existing-authors",
    data: { name: "Existing Author" },
    overrideAccess: true,
  });
  await legacyPayload.create({
    collection: "existing-authors",
    data: { name: "Second Existing Author" },
    overrideAccess: true,
  });
  await legacyPayload.create({
    collection: "existing-authors",
    data: { name: "Third Existing Author" },
    overrideAccess: true,
  });
  const article = await legacyPayload.create({
    collection: "existing-articles",
    data: { title: "English title", author: author.id, _status: "published" },
    locale: "en",
    overrideAccess: true,
  });
  await legacyPayload.update({
    collection: "existing-articles",
    id: article.id,
    data: { title: "Updated title" },
    locale: "en",
    overrideAccess: true,
  });
  const draftOnly = await legacyPayload.create({
    collection: "existing-articles",
    data: { title: "Draft only", author: author.id },
    draft: true,
    locale: "en",
    overrideAccess: true,
  });
  const articleBeforeMigration = await legacyPayload.findByID({
    collection: "existing-articles",
    id: article.id,
    locale: "en",
    depth: 0,
    overrideAccess: true,
  });
  const draftBeforeMigration = await legacyPayload.findByID({
    collection: "existing-articles",
    id: draftOnly.id,
    draft: true,
    locale: "en",
    depth: 0,
    overrideAccess: true,
  });

  const originalRows = await legacyPool.query<{
    id: number;
    author_id: number;
  }>(
    `SELECT id, author_id FROM ${qualified(articleTable)} WHERE id = ANY($1::integer[]) ORDER BY id`,
    [[article.id, draftOnly.id]],
  );
  expect(originalRows.rows).toHaveLength(2);
  expect(
    originalRows.rows.every(({ id, author_id }) => Number.isInteger(id) && author_id === author.id),
  ).toBe(true);
  const originalIds = originalRows.rows.map(({ id }) => id);
  const version = await legacyPool.query<{ id: number }>(
    `SELECT id FROM ${qualified(versionTable)} WHERE parent_id = $1 ORDER BY updated_at ASC LIMIT 1`,
    [article.id],
  );
  expect(version.rows).toHaveLength(1);
  const versionCount = await legacyPool.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM ${qualified(versionTable)} WHERE parent_id = $1`,
    [article.id],
  );

  await legacyPool.query(
    `ALTER TABLE ${qualified(articleTable)} ADD COLUMN IF NOT EXISTS type_id text`,
  );
  await legacyPool.query(
    `ALTER TABLE ${qualified(authorTable)} ADD COLUMN IF NOT EXISTS type_id text`,
  );
  await legacyPool.query(
    `ALTER TABLE ${qualified(versionTable)} ADD COLUMN IF NOT EXISTS version_type_id text`,
  );

  const preservedID = generateTypeId("article");
  await legacyPool.query(`UPDATE ${qualified(articleTable)} SET type_id = $1 WHERE id = $2`, [
    preservedID,
    article.id,
  ]);
  const secondAuthor = await legacyPool.query<{ id: number }>(
    `SELECT id FROM ${qualified(authorTable)} WHERE id <> $1 ORDER BY id LIMIT 1`,
    [author.id],
  );

  await legacyPool.query(`CREATE FUNCTION ${qualified("fail_typeid_backfill")}() RETURNS trigger
    LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.id = ${firstRow(secondAuthor.rows, "second author").id} AND NEW.type_id IS NOT NULL AND OLD.type_id IS NULL THEN
        RAISE EXCEPTION 'injected backfill interruption';
      END IF;
      RETURN NEW;
    END $$`);
  await legacyPool.query(`CREATE TRIGGER fail_typeid_backfill BEFORE UPDATE OF type_id
    ON ${qualified(authorTable)} FOR EACH ROW EXECUTE FUNCTION ${qualified("fail_typeid_backfill")}()`);
  const migrationConfig = {
    schema: schemaName,
    batchSize: 1,
    collections: [
      {
        slug: "existing-articles",
        table: articleTable,
        prefix: "article",
        versionsTable: versionTable,
      },
      { slug: "existing-authors", table: authorTable, prefix: "author" },
    ],
  };
  const interrupted = await runSecondaryBackfill(migrationConfig);
  expect(interrupted.status).not.toBe(0);
  const partial = await legacyPool.query<{ type_id: string | null }>(
    `SELECT type_id FROM ${qualified(authorTable)} ORDER BY id`,
  );
  expect(partial.rows.filter(({ type_id }) => type_id !== null)).toHaveLength(1);
  const versionBackfill = await legacyPool.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM ${qualified(versionTable)} WHERE version_type_id IS NULL`,
  );
  expect(versionBackfill.rows[0]?.count).toBe(0);
  await legacyPool.query(`DROP TRIGGER fail_typeid_backfill ON ${qualified(authorTable)}`);
  await legacyPool.query(`DROP FUNCTION ${qualified("fail_typeid_backfill")}()`);

  const completed = await runSecondaryBackfill(migrationConfig);
  expect(completed.status).toBe(0);
  expect(completed.stdout).toContain("existing-articles: assigned 0 document identities");
  expect(completed.stdout).toContain("existing-authors: assigned 2 document identities");
  const resumed = await runSecondaryBackfill(migrationConfig);
  expect(resumed.status).toBe(0);
  expect(resumed.stdout).toContain("existing-articles: assigned 0 document identities");
  expect(resumed.stdout).toContain("existing-authors: assigned 0 document identities");

  const authorIdentity = await legacyPool.query<{ type_id: string }>(
    `SELECT type_id FROM ${qualified(authorTable)} WHERE id = $1`,
    [author.id],
  );
  const secondAuthorIdentity = await legacyPool.query<{ type_id: string }>(
    `SELECT type_id FROM ${qualified(authorTable)} WHERE id = $1`,
    [firstRow(secondAuthor.rows, "second author").id],
  );
  await legacyPool.query(`UPDATE ${qualified(authorTable)} SET type_id = $1 WHERE id = $2`, [
    firstRow(authorIdentity.rows, "author identity").type_id,
    firstRow(secondAuthor.rows, "second author").id,
  ]);
  await expect(finalizeSecondarySchema(legacyPool, authorTable)).rejects.toThrow();
  const rolledBackGuards = await legacyPool.query<{
    nullable: string;
    unique_count: number;
  }>(
    `SELECT c.is_nullable AS nullable,
            (SELECT count(*)::int FROM pg_indexes i
              WHERE i.schemaname = $1 AND i.tablename = $2 AND i.indexdef ILIKE '%UNIQUE%' AND i.indexdef ILIKE '%(type_id)%') AS unique_count
       FROM information_schema.columns c
      WHERE c.table_schema = $1 AND c.table_name = $2 AND c.column_name = 'type_id'`,
    [schemaName, authorTable],
  );
  expect(rolledBackGuards.rows[0]).toMatchObject({
    nullable: "YES",
    unique_count: 0,
  });
  await legacyPool.query(`UPDATE ${qualified(authorTable)} SET type_id = $1 WHERE id = $2`, [
    firstRow(secondAuthorIdentity.rows, "second author identity").type_id,
    firstRow(secondAuthor.rows, "second author").id,
  ]);
  await finalizeSecondarySchema(legacyPool, articleTable, versionTable);
  await finalizeSecondarySchema(legacyPool, authorTable);

  const beforeActivation = await legacyPool.query<{
    id: number;
    type_id: string;
    author_id: number;
  }>(`SELECT id, type_id, author_id FROM ${qualified(articleTable)} ORDER BY id`);
  expect(beforeActivation.rows.map(({ id }) => id)).toEqual(originalIds);
  expect(beforeActivation.rows.find(({ id }) => id === article.id)?.type_id).toBe(preservedID);
  expect(beforeActivation.rows.every(({ type_id }) => isTypeId(type_id, "article"))).toBe(true);

  await legacyPayload.db.destroy?.();
  legacyPayload = undefined;

  secondaryPayload = await getPayload({
    config: await makeConfig("secondary"),
    key: `typeid-secondary-managed-${process.pid}`,
  });
  const secondaryPool = (secondaryPayload.db as unknown as { pool: PoolLike }).pool;
  expect(
    secondaryPayload.collections["existing-articles"].config.fields
      .filter((field) => "name" in field)
      .map((field) => field.name),
  ).toContain("type_id");
  const migrated = await secondaryPayload.find({
    collection: "existing-articles",
    where: { type_id: { equals: preservedID } },
    limit: 1,
    depth: 0,
    overrideAccess: true,
  });
  expect(migrated.docs).toHaveLength(1);
  expect(migrated.docs[0]?.id).toBe(article.id);
  expect(migrated.docs[0]?.author).toBe(author.id);
  expect(migrated.docs[0]?.type_id).toBe(preservedID);
  expect(migrated.docs[0]?.title).toBe(articleBeforeMigration.title);
  expect(migrated.docs[0]?._status).toBe(articleBeforeMigration._status);
  const restoredDraft = await secondaryPayload.findByID({
    collection: "existing-articles",
    id: draftOnly.id,
    draft: true,
    locale: "en",
    depth: 0,
    overrideAccess: true,
  });
  expect(restoredDraft.id).toBe(draftBeforeMigration.id);
  expect(restoredDraft.author).toBe(draftBeforeMigration.author);
  expect(restoredDraft.title).toBe(draftBeforeMigration.title);
  expect(restoredDraft._status).toBe(draftBeforeMigration._status);
  expect(isTypeId(restoredDraft.type_id, "article")).toBe(true);
  const versionIdentities = await secondaryPool.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM ${qualified(versionTable)} version
      JOIN ${qualified(articleTable)} document ON document.id = version.parent_id
      WHERE version.version_type_id IS DISTINCT FROM document.type_id`,
  );
  expect(versionIdentities.rows[0]?.count).toBe(0);
  const versionCountAfterMigration = await secondaryPool.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM ${qualified(versionTable)} WHERE parent_id = $1`,
    [article.id],
  );
  expect(versionCountAfterMigration.rows[0]?.count).toBe(versionCount.rows[0]?.count);

  const updated = await secondaryPayload.update({
    collection: "existing-articles",
    id: article.id,
    data: { title: "Secondary mode update" },
    locale: "en",
    overrideAccess: true,
  });
  expect(updated.id).toBe(article.id);
  expect(updated.type_id).toBe(preservedID);
  await expect(
    secondaryPayload.update({
      collection: "existing-articles",
      id: article.id,
      data: { type_id: generateTypeId("article") },
      overrideAccess: true,
    }),
  ).rejects.toThrow(/owns type_id|immutable/i);
  await expect(
    secondaryPayload.update({
      collection: "existing-articles",
      where: { id: { equals: article.id } },
      data: { type_id: generateTypeId("article") },
      overrideAccess: true,
    }),
  ).rejects.toThrow(/owns type_id|immutable/i);

  const duplicate = await secondaryPayload.duplicate({
    collection: "existing-articles",
    id: article.id,
    overrideAccess: true,
  });
  expect(duplicate.id).not.toBe(article.id);
  expect(isTypeId(duplicate.type_id, "article")).toBe(true);
  expect(duplicate.type_id).not.toBe(preservedID);

  const restored = await secondaryPayload.restoreVersion({
    collection: "existing-articles",
    id: String(firstRow(version.rows, "article version").id),
    overrideAccess: true,
  });
  expect(restored.id).toBe(article.id);
  expect(restored.type_id).toBe(preservedID);

  const created = await secondaryPayload.create({
    collection: "existing-articles",
    data: { title: "Created after adoption", author: author.id },
    overrideAccess: true,
  });
  expect(Number.isInteger(created.id)).toBe(true);
  expect(isTypeId(created.type_id, "article")).toBe(true);
  await expect(
    secondaryPayload.create({
      collection: "existing-articles",
      data: {
        title: "Caller supplied identity",
        author: author.id,
        type_id: generateTypeId("article"),
      },
      overrideAccess: true,
    }),
  ).rejects.toThrow(/owns type_id/i);

  const activePayload = secondaryPayload;
  if (!activePayload) throw new Error("Secondary Payload instance was not initialized.");
  const concurrentAuthors = await Promise.all(
    Array.from({ length: 16 }, (_, index) =>
      activePayload.create({
        collection: "existing-authors",
        data: { name: `Concurrent author ${index}` },
        overrideAccess: true,
      }),
    ),
  );
  const concurrentIdentities = concurrentAuthors.map(({ type_id }) => type_id);
  expect(new Set(concurrentIdentities).size).toBe(concurrentAuthors.length);
  expect(concurrentIdentities.every((identity) => isTypeId(identity, "author"))).toBe(true);

  const databaseState = await secondaryPool.query<{
    column_name: string;
    data_type: string;
    is_nullable: string;
  }>(
    `SELECT column_name, data_type, is_nullable FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = $2 AND column_name IN ('id', 'type_id', 'author_id')`,
    [schemaName, articleTable],
  );
  const columns = new Map(databaseState.rows.map((row) => [row.column_name, row]));
  expect(columns.get("id")).toMatchObject({ data_type: "integer", is_nullable: "NO" });
  expect(columns.get("author_id")?.data_type).toBe("integer");
  expect(columns.get("type_id")).toMatchObject({ data_type: "text", is_nullable: "NO" });

  const uniqueIndex = await secondaryPool.query<{ indexdef: string }>(
    `SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = $2 AND indexdef ILIKE '%UNIQUE%'`,
    [schemaName, articleTable],
  );
  expect(uniqueIndex.rows.some(({ indexdef }) => indexdef.includes("(type_id)"))).toBe(true);

  const secondaryChecks = await secondaryPool.query<{
    conname: string;
    definition: string;
    validated: boolean;
  }>(
    `SELECT conname, pg_get_constraintdef(oid) AS definition, convalidated AS validated
       FROM pg_constraint WHERE conrelid = $1::regclass AND conname LIKE 'payload_typeid_secondary_%_check'`,
    [`${schemaName}.${articleTable}`],
  );
  expect(secondaryChecks.rows).toHaveLength(1);
  expect(secondaryChecks.rows[0]?.definition).toContain("type_id");
  expect(secondaryChecks.rows[0]?.validated).toBe(true);

  const immutableTrigger = await secondaryPool.query<{
    enabled: string;
    trigger_type: number;
    tgname: string;
  }>(
    `SELECT t.tgenabled AS enabled, t.tgtype::integer AS trigger_type, t.tgname
       FROM pg_trigger t
      WHERE t.tgrelid = $1::regclass AND t.tgname LIKE 'payload_typeid_secondary_%_immutable'
        AND NOT t.tgisinternal`,
    [`${schemaName}.${articleTable}`],
  );
  expect(immutableTrigger.rows).toHaveLength(1);
  expect(immutableTrigger.rows[0]).toMatchObject({ enabled: "O", trigger_type: 19 });
  const secondaryConfig = await makeConfig("secondary");
  if (!secondaryConfig.onInit || !secondaryPayload) {
    throw new Error("Expected secondary plugin initialization and Payload instance.");
  }
  const immutableTriggerName = immutableTrigger.rows[0]?.tgname;
  if (!immutableTriggerName) throw new Error("Expected the secondary immutable trigger.");
  await secondaryPool.query(
    `ALTER TABLE ${qualified(articleTable)} DISABLE TRIGGER ${quoteIdentifier(immutableTriggerName)}`,
  );
  await expect(secondaryConfig.onInit(secondaryPayload)).rejects.toThrow(/not active/i);
  const disabledTrigger = await secondaryPool.query<{ tgenabled: string }>(
    `SELECT tgenabled FROM pg_trigger WHERE tgrelid = $1::regclass AND tgname = $2`,
    [`${schemaName}.${articleTable}`, immutableTriggerName],
  );
  expect(disabledTrigger.rows[0]?.tgenabled).toBe("D");
  await secondaryPool.query(
    `ALTER TABLE ${qualified(articleTable)} ENABLE TRIGGER ${quoteIdentifier(immutableTriggerName)}`,
  );

  let invalidInsertError: { code?: string; constraint?: string } | undefined;
  try {
    await secondaryPool.query(
      `INSERT INTO ${qualified(articleTable)} (author_id, type_id) VALUES ($1, 'article_invalid')`,
      [author.id],
    );
  } catch (error) {
    invalidInsertError = error as { code?: string; constraint?: string };
  }
  expect(invalidInsertError).toMatchObject({
    code: "23514",
    constraint: secondaryChecks.rows[0]?.conname,
  });
  let missingIdentityError: { code?: string } | undefined;
  try {
    await secondaryPool.query(`INSERT INTO ${qualified(articleTable)} (author_id) VALUES ($1)`, [
      author.id,
    ]);
  } catch (error) {
    missingIdentityError = error as { code?: string };
  }
  expect(missingIdentityError?.code).toBe("23502");
  let duplicateIdentityError: { code?: string } | undefined;
  try {
    await secondaryPool.query(
      `INSERT INTO ${qualified(articleTable)} (author_id, type_id) VALUES ($1, $2)`,
      [author.id, preservedID],
    );
  } catch (error) {
    duplicateIdentityError = error as { code?: string };
  }
  expect(duplicateIdentityError?.code).toBe("23505");
  await expect(
    secondaryPool.query(`UPDATE ${qualified(articleTable)} SET type_id = $1 WHERE id = $2`, [
      generateTypeId("article"),
      article.id,
    ]),
  ).rejects.toThrow(/immutable/i);
  await secondaryPool.query(
    `UPDATE ${qualified(articleTable)} SET type_id = type_id WHERE id = $1`,
    [article.id],
  );
  await secondaryPool.query(
    `UPDATE ${qualified(articleTable)} SET author_id = author_id WHERE id = $1`,
    [article.id],
  );

  const runtimeRole = `payload_typeid_secondary_runtime_${process.pid}`;
  await secondaryPool.query(`CREATE ROLE ${quoteIdentifier(runtimeRole)}`);
  await secondaryPool.query(
    `GRANT USAGE ON SCHEMA ${quoteIdentifier(schemaName)} TO ${quoteIdentifier(runtimeRole)};
     GRANT SELECT, UPDATE ON ${qualified(articleTable)} TO ${quoteIdentifier(runtimeRole)}`,
  );
  const runtimeClient = await secondaryPool.connect();
  try {
    await runtimeClient.query(`SET ROLE ${quoteIdentifier(runtimeRole)}`);
    let restrictedUpdateError: { code?: string } | undefined;
    try {
      await runtimeClient.query(
        `UPDATE ${qualified(articleTable)} SET type_id = $1 WHERE id = $2`,
        [generateTypeId("article"), article.id],
      );
    } catch (error) {
      restrictedUpdateError = error as { code?: string };
    }
    expect(restrictedUpdateError?.code).toBe("23514");
    await runtimeClient.query("RESET ROLE");
  } finally {
    runtimeClient.release();
    await secondaryPool.query(
      `REVOKE ALL ON ${qualified(articleTable)} FROM ${quoteIdentifier(runtimeRole)};
       REVOKE USAGE ON SCHEMA ${quoteIdentifier(schemaName)} FROM ${quoteIdentifier(runtimeRole)};
       DROP ROLE ${quoteIdentifier(runtimeRole)}`,
    );
  }

  const primaryGuards = await secondaryPool.query<{ value: string | null }>(
    `SELECT to_regprocedure($1)::text AS value`,
    [`${quoteIdentifier(schemaName)}.payload_typeid_guard()`],
  );
  expect(primaryGuards.rows[0]?.value).toBeNull();

  const versionGuard = await secondaryPool.query<{ count: string; tgname: string }>(
    `SELECT (count(*) OVER ())::text AS count, tgname FROM pg_trigger
      WHERE tgrelid = $1::regclass AND tgname LIKE 'payload_typeid_secondary_%_version_immutable'
        AND tgenabled IN ('O', 'A') AND NOT tgisinternal`,
    [`${schemaName}.${versionTable}`],
  );
  expect(versionGuard.rows[0]?.count).toBe("1");
  const versionRow = await secondaryPool.query<{ id: number; version_type_id: string }>(
    `SELECT id, version_type_id FROM ${qualified(versionTable)} WHERE parent_id = $1 LIMIT 1`,
    [article.id],
  );
  expect(versionRow.rows.length).toBeGreaterThan(0);
  await expect(
    secondaryPool.query(
      `UPDATE ${qualified(versionTable)} SET version_type_id = $1 WHERE id = $2`,
      [generateTypeId("article"), versionRow.rows[0]?.id],
    ),
  ).rejects.toThrow(/immutable/i);
  const versionTemplate = await secondaryPool.query<Record<string, unknown>>(
    `SELECT * FROM ${qualified(versionTable)} WHERE id = $1`,
    [versionRow.rows[0]?.id],
  );
  const versionPrimaryKey = await secondaryPool.query<{ column_name: string }>(
    `SELECT a.attname AS column_name
       FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
      WHERE i.indrelid = $1::regclass AND i.indisprimary`,
    [`${schemaName}.${versionTable}`],
  );
  const primaryColumns = new Set(versionPrimaryKey.rows.map(({ column_name }) => column_name));
  const template = versionTemplate.rows[0];
  if (!template || versionPrimaryKey.rows.length === 0) {
    throw new Error("Expected a persisted version row with a primary key.");
  }
  const insertColumns = Object.keys(template).filter((column) => !primaryColumns.has(column));
  const insertValues = insertColumns.map((column) =>
    column === "version_type_id" ? generateTypeId("article") : template[column],
  );
  const insertPlaceholders = insertColumns.map((_, index) => `$${index + 1}`);
  let mismatchedVersionError: { code?: string; message?: string } | undefined;
  try {
    await secondaryPool.query(
      `INSERT INTO ${qualified(versionTable)} (${insertColumns.map(quoteIdentifier).join(", ")})
       VALUES (${insertPlaceholders.join(", ")})`,
      insertValues,
    );
  } catch (error) {
    mismatchedVersionError = error as { code?: string; message?: string };
  }
  expect(mismatchedVersionError?.code).toBe("23514");
  expect(mismatchedVersionError?.message).toMatch(/must match its parent document/i);
  const versionTriggerName = versionGuard.rows[0]?.tgname;
  const versionIdentity = versionRow.rows[0]?.version_type_id;
  if (!versionTriggerName || !versionIdentity) {
    throw new Error("Expected a version identity and its immutable trigger.");
  }
  await secondaryPool.query(
    `ALTER TABLE ${qualified(versionTable)} DISABLE TRIGGER ${quoteIdentifier(versionTriggerName)}`,
  );
  let nullVersionError: { code?: string; constraint?: string } | undefined;
  try {
    await secondaryPool.query(
      `UPDATE ${qualified(versionTable)} SET version_type_id = NULL WHERE id = $1`,
      [versionRow.rows[0]?.id],
    );
  } catch (error) {
    nullVersionError = error as { code?: string; constraint?: string };
  } finally {
    await secondaryPool.query(
      `ALTER TABLE ${qualified(versionTable)} ENABLE TRIGGER ${quoteIdentifier(versionTriggerName)}`,
    );
  }
  expect(nullVersionError?.code).toBe("23502");

  const finalRows = await secondaryPool.query<{ id: number; author_id: number; type_id: string }>(
    `SELECT id, author_id, type_id FROM ${qualified(articleTable)} ORDER BY id`,
  );
  expect(finalRows.rows.map(({ id }) => id).slice(0, originalIds.length)).toEqual(originalIds);
  expect(finalRows.rows.every(({ author_id }) => author_id === author.id)).toBe(true);
  expect(finalRows.rows.every(({ type_id }) => isTypeId(type_id, "article"))).toBe(true);

  const authorCheck = await secondaryPool.query<{ conname: string }>(
    `SELECT conname FROM pg_constraint
      WHERE conrelid = $1::regclass AND conname LIKE 'payload_typeid_secondary_%_check'`,
    [`${schemaName}.${authorTable}`],
  );
  const articleCheck = await secondaryPool.query<{ conname: string }>(
    `SELECT conname FROM pg_constraint
      WHERE conrelid = $1::regclass AND conname LIKE 'payload_typeid_secondary_%_check'`,
    [`${schemaName}.${articleTable}`],
  );
  const authorTrigger = await secondaryPool.query<{ tgname: string }>(
    `SELECT tgname FROM pg_trigger
      WHERE tgrelid = $1::regclass AND tgname LIKE 'payload_typeid_secondary_%_immutable'
        AND NOT tgisinternal`,
    [`${schemaName}.${authorTable}`],
  );
  const articleTrigger = await secondaryPool.query<{ tgname: string }>(
    `SELECT tgname FROM pg_trigger
      WHERE tgrelid = $1::regclass AND tgname LIKE 'payload_typeid_secondary_%_immutable'
        AND NOT tgisinternal`,
    [`${schemaName}.${articleTable}`],
  );
  const articleTriggerName = articleTrigger.rows[0]?.tgname;
  const articleCheckName = articleCheck.rows[0]?.conname;
  const authorTriggerName = authorTrigger.rows[0]?.tgname;
  const authorCheckName = authorCheck.rows[0]?.conname;
  if (!articleTriggerName || !articleCheckName || !authorTriggerName || !authorCheckName) {
    throw new Error("Expected the secondary format checks and immutable triggers.");
  }
  await secondaryPool.query(
    `DROP TRIGGER ${quoteIdentifier(articleTriggerName)} ON ${qualified(articleTable)};
     ALTER TABLE ${qualified(articleTable)} DROP CONSTRAINT ${quoteIdentifier(articleCheckName)};
     DROP TRIGGER ${quoteIdentifier(authorTriggerName)} ON ${qualified(authorTable)};
     ALTER TABLE ${qualified(authorTable)} DROP CONSTRAINT ${quoteIdentifier(authorCheckName)};`,
  );
  const stableTypeId = finalRows.rows.find(({ id }) => id === article.id)?.type_id;
  if (!stableTypeId) throw new Error("Expected the established article TypeID.");
  await secondaryPool.query(
    `UPDATE ${qualified(articleTable)} SET type_id = 'article_invalid' WHERE id = $1`,
    [article.id],
  );

  await expect(secondaryConfig.onInit(secondaryPayload)).rejects.toThrow(
    /check constraint .* violated/i,
  );
  const rolledBackSecondaryChecks = await secondaryPool.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM pg_constraint
      WHERE conrelid = $1::regclass AND conname LIKE 'payload_typeid_secondary_%_check'`,
    [`${schemaName}.${authorTable}`],
  );
  expect(rolledBackSecondaryChecks.rows[0]?.count).toBe("0");
  const rolledBackSecondaryTriggers = await secondaryPool.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM pg_trigger
      WHERE tgrelid = $1::regclass AND tgname LIKE 'payload_typeid_secondary_%_immutable'
        AND NOT tgisinternal`,
    [`${schemaName}.${authorTable}`],
  );
  expect(rolledBackSecondaryTriggers.rows[0]?.count).toBe("0");

  await secondaryPool.query(`UPDATE ${qualified(articleTable)} SET type_id = $1 WHERE id = $2`, [
    stableTypeId,
    article.id,
  ]);
  await secondaryConfig.onInit(secondaryPayload);
  const restoredGuards = await secondaryPool.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM pg_constraint
      WHERE conrelid = $1::regclass AND conname LIKE 'payload_typeid_secondary_%_check'`,
    [`${schemaName}.${authorTable}`],
  );
  expect(restoredGuards.rows[0]?.count).toBe("1");

  const remainingTriggers = await secondaryPool.query<{
    table_name: string;
    trigger_name: string;
  }>(
    `SELECT r.relname AS table_name, t.tgname AS trigger_name
       FROM pg_trigger t JOIN pg_class r ON r.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = r.relnamespace
      WHERE n.nspname = $1 AND t.tgname LIKE 'payload_typeid_secondary_%' AND NOT t.tgisinternal`,
    [schemaName],
  );
  const remainingChecks = await secondaryPool.query<{
    table_name: string;
    constraint_name: string;
  }>(
    `SELECT r.relname AS table_name, c.conname AS constraint_name
       FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = r.relnamespace
      WHERE n.nspname = $1 AND c.conname LIKE 'payload_typeid_secondary_%'`,
    [schemaName],
  );
  const removeGuards = [
    ...remainingTriggers.rows.map(
      ({ table_name, trigger_name }) =>
        `DROP TRIGGER ${quoteIdentifier(trigger_name)} ON ${qualified(table_name)}`,
    ),
    ...remainingChecks.rows.map(
      ({ table_name, constraint_name }) =>
        `ALTER TABLE ${qualified(table_name)} DROP CONSTRAINT ${quoteIdentifier(constraint_name)}`,
    ),
  ];
  await secondaryPool.query(removeGuards.join(";\n"));

  const competingConfig = await makeConfig("secondary");
  if (!competingConfig.onInit) throw new Error("Expected a second secondary plugin initializer.");
  const blocker = await secondaryPool.connect();
  const advisoryKey = "payload-typeid:secondary-guard-installation";
  await blocker.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [advisoryKey]);
  const startups = [
    secondaryConfig.onInit(secondaryPayload),
    competingConfig.onInit(secondaryPayload),
  ];
  let waitingInitializers = 0;
  const waitDeadline = Date.now() + 5000;
  try {
    while (Date.now() < waitDeadline) {
      const waiting = await blocker.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND wait_event = 'advisory' AND query LIKE '%pg_advisory_xact_lock(hashtextextended%'`,
      );
      waitingInitializers = Number(waiting.rows[0]?.count ?? 0);
      if (waitingInitializers === 2) break;
      await Bun.sleep(10);
    }
  } finally {
    await blocker.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [advisoryKey]);
    blocker.release();
  }
  const startupResults = await Promise.allSettled(startups);
  expect(waitingInitializers).toBe(2);
  expect(startupResults.every(({ status }) => status === "fulfilled")).toBe(true);
  const concurrentlyInstalled = await secondaryPool.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM pg_trigger
      WHERE tgrelid IN ($1::regclass, $2::regclass, $3::regclass)
        AND tgname LIKE 'payload_typeid_secondary_%' AND NOT tgisinternal`,
    [
      `${schemaName}.${articleTable}`,
      `${schemaName}.${authorTable}`,
      `${schemaName}.${versionTable}`,
    ],
  );
  expect(concurrentlyInstalled.rows[0]?.count).toBe("3");
});

test("secondary strategy preserves existing UUID primary keys and relations", async () => {
  await secondaryPayload?.db.destroy?.();
  secondaryPayload = undefined;
  await cleanupPool.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schemaName)} CASCADE`);

  legacyPayload = await getPayload({
    config: await makeConfig("legacy", "uuid"),
    key: `typeid-secondary-uuid-legacy-${process.pid}`,
  });
  const legacyPool = (legacyPayload.db as unknown as { pool: PoolLike }).pool;
  const author = await legacyPayload.create({
    collection: "existing-authors",
    data: { name: "UUID Author" },
    overrideAccess: true,
  });
  const article = await legacyPayload.create({
    collection: "existing-articles",
    data: { title: "UUID Article", author: author.id, _status: "published" },
    locale: "en",
    overrideAccess: true,
  });
  const originalIDs = await legacyPool.query<{ id: string; author_id: string }>(
    `SELECT id::text AS id, author_id::text AS author_id FROM ${qualified(articleTable)} WHERE id = $1`,
    [article.id],
  );
  expect(originalIDs.rows[0]).toEqual({ id: String(article.id), author_id: String(author.id) });

  await legacyPool.query(`ALTER TABLE ${qualified(articleTable)} ADD COLUMN type_id text`);
  await legacyPool.query(`ALTER TABLE ${qualified(authorTable)} ADD COLUMN type_id text`);
  await legacyPool.query(`ALTER TABLE ${qualified(versionTable)} ADD COLUMN version_type_id text`);
  await legacyPool.query(`UPDATE ${qualified(articleTable)} SET type_id = $1 WHERE id = $2`, [
    generateTypeId("article"),
    article.id,
  ]);
  await legacyPool.query(`UPDATE ${qualified(authorTable)} SET type_id = $1 WHERE id = $2`, [
    generateTypeId("author"),
    author.id,
  ]);
  const backfill = await runSecondaryBackfill({
    schema: schemaName,
    batchSize: 1,
    collections: [
      {
        slug: "existing-articles",
        table: articleTable,
        prefix: "article",
        versionsTable: versionTable,
      },
      { slug: "existing-authors", table: authorTable, prefix: "author" },
    ],
  });
  expect(backfill.status).toBe(0);
  expect(backfill.stdout).toContain("existing-articles: assigned 0 document identities");
  await finalizeSecondarySchema(legacyPool, articleTable, versionTable);
  await finalizeSecondarySchema(legacyPool, authorTable);
  await legacyPayload.db.destroy?.();
  legacyPayload = undefined;

  secondaryPayload = await getPayload({
    config: await makeConfig("secondary", "uuid"),
    key: `typeid-secondary-uuid-managed-${process.pid}`,
  });
  const typeIdValue = await secondaryPayload.find({
    collection: "existing-articles",
    where: { id: { equals: article.id } },
    limit: 1,
    depth: 0,
    overrideAccess: true,
  });
  expect(typeIdValue.docs).toHaveLength(1);
  expect(typeIdValue.docs[0]?.id).toBe(article.id);
  expect(typeIdValue.docs[0]?.author).toBe(author.id);
  expect(isTypeId(typeIdValue.docs[0]?.type_id, "article")).toBe(true);

  const persisted = await (secondaryPayload.db as unknown as { pool: PoolLike }).pool.query<{
    id_type: string;
    relation_type: string;
  }>(
    `SELECT (SELECT data_type FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = 'id') AS id_type,
            (SELECT data_type FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = 'author_id') AS relation_type`,
    [schemaName, articleTable],
  );
  expect(persisted.rows[0]).toEqual({ id_type: "uuid", relation_type: "uuid" });
  await secondaryPayload.db.destroy?.();
  secondaryPayload = undefined;
});

test("backfill rejects an empty collection prefix before any query or write", async () => {
  const schema = `typeid_backfill_config_${Date.now().toString(36)}`;
  const q = quoteIdentifier(schema);
  await cleanupPool.query(`CREATE SCHEMA ${q}`);
  try {
    for (const table of ["authors", "notes"]) {
      await cleanupPool.query(
        `CREATE TABLE ${q}.${table} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), type_id text)`,
      );
      await cleanupPool.query(`INSERT INTO ${q}.${table} DEFAULT VALUES`);
    }
    const snapshot = async () =>
      (
        await cleanupPool.query(
          `SELECT 'authors' AS t, xmin::text, type_id FROM ${q}.authors
           UNION ALL SELECT 'notes', xmin::text, type_id FROM ${q}.notes ORDER BY 1`,
        )
      ).rows;
    const before = await snapshot();

    // The valid collection comes first: a late failure would already have committed its writes.
    const result = await runSecondaryBackfill({
      schema,
      batchSize: 10,
      collections: [
        { slug: "authors", table: "authors", prefix: "author" },
        { slug: "notes", table: "notes", prefix: "" },
      ],
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/non-empty prefix/);
    expect(await snapshot()).toEqual(before);
  } finally {
    await cleanupPool.query(`DROP SCHEMA ${q} CASCADE`);
  }
});
