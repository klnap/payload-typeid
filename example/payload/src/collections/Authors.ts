import type { CollectionConfig } from "payload";

export const Authors: CollectionConfig = {
  slug: "authors",
  custom: { typeId: "writer" },
  admin: { useAsTitle: "name" },
  fields: [
    { name: "name", type: "text", required: true },
    { name: "bio", type: "textarea" },
  ],
};
