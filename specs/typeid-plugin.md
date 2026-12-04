# `@klnap/payload-typeid` implementation specification

## Evidence baseline

- Peer range `^3.1.1`. Development dependencies pin the latest stable Payload `3.94.2`.
- PostgreSQL 16 integration fixtures run against Payload `3.1.1`, `3.68.4`, `3.71.0`, and `3.94.2`, with required `idType: "uuid"`.
- `flattenAllFields` is exported from the Payload root entry in `3.1.1`. The package's minimum version is set by this export. Payload `3.1.0` and `3.0.0`–`3.0.2` do not export it. See [PR #9299](https://github.com/payloadcms/payload/pull/9299).
- `formatLabels` is exported from the Payload root entry in every `3.x` release from `3.0.0` through `3.94.2` (129 releases checked). Its implementation is identical in every release, and every release depends on `pluralize@8.0.0`.
- `formatLabels` is exported from `payload/shared` only from `3.31.0`. The package imports it from the root entry, so the `^3.1.1` peer range is preserved without a private import or new dependency.
- Derived prefixes match across the four integration fixtures (`3.1.1`, `3.68.4`, `3.71.0`, `3.94.2`) over a 39-slug corpus that covers regular, irregular, uncountable, compound, camel-case, acronym, underscore, digit, and non-ASCII slugs.
- Payload detects custom IDs from a root-level `id` field before it traverses layout fields. Prepending the plugin-owned field avoids the nested-layout defects in [issue #13695](https://github.com/payloadcms/payload/issues/13695) and [issue #14927](https://github.com/payloadcms/payload/issues/14927).
- Encoding is implemented in this package; the fixtures in `tests/fixtures` pin its output.
- UUIDv7: <https://www.rfc-editor.org/rfc/rfc9562.html#section-5.7>.

## Public API

- `typeId(options?)` is a Payload plugin. It manages only collections whose effective setting is `true` or a prefix string.
- `CollectionConfig.custom.typeId` accepts `true`, a prefix string, `false`, or `undefined`. The key is camelCase. The obsolete `custom.typeid` key throws a configuration error.
- `TypeIdOptions` exposes `strategy` and `collections`. `strategy` is `"primary"` by default and accepts only `"primary"` or `"secondary"`.
- Payload's `CollectionCustom` and `GlobalCustom` accept `Record<string, any>` in the inspected releases. Consumers type `custom.typeId` without module augmentation.
- `generateTypeId(prefix)`, `parseTypeId(value[, expectedPrefix])`, `isTypeId(value[, expectedPrefix])`, `fromUUID(prefix, uuid)`, and `toUUID(value)` implement the TypeID codec locally.
- Parsing without an expected prefix returns `prefix: string`; passing an expected prefix validates it at runtime and returns that literal type. The type guard only narrows to a literal prefix when the caller provides that prefix for runtime comparison.
- `TypeID<Prefix>` is a compile-time template-literal type, not runtime proof.
- Payload-generated types do not infer the configured strategy or prefix. In the verified secondary fixture, Payload emits `type_id?: string | null` although the activated database requires a value; validate it at application boundaries. Primary `id` remains a Payload-generated string.

## Default-on and precedence

- Registering `typeId()` manages every collection by default. A collection with no setting gets a prefix derived from its slug.
- Each setting has four states:

| Value                 | Effective result                                                    |
| --------------------- | ------------------------------------------------------------------- |
| `true`                | Managed; prefix derived from the collection slug (same as omitted). |
| prefix string         | Managed; prefix used exactly as written.                            |
| `false`               | Unmanaged; native ID strategy preserved (opt-out).                  |
| omitted / `undefined` | Inherits the central value; derived prefix when none exists.        |

- Precedence: model `custom.typeId`, then central `collections[slug]`, then the derived default. A model `false` opts out even when the central value names the collection.
- The resolver runs before prefix derivation and validation. Shadowed central prefixes are not validated, and they cannot cause collisions.
- Structural errors are still reported for shadowed central values: invalid types and unknown collection slugs.

## Prefix derivation

- Derivation uses only the collection slug. Labels, translated names, GraphQL names, TypeScript names, and `dbName` are ignored.
- The derivation replaces `_` with `-`, calls `formatLabels(slug).singular` from the Payload root entry, splits on spaces, lowercases the words, and joins them with `_`.
- The derivation rejects a result when any word contains a character outside ASCII letters, or when a multi-word result contains a one-letter word. One-letter words come from acronym splitting in `formatLabels`, such as `APIKeys` to `A P I Key`.
- Rejected examples: `APIKeys`, `HTMLPages`, `FAQs`, `a-b`, `users-2fa`, `uploads-v2`, `café-menus`, and `email/templates`. The error recommends an explicit prefix.
- Accepted examples: `articles` to `article`, `article-authors` to `article_author`, `ArticleAuthors` to `article_author`, `Article_Tags` to `article_tag`, `people` to `person`, `criteria` to `criterion`, `news` to `news`, and `data` to `datum`. The `data` result shows that pluralization can produce an undesirable word; an explicit prefix is the remedy.
- No inflection engine, dependency, private Payload import, or suffix/counter scheme is added.

## Explicit prefix validation

- Explicit prefixes are validated exactly. They are not singularized, lowercased, trimmed, or otherwise normalized.
- Grammar: `^([a-z]([a-z_]{0,61}[a-z])?)?$`, maximum length 63. The plugin additionally rejects the empty string.
- Duplicate effective prefixes among managed collections fail with both collection slugs in the message. Collision checks use only resolved managed prefixes. No automatic suffixes or namespaces are added.

## Identifier contract

- TypeID follows the official format: optional prefix, `_` separator, and 26 lowercase Crockford Base32 characters encoding 128 big-endian bits.
- Newly generated identifiers use UUIDv7 timestamps and secure random bits from `crypto.randomBytes`.
- Codec utilities accept prefixless values and non-v7 UUID payloads. `isTypeId` checks structure and overflow, not UUID version.
- The package does not guarantee monotonicity within one millisecond or across processes.

## Collection scope and lifecycle

- In primary mode, managed collections receive one native hidden root-level text `id` field. Its field hooks generate IDs on create and duplicate. Its access settings disallow client updates.
- Collection operation hooks reject caller-supplied IDs on create (`data.id` and `customID`) and ID updates (`data.id`), including trusted override-access calls.
- A managed collection with its own root-level `id` field (including inside flattened row, collapsible, or unnamed-tab layouts) fails during plugin execution. Nested group, array, block, and named-tab fields named `id` are unaffected.
- Plugin order: `plugin.order = Number.MAX_SAFE_INTEGER`, which is honored by Payload `3.94.x`. Payload `3.1.1` applies plugins in array order, so consumers register `typeId()` after plugins that add collections.
- Globals are not collection documents. `custom.typeId` on a Global must be `false` or omitted. `true` and prefix strings throw.
- REST, GraphQL, Admin, and the Local API retain native Payload `id` semantics in both strategies. Primary uses the TypeID as `id`; secondary adds `type_id` without changing native identity resolution.

## Identity strategies

`typeId()` is equivalent to `typeId({ strategy: 'primary' })`. Primary remains the default and preserves the existing contract in this specification.

`typeId({ strategy: 'secondary' })` injects one root-level, required, unique, non-localized text field named exactly `type_id` into each managed collection. It does not replace or reinterpret the native `id`, and it does not install primary ID guards. The field is read-only in Admin. Collection and field hooks generate it on create, retain it on update and version restore, generate a fresh value when duplicating, and reject caller attempts to set or change it through Payload operations, including access overrides.

Both strategies use the same generator, prefix resolver, TypeID format, and collection opt-out. The strategy is plugin-wide. An existing `type_id` field is rejected rather than overwritten. Secondary mode does not require PostgreSQL `idType: 'uuid'`.

### Secondary database contract

The verified secondary database integration is PostgreSQL. The plugin appends a native PostgreSQL `beforeSchemaInit` hook to mark each managed `type_id` and versioned `version_type_id` as NOT NULL in the adapter schema. Native Payload migrations and schema push therefore see the required columns; Payload generates the unique index for each managed document field. For existing data, the application-owned migration still stages nullable columns, backfills them, then applies the final requiredness and unique index before activation. Startup validates text-compatible types, requiredness, uniqueness, and installs missing plugin-owned `CHECK` constraints and immutable-update triggers in one PostgreSQL transaction. Existing incompatible guard objects fail closed and are never replaced. Guard installation requires DDL permissions; it does not repair or change application-owned schema.

The database `CHECK` enforces the configured collection prefix and canonical TypeID suffix syntax. The trigger rejects changes to an established `type_id`, including direct SQL updates performed by ordinary application roles. Version tables require a valid `version_type_id` matching the parent document on insert and update; the field is immutable, checked non-null, and not unique because multiple versions belong to one logical document. Payload hooks generate UUIDv7-based identifiers and reject caller-supplied values. The SQL format check does not independently decode and enforce UUID version/variant bits. A PostgreSQL owner or administrator can alter or disable guards and is outside this protection boundary. Non-PostgreSQL adapters receive a warning and rely on Payload-level validation; they are not integration-tested.

Historical Payload version rows need the same document `type_id` in their `version_type_id` column. Without that backfill, an update whose `originalDoc` is reconstructed from an older version may not contain the new field. Version values are intentionally not unique: many versions belong to one logical document.

### Secondary strategy adoption

Secondary adoption preserves native IDs and relationships, but requires staged schema and data changes. The executable operator procedure, Payload CLI caveats, backfill behavior, and recovery steps are in [`README.md`](../README.md#existing-database-adoption). Its essential constraints are:

- Stop application writes, workers, scheduled jobs, and imports during the migration. Online migration is unsupported.
- First add nullable `type_id` and (for versioned collections) nullable `version_type_id` columns through a reviewed application-owned Payload migration. The migration config should model the temporary field without registering the plugin; do not make columns required before backfill.
- Run the packaged `migrations/backfill-secondary.mjs` as an explicit operator action. It preserves valid existing values, assigns only missing document values in bounded transactions, backfills version values, and can resume after committed batches. It does not execute at plugin startup.
- Validate document values, version-parent matches, relations, native IDs, and business state. Generate the final migration with the plugin config and verify that the generated SQL and snapshot include required document/version identity columns and the generated per-collection unique indexes.
- Only after schema and data are ready should the normal plugin start and install/validate its format and immutability guards. The guard DDL transaction does not make the entire migration atomic.

The migration CLI SQL-application step was not verified in the final documentation review environment: `payload migrate` failed in the CLI runtime before executing migration SQL. The integration suite directly exercised equivalent PostgreSQL DDL and the packaged backfill, which is not an end-to-end CLI migration test. Confirm the application-owned migration in the target application and toolchain before production use.

The data backfill intentionally updates only identity columns rather than routing content through Local API hooks. Serial and UUID primary-key adoption were tested; custom ID representations remain unverified. A failed batch rolls back while previously committed batches remain safe to resume. Keep the write freeze in place and run only one copy.

### Strategy changes and removal

Changing Primary to Secondary, or Secondary to Primary, is not an automatic migration. The plugin does not move identities between `id` and `type_id`, alter primary keys, rewrite relations, or remove old guards. Plan and verify an operator-owned migration for the target strategy. Removing Secondary stops plugin management but does not drop the column, index, or assigned values. Roll back application configuration separately from schema/data changes; restore a verified backup only when intentionally reverting completed data changes.

### Prefix changes

The configured prefix is embedded in generated identities and PostgreSQL guard definitions. Existing identifiers keep their original prefix. If the effective prefix changes while values and guards remain unchanged, the old values no longer satisfy the new prefix and the existing guard definitions no longer match the expected definitions. Startup fails closed; the plugin neither rewrites values nor replaces guards. Coordinate an operator-owned migration of affected values and guard objects before changing the application configuration. There is no automatic prefix migration.

## Primary storage, compatibility, and existing data

- PostgreSQL 16 is the only adapter represented by the integration suite. Payload maps a custom `id: { type: 'text' }` to a `varchar` primary key. Relationship columns use the referenced collection's native ID type.
- The integration suite inspects primary, relationship, array/block parent, version, and internal-table column types. It also checks foreign-key type alignment.
- PostgreSQL primary mode requires adapter `idType: "uuid"` when at least one collection is managed. Startup rejects another PostgreSQL ID strategy before reading or changing guard objects. Secondary mode does not require this setting.
- Enabling primary TypeIDs on an existing collection changes its primary key and relationship types. The plugin does not migrate existing IDs, relationships, or versions. Migrate data first or use a new database. Secondary mode preserves those values.
- Text identifiers use more index and storage space than native UUIDs. Prefixes also repeat in relationship values.
- Derived prefixes depend on Payload's pluralization rules. Consumers who need a prefix to stay fixed across Payload upgrades set an explicit prefix before creating records. A prefix change on a managed database requires operator coordination: old values remain, while startup rejects the old guard definitions rather than silently accepting or replacing them.

## Errors, security, and performance

- Invalid codec inputs throw `TypeError`. `isTypeId` returns `false`.
- Caller-supplied identity values cannot create or mutate managed identities through the documented Payload operations. Selection and access remain governed by Payload's native access policies. Active PostgreSQL constraints/triggers also protect ordinary direct writes; privileged database administration is outside the protection boundary.
- IDs are not credentials. Prefixes reveal entity type. UUIDv7 reveals approximate creation time. Authorization still governs access.
- Generation and conversion are synchronous, stateless, and local. They do not access the database or network.

## Verification

- Unit tests (`tests/index.test.ts`): official TypeID vectors, round trips, malformed inputs, UUIDv7 bits, concurrent generation, default-on behavior, the full model/central precedence table, derivation (accepted and rejected slugs, label independence), explicit prefix validation, duplicate and shadowed-collision handling, obsolete key rejection, Global rules, layout-level ID conflicts, nested `id` fields, arrays and blocks, and ID ownership hooks.
- PostgreSQL integration (`tests/postgres.integration.ts`): run against `3.1.1`, `3.68.4`, `3.71.0`, and `3.94.2`, with `idType: "uuid"`. Covers primary mode, central and model precedence, explicit exclusion, unspecified collections, collections introduced by other plugins, derived and explicit prefixes, managed/unmanaged relationships, uploads, polymorphic relationships, drafts and autosave, localization, duplication, Global rows, and column and foreign-key type checks.
- Secondary adoption integration (`tests/postgres.secondary.integration.ts`): PostgreSQL 16 and Payload 3.94.2. Exercises existing serial and UUID IDs, preserved relations, the packaged null-only multi-batch backfill with injected interruption and resume, version metadata backfill, unique-index failure rollback, native lookup/update/duplicate/version restore, and startup schema validation. It does not execute the `payload migrate` CLI or establish compatibility across every supported Payload/PostgreSQL version.
- CI packed-consumer checks: TypeScript and runtime checks against the packed tarball. The consumer runtime check exercises the default derived prefix and an explicit opt-out.

## Non-goals

No UUID mapping table, database extension or type, adapter patch, plugin-owned migration framework, API middleware, telemetry, caches, custom Admin UI, global identifier registry, centralized Global configuration, configuration profiles, or additional singularization option.

## Database guards (PostgreSQL)

- On each Payload start, the plugin installs missing SQL guards for every managed table: a `CHECK` on `id` (prefix, 26 Base32 characters, first character `0`–`7`), a `BEFORE INSERT OR UPDATE` trigger that generates an ID when `id` is NULL, and a trigger branch that rejects changes to `id`.
- `payload_typeid_encode(hex)` and `payload_typeid_uuid_v7_hex()` implement the same encoding and UUIDv7 layout as `generateTypeId`. Tests assert that the SQL encoder and `fromUUID` agree.
- Installation runs in `onInit` through the adapter's `pool`. The whole script is one query, so a failure installs nothing. Other adapters log a warning and keep application-level rules only.
- Objects are qualified with the adapter's `schemaName`; without one they are unqualified, matching Payload's tables. Function bodies call each other with the same qualification.
- Existing objects are validated against `pg_proc` metadata and body, `pg_get_constraintdef` plus `pg_constraint.convalidated` and the checked column, and `pg_get_triggerdef` plus trigger activation, event, function OID, and arguments. Existing mismatches fail with a manual repair instruction; startup never drops or replaces them.
- Existing rows must match the `CHECK`; otherwise startup fails before any guard is installed.
- Secondary mode installs a collection-specific `CHECK` for non-null `type_id` values and a `BEFORE UPDATE` trigger that rejects identity changes. Version tables receive a prefix/format/non-null check and a trigger that requires `version_type_id` to match the parent document and rejects later changes, without a uniqueness constraint on historical versions.
- Secondary guard installation requires application startup DDL permissions. The plugin verifies existing definitions and activation and refuses to replace altered objects. PostgreSQL owners/administrators can disable these protections; ordinary application roles are the supported enforcement boundary.
- Scope: triggers and CHECKs cover managed main tables. Versions and join tables reference those IDs through foreign keys; the integration suite asserts both directions.
- Not covered: superuser actions, `DROP`/`TRUNCATE`, backup restores, privileged `session_replication_role = replica` sessions when a trigger is origin-enabled, and non-PostgreSQL adapters.
