# @klnap/payload-typeid

Type-safe TypeID identifiers for Payload CMS with PostgreSQL integrity guards. Use TypeID as Payload's native ID or add `type_id` while preserving native IDs and relationships.

```text
article_01m8d47saaepfr8kaw7mqdxs1h
author_01m8d47sabf8ca5x5s9smzr0qz
```

**Maintenance status:** Feature development is complete. The API may change before 1.0. Pin an exact version and review changes before upgrading.

## Install

```sh
bun add @klnap/payload-typeid
# or
npm install @klnap/payload-typeid
```

## Compatibility

- Node.js `>=22.14.0`. CI tests the packed tarball on Node.js 22.14.0, 22, 24, and 26.
- Payload peer range `^3.1.1`. CI runs the primary PostgreSQL suite on Payload 3.1.1, 3.68.4, 3.71.0, and 3.94.2 (the pinned latest). The secondary adoption suite runs in CI only on the latest pinned Payload, 3.94.2.
- PostgreSQL 16. PostgreSQL guards require PostgreSQL; other adapters receive no guards and are not integration-tested.
- TypeScript: CI typechecks and runs consumer checks with the repository's pinned TypeScript 7.0.2. Other TypeScript versions are not tested.
- ESM-only, with zero runtime dependencies.

## Choose a path

|                      | Primary (default)                            | Secondary                 |
| -------------------- | -------------------------------------------- | ------------------------- |
| TypeID               | Native `id`                                  | Additional `type_id`      |
| Lookup/relationships | TypeID                                       | Native IDs preserved      |
| Existing database    | Migrate IDs/references or use a new database | Schema migration/backfill |
| Best fit             | Semantic native IDs                          | Retain existing model     |

- **New database:** either strategy works. Choose Primary when TypeID should be the native `id`. Choose Secondary to keep native IDs and relationships.
- **Existing database:** Primary needs an operator-owned migration of IDs and references, or a new database. Secondary adds `type_id` through a staged migration. See [Existing-database adoption](#existing-database-adoption).

### Primary

Choose Primary when TypeID should be Payload's native ID. Managed collections require the PostgreSQL adapter setting `idType: "uuid"`. This setting is adapter-wide: `@payloadcms/db-postgres` uses it as the default ID type for every collection. Unmanaged collections and collections with `custom.typeId: false` also get UUID native IDs. Plan for this before choosing Primary. Plugin database integration handles TypeID storage.

Excerpt from the Payload configuration:

```ts
import { postgresAdapter } from "@payloadcms/db-postgres";
import { typeId } from "@klnap/payload-typeid";

db: postgresAdapter({
  idType: "uuid",
  pool: { connectionString: process.env.DATABASE_URL! },
}),
plugins: [typeId()],
```

### Secondary

Choose Secondary to retain native IDs and relationships. `findByID()` and routes stay native; the indexed `type_id` supports TypeID lookups.

Excerpt from the Payload configuration:

```ts
import { typeId } from "@klnap/payload-typeid";

plugins: [typeId({ strategy: "secondary" })],
```

Keep the adapter's native ID type. Secondary does not require `idType: "uuid"`. Use native Payload migrations in production; development schema push changes schema only. Existing data needs a staged migration and backfill. Startup never backfills; see [Existing-database adoption](#existing-database-adoption).

## Quick start

1. Install the package (see [Install](#install)).
2. Register the plugin in the Payload configuration:

   ```ts
   import { buildConfig } from "payload";
   import { postgresAdapter } from "@payloadcms/db-postgres";
   import { typeId } from "@klnap/payload-typeid";

   export default buildConfig({
     db: postgresAdapter({
       idType: "uuid", // omit for Secondary
       pool: { connectionString: process.env.DATABASE_URL! },
     }),
     collections: [
       // your collections
     ],
     plugins: [typeId()],
   });
   ```

3. Create the schema with your Payload migration workflow, then start the app. Startup validates the schema and installs the PostgreSQL guards. The `payload migrate` step is confirmed for Primary (`uuid`) and for Secondary with serial or UUID IDs in local runs, not CI; see [Verification status](#verification-status).

## Configuration

Every collection is managed by default. Set the strategy plugin-wide; collection `custom.typeId` overrides the central `collections` option.

```ts
import { typeId } from "@klnap/payload-typeid";

typeId({
  strategy: "secondary",
  collections: {
    articles: "article", // explicit, stable prefix
    authors: true, // derive prefix from slug
    categories: false, // opt out and keep native IDs
  },
});
```

A collection's own setting is set with `custom.typeId`. This excerpt assumes `CollectionConfig` is imported from `payload`:

```ts
export const Articles: CollectionConfig = {
  slug: "articles",
  custom: { typeId: "article" },
  fields: [],
};
```

Payload's `CollectionCustom` accepts `Record<string, any>` in the inspected releases, so `custom.typeId` needs no module augmentation.

### Resolution order

Precedence is model `custom.typeId`, then central `collections[slug]`, then the derived default.

| Value                 | Effective result                                                    |
| --------------------- | ------------------------------------------------------------------- |
| `true`                | Managed; prefix derived from the collection slug (same as omitted). |
| prefix string         | Managed; prefix used exactly as written.                            |
| `false`               | Unmanaged; native ID strategy preserved (opt-out).                  |
| omitted / `undefined` | Inherits the central value; derived prefix when none exists.        |

A model `false` opts out even when the central value names the collection. Shadowed central prefixes are not validated and cannot cause collisions. Structural errors in shadowed central values, such as invalid types or unknown collection slugs, still fail configuration.

### Plugin order

`typeId()` sets its plugin order so Payload `3.94.x` honors it. Payload `3.1.1` applies plugins in array order. On 3.1.1, register `typeId()` after plugins that add collections:

```ts
plugins: [otherPlugin(), typeId()],
```

### Globals

Globals are not collection documents. `custom.typeId` on a Global must be `false` or omitted. `true` and prefix strings throw a configuration error.

### Prefixes

- An explicit prefix is validated exactly. It is not singularized, lowercased, trimmed, or otherwise normalized. It must match `^([a-z]([a-z_]{0,61}[a-z])?)?$`, be at most 63 characters, and not be empty.
- A derived prefix uses only the collection slug. Labels, translated names, GraphQL names, TypeScript names, and `dbName` are ignored. The plugin replaces `_` with `-`, calls Payload's `formatLabels(slug).singular` from the Payload root entry, splits on spaces, lowercases the words, and joins them with `_`.
- Derivation rejects a slug when any word contains a character outside ASCII letters, or when a multi-word result contains a one-letter word. Rejected examples: `APIKeys`, `HTMLPages`, `FAQs`, `a-b`, `users-2fa`, `uploads-v2`, `café-menus`, and `email/templates`. The error recommends an explicit prefix.
- Accepted examples: `articles` to `article`, `article-authors` to `article_author`, `ArticleAuthors` to `article_author`, `Article_Tags` to `article_tag`, `people` to `person`, `criteria` to `criterion`, `news` to `news`, and `data` to `datum`. Pluralization can produce an undesirable word such as `datum`; use an explicit prefix to fix it.
- Derived prefixes follow Payload's pluralization rules, which can change between Payload releases. For a prefix that stays fixed across Payload upgrades, set an explicit prefix before creating records.
- Duplicate effective prefixes among managed collections fail configuration and name both collection slugs. The plugin adds no automatic suffixes or namespaces.

### Configuration errors

Unknown collections, duplicate prefixes, invalid settings, the obsolete `custom.typeid` key, and managed field conflicts fail configuration. A managed collection with its own root-level `id` field, including one inside a flattened row, collapsible, or unnamed-tab layout, also fails. Nested `id` fields in groups, arrays, blocks, and named tabs are unaffected. In Secondary, an existing `type_id` field is rejected rather than overwritten.

## Identity lifecycle

Resubmitting an unchanged identity is accepted; changing or clearing it returns a Payload `APIError` (400). PostgreSQL guards also protect ordinary writes.

| Operation             | Primary                                      | Secondary                                       |
| --------------------- | -------------------------------------------- | ----------------------------------------------- |
| Create                | Generates `id`; rejects supplied ID          | Generates `type_id`; rejects supplied value     |
| Update                | Keeps omitted/unchanged ID; rejects mutation | Keeps omitted/unchanged value; rejects mutation |
| Bulk update           | Omit `id` from data                          | Rejects `type_id` in data                       |
| Duplicate             | New native TypeID                            | New TypeID; native ID behavior                  |
| Draft/publish/restore | Preserves document ID                        | Preserves TypeID; versions match parent         |
| Lookup/relationships  | TypeID is native ID                          | Use native IDs; query `type_id`                 |

REST, GraphQL, Local API, and Admin follow this contract. `overrideAccess` skips Payload access checks, not hooks or database guards.

## Strategy consequences

- **Routes:** In Primary, the TypeID is the native `id` in REST, GraphQL, Admin, and the Local API. In Secondary, native IDs stay in routes and `findByID()`; query `type_id` for TypeID lookups.
- **Relationships:** Primary stores TypeIDs in text-compatible relationship columns. Secondary keeps native relationship values. Prefixes repeat in relationship values.
- **Index cost:** Secondary adds a text `type_id` column, a unique index per collection, and parent-identity checks for version rows. Primary text IDs use more index and storage space than native UUIDs. See [Performance](#performance).
- **ID type:** `idType: "uuid"` is adapter-wide, so unmanaged and `custom.typeId: false` collections also get UUID native IDs. Secondary does not need it.
- **Prefix stability:** The prefix is part of every identifier and every installed guard. Changing it needs an operator-owned migration; see [Prefix and strategy changes](#prefix-and-strategy-changes).

## PostgreSQL guards and startup

| Guarantee                    | Primary                                  | Secondary                                             |
| ---------------------------- | ---------------------------------------- | ----------------------------------------------------- |
| Format and configured prefix | `CHECK` constraint                       | `CHECK` constraint                                    |
| Insert-time generation       | Trigger generates an omitted native `id` | Payload hook generates `type_id`                      |
| Uniqueness                   | Native primary key per collection        | Unique index per collection                           |
| Immutability                 | Trigger rejects changed `id`             | Trigger rejects changed document/version identity     |
| Version consistency          | Native Payload references                | Trigger requires version identity to match its parent |

Primary uses text-compatible ID/relationship/version columns (`idType: "uuid"`). Secondary preserves native IDs/relationships and requires text `type_id` plus per-collection uniqueness. SQL checks syntax, prefix, and suffix, not UUID version or variant bits. Payload handles relationships and foreign keys.

On each Payload start, the plugin installs missing guards for every managed table:

- Primary: a `CHECK` on `id` (prefix, 26 Base32 characters, first character `0`–`7`), a `BEFORE INSERT OR UPDATE` trigger that generates an ID when `id` is NULL, and a trigger branch that rejects changes to `id`.
- Secondary: a collection-specific `CHECK` for non-null `type_id` values and a `BEFORE UPDATE` trigger that rejects identity changes. Version tables receive a prefix/format/non-null check and a trigger that requires `version_type_id` to match the parent document and rejects later changes. Version tables have no uniqueness constraint, because many versions belong to one document.

Startup behavior:

- Guard installation runs in `onInit` through the adapter's `pool`. It checks out one connection and runs `BEGIN`, a transaction-scoped `pg_advisory_xact_lock`, the catalog reads, and the DDL as one transaction. A failure rolls back, so it installs nothing and leaves no lock. Other adapters log a warning and keep application-level rules only.
- Concurrent starts are safe. Instances starting against the same schema install one at a time, and a waiting instance validates the guards that the first one committed. Primary and Secondary each use their own lock key. Advisory locks need no special privileges.
- The pool must support `connect()`, as Payload's PostgreSQL adapter pool does. The lock ends with its transaction, so installation does not depend on one backend session across statements. A connection whose rollback fails is destroyed instead of being returned to the pool.
- Startup validates the schema. Secondary requires text-compatible types, `NOT NULL`, and a valid single-column unique index. Missing required columns or indexes fail closed.
- Startup validates existing guard objects against expected `pg_proc`, `pg_get_constraintdef` (with `convalidated`), and `pg_get_triggerdef` definitions, including trigger activation, event, function OID, and arguments. Mismatches fail with a manual repair instruction. Startup never drops or replaces an incompatible object.
- Existing rows must match the `CHECK`. Otherwise startup fails before any guard is installed.
- Missing compatible guards are installed transactionally when the startup role has DDL rights. Runtime roles need only application permissions.
- Primary startup rejects another PostgreSQL ID strategy before it reads or changes guard objects.
- Initial constraints may scan rows. Startup does not backfill.
- Objects are qualified with the adapter's `schemaName`. Without one, they are unqualified, matching Payload's tables.
- Triggers and `CHECK`s cover managed main tables. Versions and join tables reference those IDs through foreign keys, and the integration suite asserts both directions.
- Not covered: superusers and owners who can alter or disable guards, `DROP`/`TRUNCATE`, backup restores, privileged `session_replication_role = replica` sessions when a trigger is origin-enabled, and non-PostgreSQL adapters. Database administrators can alter guards.

## Existing-database adoption

This section covers Primary adoption, Secondary setup, backfill, and recovery. Payload and the application own schema migrations. The plugin never rewrites existing IDs or relationships, runs a data backfill at startup, or repairs incompatible database objects. Startup installs only missing guards.

Secondary adoption preserves native IDs and relations, but it is a staged schema and data migration. Use a maintenance window: stop API/Admin writes, workers, scheduled jobs, imports, and other database writers until activation is complete. Online migration is unsupported.

### Before you change the database

1. Make a backup or recovery point and test restoring it into an isolated database. `pg_restore --list` checks an archive's contents but does not prove a successful restore.
2. Record native IDs and types, relationships/foreign keys, business data, publication state, and version counts so they can be compared after migration.
3. Decide each collection's final prefix and physical table names (`dbName`, schema, and version table). Prefer explicit prefixes for identifiers used externally.
4. Generate and review migrations with the application's Payload version. Verify the generated SQL and snapshot for your installed adapter before applying them. The `payload migrate` application step is confirmed for Primary (`uuid`) and for Secondary with serial or UUID IDs in local runs, not CI; see [Verification status](#verification-status).

Payload's PostgreSQL schema builder omits `NOT NULL` for fields with conditional Admin visibility. Secondary hides `type_id` on create and shows it read-only on later document forms, so the plugin uses the adapter's schema hooks to mark document and version identity columns required. The hook supports the `rawTables` schema path and the completed Drizzle schema path used by older Payload releases. Review generated migrations and future schema changes as usual. Do not make manual SQL edits that leave migration snapshots inconsistent.

### Primary on an existing database

Primary replaces the managed native ID model with TypeID IDs. It requires PostgreSQL adapter `idType: "uuid"`, while the persisted prefixed IDs and related references are text-compatible. The plugin does not convert serial or UUID IDs, relationship values, version data, or foreign keys. Enabling primary TypeIDs on an existing collection changes its primary key and relationship types. Before activation, complete and verify an operator-owned migration of IDs, all references, and constraints, or use a new database. Existing rows must satisfy the configured TypeID prefix/format check before guards can be installed.

### Secondary on a fresh database

Create the final Payload configuration with `typeId({ strategy: "secondary" })`. Run `payload migrate:create` and review the generated migration and snapshot. The plugin's adapter schema hook makes `type_id` and versioned collections' `version_type_id` non-null in the generated schema. Payload also generates the per-collection unique index for `type_id`. Apply the reviewed migration with your application's migration workflow; see [Verification status](#verification-status). Then start the normal application. Startup fails if required physical schema invariants (columns, nullability, or unique index) are missing. Missing compatible format and immutability guards are installed transactionally when the startup role has the required DDL permissions. Incompatible existing guards fail closed.

Do not treat registration alone or development schema push as complete Secondary database setup. The repository-only [playground](https://github.com/klnap/payload-typeid/blob/main/example/README.md) has a disposable preparation script. It is not the production migration procedure.

### Secondary in an existing application

The following process preserves existing serial/integer and UUID IDs and their relationship values. Those two ID families were exercised in PostgreSQL 16 with Payload 3.94.2. Other custom ID representations are unverified.

#### 1. Add nullable columns

Use a temporary migration configuration without the plugin. Add optional text fields named `type_id` to each collection to be managed. Payload adds the corresponding `version_type_id` for versioned collections. Generate and apply a migration that adds nullable columns only. Do not add `NOT NULL` or uniqueness before backfill.

For example, the intended stage-one SQL for `articles` and `authors` is:

```sql
ALTER TABLE public.articles ADD COLUMN type_id varchar;
ALTER TABLE public.authors ADD COLUMN type_id varchar;
ALTER TABLE public._articles_v ADD COLUMN version_type_id varchar;
```

Use the table names and text-compatible type emitted for the actual adapter. Do not edit generated migration SQL without checking its snapshot. Payload's next `migrate:create` uses the latest snapshot as its before-state. Manually changing DDL alone can make later diffs incorrect.

#### 2. Run the packaged backfill

The npm archive includes `migrations/backfill-secondary.mjs`. It is an operator-invoked script, not part of plugin startup. Create a JSON file with the exact schema, managed collection tables and prefixes, optional version tables, and batch size:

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

The script resolves the PostgreSQL driver from the installed `@payloadcms/db-postgres` adapter. `batchSize` defaults to 250 and accepts integers from 1 to 5,000. Schema and table identifiers must be simple lowercase PostgreSQL names; the script validates and quotes them.

The script rejects malformed, wrong-prefix, or duplicate existing document values, and non-null version values that conflict with their parent. It preserves valid assigned values and fills only `NULL` document fields. Empty strings and other invalid values are not treated as missing. Each ordered `FOR UPDATE` batch is committed separately, and version identity is updated in batches. A failure rolls back the current batch, while earlier commits remain. Rerunning the same command resumes by selecting missing values and does not replace established identities. Do not run multiple copies, and do not allow application writes during the backfill.

For versioned collections, the script sets historical `version_type_id` to the current parent `type_id`. Multiple historical rows intentionally share one value; the version field is not unique. Without this backfill, an update whose `originalDoc` is reconstructed from an older version may not contain the new field. New UUIDv7 timestamps represent allocation time, not original document creation time.

Script success does not prove every application invariant. Separately verify that no document identity is null, all version rows have a parent and matching identity, relation values and foreign keys remain valid, the existing IDs and business content are unchanged, and publication and version counts match the recorded baseline. The script does not check every catalog object, final `NOT NULL`, or unique-index state. It writes identity columns directly and does not route content through Local API hooks.

#### 3. Generate final constraints and activate

After the backfill and data checks, switch to the final configuration with `typeId({ strategy: "secondary" })`. Remove the temporary application-owned `type_id` field to avoid a field-name collision. Run `payload migrate:create` again and review the generated migration. The final configuration's plugin schema hook makes the generated migration set both document and version identity columns `NOT NULL`, and the generated snapshot records the required state. Payload generates the unique index for the document field. Inspect the SQL and snapshot before applying.

Confirm that the generated migration includes `SET NOT NULL` for every managed `type_id` and versioned `version_type_id`, plus one unique index per managed document field. If not, stop and inspect the Payload version, adapter, plugin registration, snapshot, and final configuration. Do not edit only the SQL. Review rollback SQL; do not drop populated columns by default.

Apply the final migration with your application's migration workflow. Only then start the normal app with Secondary enabled. Startup validates text-compatible field types, `NOT NULL`, a valid single-column unique index, and existing guard definitions and state. It installs missing compatible format and immutability guards transactionally and fails closed on incompatible schema or guard objects.

Before reopening writes, verify that native lookups and relationships still work, TypeID field queries resolve the intended records, newly created documents receive `type_id`, and updates preserve it. Check that PostgreSQL catalogs show the expected constraints, index, and active triggers. Test that an invalid prefix, a duplicate, and an ordinary SQL identity mutation are rejected.

### Verification status

Confirmed in local runs of the `tests/fixtures/native-migrations` procedure (not CI). Each run used a consumer project outside the repository that installed `@klnap/payload-typeid@0.3.15` from the npm registry, with Payload 3.94.2, `@payloadcms/db-postgres` 3.94.2, PostgreSQL 16 (`postgres:16-alpine`), and Node 26.13.1. `payload migrate` applied a generated initial migration and a later schema migration, and the fixture checks passed after each migration and after restart. Confirmed for the Primary strategy with `idType: "uuid"`, and for the Secondary strategy with serial and UUID native IDs. The checks cover the schema, relationships, and version rows (see `tests/fixtures/native-migrations/verify.mjs`).

Not confirmed: CI coverage (no CI job runs `payload migrate`), other Payload versions, the Node 22.14 minimum, `payload migrate:down`, guard and trigger behavior, and production databases. The integration suite directly exercised equivalent PostgreSQL DDL and the packaged backfill; that is not an end-to-end CLI migration test. Confirm the application-owned migration in your application and toolchain before production use.

Other verified coverage:

- The concurrency suite runs in CI against the packed package on every tested Payload version. It starts two independent instances on one empty schema, for Primary and for Secondary. It also checks that a restart replaces no object, that a failed installation rolls back, and that no lock or open transaction is left behind. It does not use a transaction-mode pooler. Transaction-pooling compatibility was exercised once, outside CI, against PgBouncer 1.26.1 in transaction mode on PostgreSQL 16, and not against any hosted service. Only the native PostgreSQL results are covered by CI.
- Schema push is exercised by the primary PostgreSQL suite on Payload 3.1.1, 3.68.4, 3.71.0, and 3.94.2. That suite also checks primary, relationship, array and block parent, version, and internal-table column types, and foreign-key type alignment.
- The Secondary adoption suite runs on PostgreSQL 16 with Payload 3.94.2 only. It exercises serial and UUID IDs, preserved relations, the packaged backfill with interruption and resume, version metadata backfill, unique-index failure rollback, native lookup, update, duplicate, and version restore, and startup schema validation.
- The playground's automatic preparation is only for its disposable schema. Use this staged procedure for real applications.

### Interruption and recovery

- A committed backfill batch remains after interruption. Rerun the same script and config with writers stopped.
- A failed batch rolls back. Earlier committed values are preserved.
- Invalid, duplicate, or wrong-prefix existing values require operator investigation. The script and plugin do not silently replace them.
- If the final migration or startup fails, keep writes stopped, inspect the actual database state, and repair through an application-owned migration. Do not bypass startup validation or disable guards.
- The schema migration, each backfill batch, final constraints, and plugin guard installation are separate operations. Only the guard installation is one transactional plugin-owned DDL operation. The whole adoption is not atomic and does not provide zero-downtime migration.

## Prefix and strategy changes

A prefix is part of every identifier and the installed guard definitions. Changing it does not affect only future documents. Old values retain the previous prefix, and existing constraints and triggers no longer match the new configuration. Startup fails closed. The plugin does not rewrite IDs or replace guards. Coordinate an operator-owned data and guard migration before changing the setting.

Switching Primary to Secondary, or Secondary to Primary, is not a configuration-only migration. The plugin does not move values between `id` and `type_id`, rewrite foreign keys, alter primary keys, or remove old guards. Removing Secondary stops plugin management but leaves its column, index, and values in place. Roll back application configuration separately from schema and data changes. Restore a tested backup only when intentionally reverting committed data.

## TypeID utilities

```ts
import {
  fromUUID,
  generateTypeId,
  isTypeId,
  parseTypeId,
  toUUID,
  type TypeID,
} from "@klnap/payload-typeid";

const id: TypeID<"article"> = generateTypeId("article");
const parsed = parseTypeId(id, "article"); // checks the expected prefix at runtime
const sameId = fromUUID("article", toUUID(id));
isTypeId(sameId, "article"); // true
```

`generateTypeId(prefix)` creates a UUIDv7-backed TypeID. `parseTypeId(unknown)` returns `{ prefix, uuid }`, throws `TypeError` on invalid input, and checks an optional prefix at runtime. `isTypeId(value[, prefix])` validates and narrows. `fromUUID(prefix, uuid)` encodes a canonical UUID of any version; `toUUID(value)` decodes it.

Exports: `TypeID<Prefix>`, `TypeIdOptions` (`strategy`, `collections`), and `TypeIdStrategy` (`"primary" | "secondary"`). Utilities accept prefixless TypeIDs; collection prefixes cannot be empty. Branding is compile-time only, so validate untrusted input at runtime. Generated Payload types do not infer prefixes. Secondary `type_id` may type as `string | null` despite the SQL `NOT NULL`. UUIDv7 is not strictly monotonic within one millisecond or across processes. Primary `id` remains a Payload-generated string. Generation and conversion are synchronous, stateless, and local; they do not access the database or network.

## Performance

See the [performance guide](https://github.com/klnap/payload-typeid/blob/main/PERFORMANCE.md) for the measured local snapshot and reproduction steps. Secondary adds index and storage cost. Primary is not guaranteed faster. The published numbers come from one local run on one dataset, so treat them as descriptive, not service-level expectations.

## Security

- Validate untrusted TypeIDs against the expected prefix at runtime, for example with `isTypeId(value, "article")` or `parseTypeId(value, "article")`.
- Pass the authenticated user and request with `overrideAccess: false`. `overrideAccess` skips Payload access checks, not hooks or database guards.
- TypeIDs are identifiers, not credentials. Prefixes reveal entity type, and UUIDv7 reveals approximate creation time. Authorization still governs access.
- Report vulnerabilities through [GitHub's private vulnerability reporting](https://github.com/klnap/payload-typeid/security/advisories/new). See [SECURITY.md](https://github.com/klnap/payload-typeid/blob/main/SECURITY.md).

## Documentation and license

- [Payload playground](https://github.com/klnap/payload-typeid/blob/main/example/README.md) (repository-only; not included in npm)
- [Payload custom ID fields](https://payloadcms.com/docs/fields/default-fields#custom-id-fields) and [collection hooks](https://payloadcms.com/docs/hooks/collections)
- [TypeID format specification](https://github.com/jetify-com/typeid/blob/main/spec/README.md)
- [RFC 9562, UUIDv7](https://www.rfc-editor.org/rfc/rfc9562.html#section-5.7)
- [PostgreSQL constraints](https://www.postgresql.org/docs/current/ddl-constraints.html) and [triggers](https://www.postgresql.org/docs/current/sql-createtrigger.html)

MIT © klnap. See [LICENSE](./LICENSE).
