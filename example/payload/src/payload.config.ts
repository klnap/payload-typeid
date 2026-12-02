import { resolve } from "node:path";
import { typeId } from "@klnap/payload-typeid";
import { postgresAdapter } from "@payloadcms/db-postgres";
import { lexicalEditor } from "@payloadcms/richtext-lexical";
import { buildConfig } from "payload";
import { Articles } from "./collections/Articles";
import { Authors } from "./collections/Authors";
import { Categories } from "./collections/Categories";
import { LegacyRecords } from "./collections/LegacyRecords";
import { Notes } from "./collections/Notes";
import { Users } from "./collections/Users";
import { localEmailOutbox } from "./email";

const strategy = process.env.TYPEID_STRATEGY ?? "primary";
if (strategy !== "primary" && strategy !== "secondary") {
  throw new TypeError('TYPEID_STRATEGY must be "primary" or "secondary".');
}
const secret = process.env.PAYLOAD_SECRET;
if (!secret?.trim()) throw new TypeError("PAYLOAD_SECRET must be set to a non-empty value.");
const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new TypeError("DATABASE_URL must be set.");
const secondary = strategy === "secondary";

export default buildConfig({
  secret,
  db: postgresAdapter({
    idType: secondary ? "serial" : "uuid",
    ...(secondary ? { push: process.env.TYPEID_SECONDARY_PREPARE === "true" } : {}),
    ...(secondary ? { schemaName: "typeid_secondary_playground" } : {}),
    pool: { connectionString },
  }),
  email: localEmailOutbox(),
  editor: lexicalEditor(),
  admin: {
    user: Users.slug,
    importMap: { baseDir: resolve(process.cwd(), "src/app/(payload)/admin") },
  },
  collections: [Users, Authors, Categories, Articles, Notes, LegacyRecords],
  plugins: [
    typeId({
      strategy,
      collections: { articles: "article", authors: true, users: false },
    }),
  ],
  typescript: { outputFile: resolve(process.cwd(), "src/payload-types.ts") },
});
