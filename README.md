# @klnap/payload-typeid

Type-safe TypeID identifiers for Payload CMS with PostgreSQL integrity guards. Use TypeID as the native document ID, or add it as `type_id` while preserving the application's native IDs and relationships.

```text
article_01m8d47saaepfr8kaw7mqdxs1h
author_01m8d47sabf8ca5x5s9smzr0qz
```

## Install

```sh
bun add @klnap/payload-typeid
# or
npm install @klnap/payload-typeid
```

## Choose an identity strategy

|                          | Primary (default)                                               | Secondary                                                  |
| ------------------------ | --------------------------------------------------------------- | ---------------------------------------------------------- |
| TypeID                   | Payload's native `id`                                           | Additional `type_id` field                                 |
| Native lookup and routes | Use TypeID                                                      | Continue using the native ID                               |
| Relationships            | Reference TypeID IDs                                            | Keep existing native IDs and references                    |
| Existing database        | Operator-owned ID and relationship migration, or a new database | Additive schema migration and backfill                     |
| Common fit               | New apps choosing semantic native IDs                           | Apps that intentionally retain their native identity model |

Primary changes the native identity model of every managed collection. Secondary adds a semantic identifier without replacing native IDs. Both strategies use the same generator, prefixes, utilities, and Payload lifecycle hooks. Primary is the default: `typeId()` is equivalent to `typeId({ strategy: "primary" })`.

### Primary

Use Primary when the TypeID should be Payload's document ID. `findByID()`, document routes, and relationships use that TypeID. For PostgreSQL, managed collections require `idType: "uuid"`; Payload stores the prefixed ID in text-compatible columns.

```ts
import { postgresAdapter } from "@payloadcms/db-postgres";
import { buildConfig } from "payload";
import { typeId } from "@klnap/payload-typeid";

export default buildConfig({
  secret: process.env.PAYLOAD_SECRET!,
  collections: [{ slug: "articles", fields: [{ name: "title", type: "text" }] }],
  db: postgresAdapter({
    idType: "uuid",
    pool: { connectionString: process.env.DATABASE_URL! },
  }),
  plugins: [typeId()],
});
```

On an existing database, enabling Primary does not convert IDs or relationships. Migrate primary IDs, relationship and version values, and foreign keys before activating it, or use a new database. Development schema push is not a data migration.

### Secondary

Use Secondary when the application's native IDs and relationships must remain unchanged. `findByID()` and Payload routes continue to use native IDs; query TypeIDs through the additional indexed field.

```ts
plugins: [typeId({ strategy: "secondary" })],
```

This registration assumes the required schema migration has been applied. On PostgreSQL, the plugin uses the adapter's schema hook so native migrations and schema push include `NOT NULL` for `type_id` and, on versioned collections, `version_type_id`; the generated unique index is also included. Existing data still needs an operator-owned staged migration and backfill before these constraints can be applied. Follow [MIGRATING.md](./MIGRATING.md) for fresh databases and existing serial- or UUID-ID applications. The plugin does not migrate data at startup.

For a TypeID lookup from an authenticated route, validate untrusted input and keep Payload access control enabled:

```ts
import { isTypeId } from "@klnap/payload-typeid";

const requestedId: unknown = request.params.typeId;
if (!isTypeId(requestedId, "article")) {
  return Response.json({ error: "Invalid article TypeID" }, { status: 400 });
}

const result = await payload.find({
  collection: "articles",
  where: { type_id: { equals: requestedId } },
  limit: 1,
  overrideAccess: false,
  user: authenticatedUser,
});
const article = result.docs[0];
if (!article) return Response.json({ error: "Article not found" }, { status: 404 });
```

Supply the user/request context required by your access policies. TypeIDs identify documents; they are not credentials or authorization tokens.

## Configuration

Collections are managed by default. Configuration is plugin-wide, and collection `custom.typeId` overrides the central `collections` option, which overrides the default derived prefix:

```ts
typeId({
  strategy: "secondary",
  collections: {
    articles: "article", // explicit prefix
    authors: true, // derive from slug
    categories: false, // opt out and retain native IDs
  },
});
```

`true` selects the derived prefix, a string sets an exact prefix, and `false` opts out. Globals keep native behavior. Central keys must name collections in the final Payload config. Register this plugin after plugins that add collections when using Payload versions that apply plugins in array order. Invalid settings, unknown collection keys, duplicate effective prefixes, and an existing `id` (Primary) or `type_id` (Secondary) field fail configuration rather than being overwritten.

Derived prefixes use Payload's label formatting and singularization, such as `articles` → `article` and `article-authors` → `article_author`. Use an explicit prefix when IDs are persisted in URLs or external systems: a derived prefix can change when a slug or Payload formatting behavior changes. Collection prefixes must be non-empty lowercase ASCII letters or underscores, start and end with a letter, and be at most 63 characters. Prefixes must be unique across managed collections.

Changing a prefix on a managed database is an operator-owned migration. Existing values retain the old prefix, and the plugin fails closed when installed guard definitions no longer match; it does not rewrite IDs or replace guards. Switching strategies is also not a migration.

## Identity lifecycle

Payload hooks and PostgreSQL guards together define identity behavior. `overrideAccess` skips Payload access checks, but does not skip plugin hooks or database constraints and triggers.

| Operation                              | Primary                                                                                     | Secondary                                                                                   |
| -------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Create                                 | Generates native `id`; supplied `id`/`customID` is rejected                                 | Generates `type_id`; supplied `type_id` is rejected                                         |
| Update omitting identity               | Keeps existing `id`                                                                         | Keeps existing `type_id`                                                                    |
| Update resubmitting unchanged identity | Accepted; redundant `id` input is removed                                                   | Accepted, including Admin resubmission                                                      |
| Change or clear identity               | Payload APIError (status 400) rejects changes; database trigger also rejects direct updates | Payload APIError (status 400) rejects changes; database trigger also rejects direct updates |
| Bulk update by `where`                 | Do not include `id` in data                                                                 | A `type_id` property in bulk update data is rejected                                        |
| Duplicate                              | Receives a fresh TypeID ID                                                                  | Keeps native ID semantics and receives a fresh `type_id`                                    |
| Draft, publish, restore                | Retains the logical document's TypeID ID                                                    | Retains the document's `type_id`; versions must match the parent                            |
| Relationships                          | Use TypeID as the native relationship ID                                                    | Continue to use the native relationship ID                                                  |
| REST, GraphQL, Local API               | Native Payload ID semantics                                                                 | Native Payload ID semantics; `type_id` is queried as a field                                |

An unchanged submitted value is not a mutation. The Secondary field configuration hides `type_id` on create and displays it read-only on document forms after creation; Primary hides its native `id` field. Both strategies reject identity mutation in the Payload hook with a public `APIError` carrying status 400; PostgreSQL independently protects stored values for ordinary database roles. With the exact packed package on a disposable Payload 3.94.2/PostgreSQL consumer, a Secondary REST mutation returned HTTP 400 and a subsequent GET confirmed the stored identity was unchanged. That HTTP check was not repeated for Primary after the error correction. Privileged database administrators can alter or disable database protections.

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
const parsed = parseTypeId(id, "article"); // expected prefix is checked at runtime
const uuid = toUUID(id);
const sameId = fromUUID("article", uuid);
isTypeId(sameId, "article"); // true
```

- `generateTypeId(prefix)` generates a UUIDv7-backed TypeID.
- `parseTypeId(value)` accepts `unknown`, returns `{ prefix: string; uuid: string }`, and throws `TypeError` for invalid input. With an expected prefix, it checks that value at runtime and infers the literal prefix.
- `isTypeId(value[, expectedPrefix])` validates at runtime and narrows to the checked prefix when supplied.
- `fromUUID(prefix, uuid)` encodes a canonical hyphenated UUID of any version; it does not convert that UUID into UUIDv7. `toUUID(value)` returns the canonical UUID encoded in a TypeID.
- `TypeID<Prefix>`, `TypeIdOptions`, and `TypeIdStrategy` are exported types. `TypeIdOptions` contains only `strategy` and `collections`; `TypeIdStrategy` is `"primary" | "secondary"`.

Standalone utilities support the prefixless format using an empty prefix; collection prefixes cannot be empty. The generator sets UUID version 7 and the RFC variant but does not promise strict monotonicity within one millisecond or across processes. `TypeID<Prefix>` is compile-time information, not runtime validation. Payload-generated document types do not infer the configured prefix; Secondary's generated `type_id` may remain `string | null` although the final PostgreSQL column is `NOT NULL`.

## PostgreSQL guarantees

PostgreSQL is the only adapter with database-level guard integration. Primary managed IDs and their relationship/version references use text-compatible storage, with `idType: "uuid"` required in the adapter config. Secondary preserves the native ID schema and requires a text-compatible `type_id`, `NOT NULL`, and a valid unique index per managed collection.

| Guarantee                    | Primary                                  | Secondary                                         |
| ---------------------------- | ---------------------------------------- | ------------------------------------------------- |
| Format and configured prefix | PostgreSQL `CHECK`                       | PostgreSQL `CHECK`                                |
| Database-side generation     | Insert trigger generates an omitted `id` | Payload hooks generate `type_id`                  |
| Uniqueness                   | Native primary key, per collection       | Unique index, per collection                      |
| Immutability                 | Trigger rejects changed `id`             | Trigger rejects changed document/version identity |
| Version consistency          | Native Payload references                | Trigger requires version identity to match parent |

Payload hooks validate normal operations. PostgreSQL constraints/triggers protect ordinary database writes. Primary SQL guards generate an ID if a raw insert omits it; Secondary SQL does not generate `type_id`. SQL checks validate TypeID syntax, prefix, and suffix range, but do not validate encoded UUID version or variant bits. Native Payload relationships and foreign keys remain authoritative.

On startup, the plugin validates existing columns, indexes, constraints, functions, trigger definitions and active states. It installs missing compatible guards transactionally and fails closed on incompatible existing objects; it does not replace them. First installation requires schema DDL permissions. After guards exist, a restricted runtime role can start without DDL rights if its normal application permissions are sufficient. Initial constraint installation can validate existing rows; normal startup does not backfill documents. A database owner or administrator can alter/disable protections, use privileged replication modes, or restore old data; those actions are outside the protection boundary.

## Compatibility and performance

- ESM-only; zero runtime dependencies.
- Node.js `>=22.14.0`; Payload peer dependency `^3.1.1`.
- Primary integration has been exercised on Payload 3.1.1, 3.68.4, 3.71.0, and 3.94.2. Secondary schema push and document/version creation were exercised on those same versions. Native migration generation/application was additionally exercised on 3.1.1 and 3.94.2; staged serial/UUID adoption was exercised on 3.94.2. This does not cover every Payload 3.x release.
- PostgreSQL integration tests use 16. The exact packed Secondary consumer and historical benchmark used PostgreSQL 17.6. Other versions are unverified.
- TypeScript declarations require 5.0 or later; checks included 5.0.4, 5.8.3, and 7.0.2.
- Other database adapters do not receive PostgreSQL guards and are not integration-tested.

One local 10k-record run measured median create/update latencies of 16.97/24.52 ms for native Payload, 14.88/24.54 ms for Primary, and 17.97/28.43 ms for Secondary. This does not establish a Primary speedup or a repeatable Secondary regression. Secondary adds text and unique-index storage and version-parent checks. See [performance results and methodology](./docs/performance.md).

## Documentation and license

- [Secondary adoption, migrations, and backfill](./MIGRATING.md)
- [Performance measurements and reproduction](./docs/performance.md)
- [Payload playground](https://github.com/klnap/payload-typeid/blob/main/example/README.md) (repository-only; not included in npm)
- [Payload custom ID fields](https://payloadcms.com/docs/fields/default-fields#custom-id-fields)
- [Payload collection hooks](https://payloadcms.com/docs/hooks/collections)
- [TypeID format specification](https://github.com/jetify-com/typeid/blob/main/spec/README.md)
- [RFC 9562, UUIDv7](https://www.rfc-editor.org/rfc/rfc9562.html#section-5.7)
- [PostgreSQL constraints](https://www.postgresql.org/docs/current/ddl-constraints.html) and [triggers](https://www.postgresql.org/docs/current/sql-createtrigger.html)

MIT © klnap. See [LICENSE](./LICENSE).
