import {
  APIError,
  type CollectionConfig,
  type Field,
  flattenAllFields,
  formatLabels,
} from "payload";
import { generateTypeId, isTypeId } from "./typeid.js";

export function deriveCollectionPrefix(slug: string): string {
  // Hyphens and underscores are word separators; Payload's formatLabels splits only on hyphens and whitespace.
  const singular = formatLabels(slug.replaceAll("_", "-")).singular;
  const words = singular.split(" ");
  // Acronyms such as "APIKeys" split into single letters, so they cannot be derived reliably.
  const derivable =
    singular !== "" &&
    words.every((word) => /^[A-Za-z]+$/.test(word)) &&
    !(words.length > 1 && words.some((word) => word.length === 1));
  if (!derivable) {
    throw new TypeError(
      `Collection "${slug}" cannot derive a TypeID prefix from its slug. Set custom.typeId or collections["${slug}"] to an explicit prefix string.`,
    );
  }
  return words.join("_").toLowerCase();
}

function createIDField(prefix: string): Field {
  return {
    name: "id",
    type: "text",
    // The primary key stays non-null in PostgreSQL. The optional Payload
    // field lets GraphQL omit a value that the plugin generates server-side.
    required: false,
    admin: { hidden: true, readOnly: true },
    access: {
      create: () => true,
      update: () => false,
    },
    hooks: {
      beforeChange: [
        ({ operation, originalDoc, value }) => {
          if (operation === "create") return value || generateTypeId(prefix);
          return originalDoc?.id ?? value;
        },
      ],
      beforeDuplicate: [() => generateTypeId(prefix)],
    },
  };
}

function createTypeIDField(prefix: string): Field {
  return {
    name: "type_id",
    label: "TypeID",
    type: "text",
    required: true,
    unique: true,
    localized: false,
    admin: {
      readOnly: true,
      condition: (_data, _siblingData, { operation }) => operation !== "create",
      description: "Automatically generated. This identifier cannot be changed.",
    },
    validate: (value: string | null | undefined) =>
      isTypeId(value, prefix) || `TypeID must be a valid identifier with prefix "${prefix}".`,
    hooks: {
      beforeChange: [
        ({ operation, originalDoc, req, value }) => {
          if (operation === "create") return value ?? generateTypeId(prefix);
          const existing = originalDoc?.type_id;
          if (req.context.isRestoringVersion) return existing ?? value ?? generateTypeId(prefix);
          if (existing !== undefined && value !== undefined && value !== existing) {
            throw new APIError(
              "TypeID values are immutable after document creation.",
              400,
              null,
              true,
            );
          }
          return existing ?? value ?? generateTypeId(prefix);
        },
      ],
      beforeDuplicate: [() => generateTypeId(prefix)],
    },
  };
}

export function hasCollectionField(fields: Field[], name: string): boolean {
  return flattenAllFields({ fields }).some((field) => "name" in field && field.name === name);
}

export function withIDOwnership(collection: CollectionConfig, prefix: string): CollectionConfig {
  const beforeOperation = collection.hooks?.beforeOperation ?? [];
  return {
    ...collection,
    // Payload stops custom ID discovery when it reaches structural fields.
    fields: [createIDField(prefix), ...collection.fields],
    hooks: {
      ...collection.hooks,
      beforeOperation: [
        ...beforeOperation,
        ({ operation, args }) => {
          if (operation === "create") {
            const createArgs = args as { customID?: unknown; data?: Record<string, unknown> };
            if (createArgs.customID !== undefined || createArgs.data?.id !== undefined) {
              throw new APIError(
                `Collection "${collection.slug}" owns its IDs; omit customID and data.id when creating documents.`,
                400,
                null,
                true,
              );
            }
          }
          if (operation === "update") {
            const updateArgs = args as { id?: unknown; data?: Record<string, unknown> };
            if (updateArgs.data?.id !== undefined) {
              if (updateArgs.data.id === updateArgs.id) {
                const data = { ...updateArgs.data };
                delete data.id;
                return { ...args, data };
              }
              throw new APIError(
                `Collection "${collection.slug}" IDs are immutable; omit data.id when updating documents.`,
                400,
                null,
                true,
              );
            }
          }
          return args;
        },
      ],
    },
  };
}

export function withSecondaryIdentity(
  collection: CollectionConfig,
  prefix: string,
): CollectionConfig {
  const beforeOperation = collection.hooks?.beforeOperation ?? [];
  const beforeValidate = collection.hooks?.beforeValidate ?? [];
  return {
    ...collection,
    fields: [createTypeIDField(prefix), ...collection.fields],
    hooks: {
      ...collection.hooks,
      beforeOperation: [
        ...beforeOperation,
        ({ operation, args }) => {
          const operationArgs = args as {
            data?: Record<string, unknown>;
            duplicateFromID?: unknown;
            where?: unknown;
          };
          if (
            operation === "update" &&
            operationArgs.where !== undefined &&
            operationArgs.data &&
            Object.hasOwn(operationArgs.data, "type_id")
          ) {
            throw new APIError(
              `Collection "${collection.slug}" owns type_id; update-by-where cannot change it.`,
              400,
              null,
              true,
            );
          }
          if (
            operation === "create" &&
            operationArgs.data &&
            Object.hasOwn(operationArgs.data, "type_id")
          ) {
            if (operationArgs.duplicateFromID !== undefined) {
              const data = { ...operationArgs.data };
              delete data.type_id;
              return { ...args, data };
            }
            throw new APIError(
              `Collection "${collection.slug}" owns type_id; omit it when creating documents.`,
              400,
              null,
              true,
            );
          }
          return args;
        },
      ],
      beforeValidate: [
        ...beforeValidate,
        ({ data, operation, originalDoc, req }) => {
          const nextData = data ?? {};
          if (operation === "create") {
            if (nextData.type_id === undefined) nextData.type_id = generateTypeId(prefix);
            if (!isTypeId(nextData.type_id, prefix)) {
              throw new APIError(
                `Collection "${collection.slug}" requires a valid TypeID with prefix "${prefix}".`,
                400,
                null,
                true,
              );
            }
            return nextData;
          }

          // Payload Admin may resubmit a read-only field on update. Validate it
          // against originalDoc here, where the established identity is known.
          const current = originalDoc?.type_id;
          if (req.context.isRestoringVersion) {
            nextData.type_id = current ?? generateTypeId(prefix);
          } else if (current !== undefined) {
            if (nextData.type_id !== undefined && nextData.type_id !== current) {
              throw new APIError(
                "TypeID values are immutable after document creation.",
                400,
                null,
                true,
              );
            }
            nextData.type_id = current;
          } else if (nextData.type_id === undefined) {
            nextData.type_id = generateTypeId(prefix);
          }
          return nextData;
        },
      ],
    },
  };
}
