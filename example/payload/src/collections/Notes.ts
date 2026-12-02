import type { CollectionConfig } from "payload";

export const Notes: CollectionConfig = {
  slug: "notes",
  admin: { useAsTitle: "title" },
  fields: [
    { name: "title", type: "text", required: true },
    { name: "body", type: "textarea" },
  ],
};
