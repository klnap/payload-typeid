import type { CollectionConfig } from "payload";

export const LegacyRecords: CollectionConfig = {
  slug: "legacy-records",
  custom: { typeId: false },
  admin: { useAsTitle: "label" },
  fields: [{ name: "label", type: "text", required: true }],
};
