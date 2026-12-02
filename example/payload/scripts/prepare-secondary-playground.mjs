import configPromise from "../src/payload.config.ts";
import { getPayload } from "payload";
import { backfillSecondaryTypeIds } from "../../../migrations/backfill-secondary.mjs";

const schema = "typeid_secondary_playground";
const collections = [
  { slug: "articles", table: "articles", prefix: "article", versionsTable: "_articles_v" },
  { slug: "authors", table: "authors", prefix: "writer" },
  { slug: "categories", table: "categories", prefix: "category" },
  { slug: "notes", table: "notes", prefix: "note" },
];
const quote = (value) => `"${value.replaceAll('"', '""')}"`;

const config = await configPromise;
const payload = await getPayload({ config, disableOnInit: true });
try {
  const pool = payload.db.pool;
  await backfillSecondaryTypeIds({ pool, config: { schema, collections } });
  for (const collection of collections) {
    await pool.query(
      `ALTER TABLE ${quote(schema)}.${quote(collection.table)} ALTER COLUMN type_id SET NOT NULL`,
    );
  }
  await config.onInit?.(payload);
  console.info("Secondary playground schema is prepared.");
} finally {
  await payload.db.destroy();
}
