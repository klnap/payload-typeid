const adminEmail = process.env.PLAYGROUND_ADMIN_EMAIL ?? "admin@example.test";
const adminPassword = process.env.PLAYGROUND_ADMIN_PASSWORD;
if (!adminPassword) throw new Error("PLAYGROUND_ADMIN_PASSWORD must be set to a synthetic value.");

import { getPayload } from "payload";
import config from "../src/payload.config";

const payload = await getPayload({ config });
try {
  // This is a local bootstrap task, not a user-facing application request.
  const existingAdmin = await payload.find({
    collection: "users",
    where: { email: { equals: adminEmail } },
    limit: 1,
    pagination: false,
    select: { id: true },
    overrideAccess: true,
  });
  if (!existingAdmin.docs.length)
    await payload.create({
      collection: "users",
      data: { email: adminEmail, password: adminPassword, name: "Playground Admin" },
      overrideAccess: true,
    });
  const categoryResult = await payload.find({
    collection: "categories",
    where: { title: { equals: "Field Notes" } },
    limit: 1,
    pagination: false,
    select: { id: true },
    overrideAccess: true,
  });
  const category =
    categoryResult.docs[0] ??
    (await payload.create({
      collection: "categories",
      data: {
        title: "Field Notes",
        description: "Synthetic category for trying TypeID relationships.",
      },
      overrideAccess: true,
    }));
  const authorResult = await payload.find({
    collection: "authors",
    where: { name: { equals: "Ada Lovelace" } },
    limit: 1,
    pagination: false,
    select: { id: true },
    overrideAccess: true,
  });
  const author =
    authorResult.docs[0] ??
    (await payload.create({
      collection: "authors",
      data: { name: "Ada Lovelace", bio: "Synthetic author record." },
      overrideAccess: true,
    }));
  const articleResult = await payload.find({
    collection: "articles",
    where: { slug: { equals: "typeid-playground" } },
    limit: 1,
    pagination: false,
    select: { id: true },
    overrideAccess: true,
  });
  if (!articleResult.docs.length)
    await payload.create({
      collection: "articles",
      data: {
        title: "TypeID playground",
        slug: "typeid-playground",
        summary: "An article connected to a category and author.",
        author: author.id,
        category: category.id,
        _status: "published",
      },
      overrideAccess: true,
    });
  const noteResult = await payload.find({
    collection: "notes",
    where: { title: { equals: "Default prefix example" } },
    limit: 1,
    pagination: false,
    select: { id: true },
    overrideAccess: true,
  });
  if (!noteResult.docs.length)
    await payload.create({
      collection: "notes",
      data: {
        title: "Default prefix example",
        body: "The prefix is derived from the collection slug.",
      },
      overrideAccess: true,
    });
  const legacyResult = await payload.find({
    collection: "legacy-records",
    where: { label: { equals: "Native ID example" } },
    limit: 1,
    pagination: false,
    select: { id: true },
    overrideAccess: true,
  });
  if (!legacyResult.docs.length)
    await payload.create({
      collection: "legacy-records",
      data: { label: "Native ID example" },
      overrideAccess: true,
    });
  console.log("Synthetic records are ready. Existing records were preserved.");
} finally {
  await payload.db.destroy();
}
