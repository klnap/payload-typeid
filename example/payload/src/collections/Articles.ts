import type { CollectionConfig } from "payload";

export const Articles: CollectionConfig = {
  slug: "articles",
  versions: { drafts: true },
  access: {
    create: ({ req }) => Boolean(req.user),
    read: ({ req }) => (req.user ? true : { _status: { equals: "published" } }),
    update: ({ req }) => Boolean(req.user),
    delete: ({ req }) => Boolean(req.user),
  },
  admin: {
    useAsTitle: "title",
    defaultColumns: ["title", "author", "category", "_status", "updatedAt"],
  },
  fields: [
    { name: "title", type: "text", required: true },
    { name: "slug", type: "text", required: true, unique: true },
    { name: "summary", type: "textarea" },
    { name: "body", type: "richText" },
    { name: "author", type: "relationship", relationTo: "authors", required: true },
    { name: "category", type: "relationship", relationTo: "categories", required: true },
  ],
};
