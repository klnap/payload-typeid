# Database adoption and migrations

This guide covers Primary adoption, Secondary setup, backfill, and strategy/prefix transitions. Payload and the application own schema migrations. The plugin never rewrites existing IDs or relationships, runs a data backfill at startup, or automatically repairs database objects.

Secondary adoption preserves native IDs and relations, but it is a staged schema and data migration. Use a maintenance window: stop API/Admin writes, workers, scheduled jobs, imports, and other database writers until activation is complete. Online migration is unsupported.

## Before changing the database

1. Make a backup or recovery point and test restoring it into an isolated database. `pg_restore --list` checks an archive's contents but does not prove a successful restore.
2. Record native IDs and types, relationships/foreign keys, business data, publication state, and version counts so they can be compared after migration.
3. Decide each collection's final prefix and physical table names (`dbName`, schema, and version table). Prefer explicit prefixes for identifiers used externally.
4. Generate and review migrations with the application's Payload version. Native migration generation and application were exercised using the packed package on Payload 3.1.1 and 3.94.2. Staged serial-ID and UUID-ID adoption was exercised on Payload 3.94.2. These checks cover representative versions, not every release in the peer range; verify the generated SQL and snapshot for your installed adapter before applying them.

Payload's PostgreSQL schema builder omits `NOT NULL` for fields with conditional Admin visibility. Secondary hides `type_id` on create and shows it read-only on later document forms, so the plugin uses the adapter's schema hooks to mark document and version identity columns required. The hook supports the `rawTables` schema path and the completed Drizzle schema path used by older Payload releases. Native migration generation and application were verified with the exact package on Payload 3.1.1 and 3.94.2; schema push was exercised on 3.1.1, 3.68.4, 3.71.0, and 3.94.2. Review generated migrations and future schema changes as usual; do not make manual SQL edits that leave migration snapshots inconsistent.

## Secondary on a fresh database

Create the final Payload configuration with `typeId({ strategy: "secondary" })`. Run `payload migrate:create` and review the generated migration and snapshot. The plugin's adapter schema hook makes `type_id` and versioned collections' `version_type_id` non-null in the generated schema; Payload also generates the per-collection unique index for `type_id`. Apply the migration with `payload migrate`, then start the normal application. Startup fails if required physical schema invariants (columns, nullability, or unique index) are missing. Missing compatible format and immutability guards may be installed transactionally when the startup role has the required DDL permissions; incompatible existing guards fail closed.

Do not treat registration alone or development schema push as complete Secondary database setup. The repository-only [playground](https://github.com/klnap/payload-typeid/blob/main/example/README.md) has a disposable preparation script; it is not the production migration procedure.

## Secondary in an existing application

The following process preserves existing serial/integer and UUID IDs and their relationship values. Those two ID families were exercised in PostgreSQL 16 with Payload 3.94.2. Other custom ID representations are unverified.

### 1. Add nullable columns

Use a temporary migration configuration without the plugin. Add optional text fields named `type_id` to each collection to be managed. Payload adds the corresponding `version_type_id` for versioned collections. Generate and apply a migration that adds nullable columns only; do not add `NOT NULL` or uniqueness before backfill.

For example, the intended stage-one SQL for `articles` and `authors` is:

```sql
ALTER TABLE public.articles ADD COLUMN type_id varchar;
ALTER TABLE public.authors ADD COLUMN type_id varchar;
ALTER TABLE public._articles_v ADD COLUMN version_type_id varchar;
```

Use the table names and text-compatible type emitted for the actual adapter. Do not edit generated migration SQL without checking its snapshot. Payload's next `migrate:create` uses the latest snapshot as its before-state; manually changing DDL alone can make later diffs incorrect.

### 2. Run the packaged backfill

The npm archive includes `migrations/backfill-secondary.mjs`. It is an operator-invoked script, not part of plugin startup. Create a JSON file with the exact schema, managed collection tables/prefixes, optional version tables, and batch size:

```json
{
  "schema": "public",
  "batchSize": 250,
  "collections": [
    {
      "slug": "articles",
      "table": "articles",
      "prefix": "article",
      "versionsTable": "_articles_v"
    },
    { "slug": "authors", "table": "authors", "prefix": "author" }
  ]
}
```

Run from the application root with `DATABASE_URL` pointing to the migration database:

```sh
DATABASE_URL="$MIGRATION_DATABASE_URL" \
  node node_modules/@klnap/payload-typeid/migrations/backfill-secondary.mjs ./typeid-backfill.json
```

The script resolves the PostgreSQL driver from the installed `@payloadcms/db-postgres` adapter. `batchSize` defaults to 250 and accepts integers from 1 to 5,000. Schema/table identifiers must be simple lowercase PostgreSQL names; the script validates and quotes them.

It rejects malformed, wrong-prefix, or duplicate existing document values and non-null version values that conflict with their parent. It preserves valid assigned values and fills only `NULL` document fields. Each ordered `FOR UPDATE` batch is committed separately; version identity is also updated in batches. A failure rolls back the current batch, while earlier commits remain. Rerunning the same command resumes by selecting missing values and does not replace established identities. Do not run multiple copies or allow application writes during backfill.

For versioned collections, the script sets historical `version_type_id` to the current parent `type_id`. Multiple historical rows intentionally share one value; the version field is not unique. New UUIDv7 timestamps represent allocation time, not original document creation time.

Script success does not prove every application invariant. Separately verify that no document identity is null, all version rows have a parent and matching identity, relation values and foreign keys remain valid, the existing IDs and business content are unchanged, and publication/version counts match the recorded baseline. The script does not check every catalog object, final `NOT NULL`, or unique-index state. Empty strings and other invalid values are not treated as missing.

### 3. Generate final constraints and activate

After the backfill and data checks, switch to the final configuration with `typeId({ strategy: "secondary" })`; remove the temporary application-owned `type_id` field to avoid a field-name collision. Run `payload migrate:create` again and review the generated migration. The final configuration's plugin schema hook makes the generated migration set both document and version identity columns `NOT NULL`, and the generated snapshot records the required state. Payload generates the unique index for the document field. Inspect the SQL and snapshot before applying:

Confirm that the generated migration includes `SET NOT NULL` for every managed `type_id` and versioned `version_type_id`, plus one unique index per managed document field. If not, stop and inspect the Payload version, adapter, plugin registration, snapshot, and final configuration instead of editing only the SQL. Review rollback SQL; do not drop populated columns by default.

Apply the final migration with the application's `payload migrate` command. Only then start the normal app with Secondary enabled. Startup validates text-compatible field types, `NOT NULL`, a valid single-column unique index, and existing guard definitions/state. It installs missing compatible format and immutability guards transactionally and fails closed on incompatible schema or guard objects.

Before reopening writes, verify native lookups and relationships still work, TypeID field queries resolve the intended records, newly created documents receive `type_id`, updates preserve it, and PostgreSQL catalogs show the expected constraints, index, and active triggers. Test that an invalid prefix, duplicate, and ordinary SQL identity mutation are rejected.

## Primary on an existing database

Primary replaces the managed native ID model with TypeID IDs. It requires PostgreSQL adapter `idType: "uuid"`, while the persisted prefixed IDs and related references are text-compatible. The plugin does not convert serial/UUID IDs, relationship values, version data, or foreign keys. Before activation, complete and verify an operator-owned migration of IDs, all references, and constraints, or use a new database. Existing rows must satisfy the configured TypeID prefix/format check before guards can be installed.

## Prefix and strategy changes

A prefix is part of every identifier and the installed guard definitions. Changing it does not merely affect future documents: old values retain the previous prefix, and existing constraints/triggers no longer match the new configuration. Startup fails closed; the plugin does not rewrite IDs or replace guards. Coordinate an operator-owned data and guard migration before changing the setting.

Switching Primary ↔ Secondary is not a configuration-only migration. The plugin does not move values between `id` and `type_id`, rewrite foreign keys, or remove old guards. Removing Secondary leaves its column, index, and values in place. Roll back application configuration separately from schema/data changes; restore a tested backup only when intentionally reverting committed data.

## Interruption and recovery

- A committed backfill batch remains after interruption; rerun the same script and config with writers stopped.
- A failed batch rolls back. Earlier committed values are preserved.
- Invalid, duplicate, or wrong-prefix existing values require operator investigation; the script and plugin do not silently replace them.
- If final migration or startup fails, keep writes stopped, inspect the actual database state, and repair through an application-owned migration. Do not bypass startup validation or disable guards.
- The schema migration, each backfill batch, final constraints, and plugin guard installation are separate operations. Only the guard installation is one transactional plugin-owned DDL operation; the whole adoption is not atomic and does not provide zero-downtime migration.
