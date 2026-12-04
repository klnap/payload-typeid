# @klnap/payload-typeid

Type-safe TypeID identifiers for Payload CMS with PostgreSQL integrity guards. Use TypeID as Payload's native ID or add `type_id` while preserving native IDs and relationships.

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

## Choose a strategy

|                      | Primary (default)                            | Secondary                 |
| -------------------- | -------------------------------------------- | ------------------------- |
| TypeID               | Native `id`                                  | Additional `type_id`      |
| Lookup/relationships | TypeID                                       | Native IDs preserved      |
| Existing database    | Migrate IDs/references or use a new database | Schema migration/backfill |
| Best fit             | Semantic native IDs                          | Retain existing model     |

### Primary

Choose Primary when TypeID should be Payload's native ID. The plugin requires PostgreSQL adapter `idType: "uuid"` for Primary-managed collections; this is not Payload's native text-column option. Plugin database integration handles TypeID storage.

In config:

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

Then:

```ts
import { typeId } from "@klnap/payload-typeid";

plugins: [typeId({ strategy: "secondary" })],
```

Keep the adapter's native ID type. Use native Payload migrations in production; development schema push changes schema only. Existing data needs staged migration and backfill. Startup never backfills; see [MIGRATING.md](./MIGRATING.md).

Validate untrusted TypeIDs against the expected prefix and pass the authenticated user/request with `overrideAccess: false`; TypeIDs are identifiers, not credentials.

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

Use explicit prefixes for external IDs; derived prefixes can change with slugs. Prefixes must be unique, lowercase letters/underscores, start and end with a letter, and be at most 63 characters. Unknown collections, duplicate prefixes, invalid settings, or managed field conflicts fail configuration.

Prefix changes and strategy switches do not migrate existing data or guards. Plan operator-owned schema and data changes in [MIGRATING.md](./MIGRATING.md).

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

Exports: `TypeID<Prefix>`, `TypeIdOptions` (`strategy`, `collections`), and `TypeIdStrategy` (`"primary" | "secondary"`). Utilities accept prefixless TypeIDs; collection prefixes cannot be empty. Branding is compile-time only: validate untrusted input at runtime. Generated Payload types do not infer prefixes; Secondary `type_id` may type as `string | null` despite SQL `NOT NULL`. UUIDv7 is not strictly monotonic.

## PostgreSQL guarantees

| Guarantee                    | Primary                                  | Secondary                                             |
| ---------------------------- | ---------------------------------------- | ----------------------------------------------------- |
| Format and configured prefix | `CHECK` constraint                       | `CHECK` constraint                                    |
| Insert-time generation       | Trigger generates an omitted native `id` | Payload hook generates `type_id`                      |
| Uniqueness                   | Native primary key per collection        | Unique index per collection                           |
| Immutability                 | Trigger rejects changed `id`             | Trigger rejects changed document/version identity     |
| Version consistency          | Native Payload references                | Trigger requires version identity to match its parent |

Primary uses text-compatible ID/relationship/version columns (`idType: "uuid"`). Secondary preserves native IDs/relationships and requires text `type_id` plus per-collection uniqueness. SQL checks syntax, prefix, and suffix—not UUID version/variant; Payload handles relationships and foreign keys.

Startup validates schema and installs missing compatible guards transactionally (DDL rights required). Missing required columns/indexes or incompatible guards fail closed. Runtime roles need only application permissions. Initial constraints may scan rows; startup does not backfill. Database admins can alter guards.

## Compatibility and performance

ESM-only, zero runtime dependencies; Node.js `>=22.14.0`, Payload `^3.1.1`, TypeScript `>=5.0`. PostgreSQL guards require PostgreSQL; other adapters are not integration-tested and do not receive them. See the [performance guide](https://github.com/klnap/payload-typeid/blob/main/PERFORMANCE.md). Secondary adds index/storage cost; Primary is not guaranteed faster.

## Documentation and license

- [Migration and backfill guide](./MIGRATING.md)
- [Payload playground](https://github.com/klnap/payload-typeid/blob/main/example/README.md) (repository-only; not included in npm)
- [Payload custom ID fields](https://payloadcms.com/docs/fields/default-fields#custom-id-fields) and [collection hooks](https://payloadcms.com/docs/hooks/collections)
- [TypeID format specification](https://github.com/jetify-com/typeid/blob/main/spec/README.md)
- [RFC 9562, UUIDv7](https://www.rfc-editor.org/rfc/rfc9562.html#section-5.7)
- [PostgreSQL constraints](https://www.postgresql.org/docs/current/ddl-constraints.html) and [triggers](https://www.postgresql.org/docs/current/sql-createtrigger.html)

MIT © klnap. See [LICENSE](./LICENSE).
