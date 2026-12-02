import { typeId } from "@klnap/payload-typeid";
import { postgresAdapter } from "@payloadcms/db-postgres";
import { buildConfig, type CollectionConfig } from "payload";

const strategy = process.env.TYPEID_STRATEGY ?? "primary";
if (strategy !== "primary" && strategy !== "secondary") {
  throw new TypeError('TYPEID_STRATEGY must be "primary" or "secondary".');
}

const nativeIdType =
  strategy === "primary" ? "uuid" : (process.env.TYPEID_NATIVE_ID_TYPE ?? "serial");
if (nativeIdType !== "uuid" && nativeIdType !== "serial") {
  throw new TypeError('TYPEID_NATIVE_ID_TYPE must be "uuid" or "serial".');
}

const articles: CollectionConfig = {
  slug: "articles",
  dbName: "typeid_acceptance_articles",
  versions: { drafts: true, maxPerDoc: 5 },
  fields: [
    { name: "title", type: "text", required: true },
    { name: "related", type: "relationship", relationTo: "articles" },
    ...(process.env.MIGRATION_ACCEPTANCE_EXTRA_FIELD === "true"
      ? [{ name: "migrationMarker", type: "text" as const }]
      : []),
  ],
};

export default buildConfig({
  secret: process.env.PAYLOAD_SECRET ?? "local-migration-fixture-only-secret",
  collections: [articles],
  plugins: [typeId({ strategy, collections: { articles: "article" } })],
  db: postgresAdapter({
    idType: nativeIdType,
    ...(process.env.TYPEID_SCHEMA_NAME ? { schemaName: process.env.TYPEID_SCHEMA_NAME } : {}),
    pool: { connectionString: process.env.DATABASE_URL },
  }),
  typescript: { autoGenerate: false },
});
