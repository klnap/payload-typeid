import type { CollectionConfig } from "payload";

export const Users: CollectionConfig = {
  slug: "users",
  auth: true,
  custom: { typeId: false },
  admin: { useAsTitle: "email" },
  fields: [{ name: "name", type: "text" }],
};
