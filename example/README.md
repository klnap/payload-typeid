# Payload TypeID playground

A real Payload 3 application backed by its own PostgreSQL database. It demonstrates primary and secondary identity strategies, custom and derived prefixes, opted-out collections, relationships, and the ID utility API.

## Requirements

- Bun, Node.js 22.14 or later, and Docker Compose.
- Install once with `bun install` from the package root. The example uses a Bun workspace symlink to this repository's `@klnap/payload-typeid` package.

## Start

From the library root, run:

```sh
bun run dev
```

This starts the default primary strategy. To inspect the secondary strategy, start the same app with:

```sh
TYPEID_STRATEGY=secondary bun run dev
```

The secondary demo uses PostgreSQL serial IDs in its isolated `typeid_secondary_playground` schema and adds the `type_id` field. On startup, its playground-only preparation command pushes the demo schema, resumes the packaged backfill for that isolated schema, and applies requiredness before starting Payload. This convenience is only for the disposable playground; use the explicit staged procedure in the [Existing-database adoption](../README.md#existing-database-adoption) section of `README.md` for real applications. The primary demo keeps its existing UUID schema. Each schema is separate; the playground does not migrate one strategy into the other.

Admin: <http://127.0.0.1:4300/admin> · Record and ID inspection: <http://127.0.0.1:4300/> · Utilities: <http://127.0.0.1:4300/ids>

On first start, run `bun run seed` once to create the local admin and synthetic records. The admin email is `admin@example.test`; its generated password is stored only in `example/payload/.env`. Use it to log in. The app starts PostgreSQL on `127.0.0.1:55436`, waits for readiness, generates Payload types and the import map, builds the package, then runs the package watcher and Next development server on the host.

Override ports with `TYPEID_PORT` and `TYPEID_POSTGRES_PORT`. The defaults are fixed; a conflict stops startup with the port to change. `example/payload/.env.example` documents the local environment. Startup creates a local secret and admin password if needed. No production credentials or external services are used.

## Useful workflows

- `bun run seed` creates the synthetic admin, author, category, article, note, and opted-out record only when each is absent. It does not delete existing data.
- Change `src/index.ts`; the serialized development watcher builds into a staging directory and promotes successful outputs without clearing the last valid `dist` on errors. `bun run dev:package` runs that watcher alone.
- In Admin, inspect Articles (explicit `article` prefix), Authors (model-level `writer` prefix), Categories (derived `category` prefix), Notes (derived `note` prefix), and Legacy Records (native ID). Article relationships use the native Payload IDs in both strategies. In secondary mode, inspect the read-only `type_id` field while the original serial `id` remains unchanged.
- `/ids` demonstrates `generateTypeId`, validation, parsing, UUID conversion, and round-tripping.

## Database and shutdown

The Compose project runs PostgreSQL only. Its dedicated named volume persists across restarts. `bun run db:down` stops the database but preserves the data; it does not stop an already running app. Ctrl-C stops the app and package watcher. No automatic database reset is provided.

## Limitations

Primary mode demonstrates PostgreSQL guard installation. Secondary mode demonstrates the additional field on a fresh isolated serial-ID schema. Existing-project adoption uses the staged [Existing-database adoption](../README.md#existing-database-adoption) section; the playground's automatic preparation is only for its disposable schema. The app does not configure external services.
