import type { CollectionConfig, Config, Plugin } from "payload";
import {
  deriveCollectionPrefix,
  hasCollectionField,
  withIDOwnership,
  withSecondaryIdentity,
} from "./collections.js";
import { installTypeIdDatabaseGuards } from "./postgres/primary.js";
import {
  installSecondaryTypeIdDatabaseGuards,
  withSecondarySchemaHooks,
} from "./postgres/secondary.js";
import type { TypeIdTableGuard } from "./postgres/shared.js";
import { validatePrefix } from "./typeid.js";

export {
  fromUUID,
  generateTypeId,
  isTypeId,
  parseTypeId,
  toUUID,
  type TypeID,
} from "./typeid.js";

export type TypeIdStrategy = "primary" | "secondary";

export interface TypeIdOptions {
  strategy?: TypeIdStrategy;
  collections?: Record<string, boolean | string>;
}

function readSetting(value: unknown, owner: string): boolean | string | undefined {
  if (value === undefined || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  throw new TypeError(
    `Invalid TypeID configuration for ${owner}: custom.typeId must be true, false, a prefix string, or undefined.`,
  );
}

function assertCurrentKey(custom: Record<string, unknown> | undefined, owner: string): void {
  if (custom && Object.hasOwn(custom, "typeid")) {
    throw new TypeError(
      `${owner} uses the obsolete custom.typeid key; rename it to custom.typeId.`,
    );
  }
}

function validateCollectionPrefix(slug: string, prefix: string): void {
  if (prefix === "") {
    throw new TypeError(
      `Collection "${slug}" resolved to an empty TypeID prefix; provide a non-empty prefix string.`,
    );
  }
  try {
    validatePrefix(prefix);
  } catch (error) {
    throw new TypeError(
      `Invalid TypeID prefix for collection "${slug}": ${error instanceof Error ? error.message : String(error)} Provide a valid prefix string.`,
      { cause: error },
    );
  }
}

export function typeId(options: TypeIdOptions = {}): Plugin {
  const plugin: Plugin = (config: Config) => {
    if (typeof options !== "object" || options === null || Array.isArray(options)) {
      throw new TypeError("TypeID options must be an object.");
    }
    if (Object.keys(options).some((key) => key !== "collections" && key !== "strategy")) {
      throw new TypeError('TypeID options only support "strategy" and "collections".');
    }
    const strategy = options.strategy ?? "primary";
    if (strategy !== "primary" && strategy !== "secondary") {
      throw new TypeError('TypeID strategy must be either "primary" or "secondary".');
    }
    if ((config.plugins?.filter(({ slug }) => slug === "payload-typeid").length ?? 0) > 1) {
      throw new TypeError("Register typeId() only once in the Payload plugins array.");
    }

    const overrides = options.collections;
    if (
      overrides !== undefined &&
      (typeof overrides !== "object" || overrides === null || Array.isArray(overrides))
    ) {
      throw new TypeError(
        "TypeID collections must be a record of collection slugs to true, false, or prefix strings.",
      );
    }
    for (const [slug, setting] of Object.entries(overrides ?? {})) {
      if (typeof setting !== "boolean" && typeof setting !== "string") {
        throw new TypeError(
          `TypeID collections["${slug}"] must be true, false, or a prefix string.`,
        );
      }
    }

    const collections = config.collections ?? [];
    const collectionSlugs = new Set(collections.map(({ slug }) => slug));
    for (const slug of Object.keys(overrides ?? {})) {
      if (!collectionSlugs.has(slug)) {
        throw new TypeError(`TypeID collections references unknown collection "${slug}".`);
      }
    }

    for (const global of config.globals ?? []) {
      assertCurrentKey(global.custom, `Global "${global.slug}"`);
      const setting = readSetting(global.custom?.typeId, `Global "${global.slug}"`);
      if (setting !== undefined && setting !== false) {
        throw new TypeError(
          `Global "${global.slug}" cannot use custom.typeId ${JSON.stringify(setting)} because Payload Globals do not expose configurable document IDs. Use false or omit custom.typeId.`,
        );
      }
    }

    // Resolve opt-out first so shadowed central settings never reach prefix validation.
    // Precedence: model custom.typeId > central collections entry > default (derived prefix).
    const managed: Array<{ collection: CollectionConfig; setting: true | string }> = [];
    for (const collection of collections) {
      assertCurrentKey(collection.custom, `Collection "${collection.slug}"`);
      const modelSetting = readSetting(
        collection.custom?.typeId,
        `collection "${collection.slug}"`,
      );
      const centralSetting =
        overrides && Object.hasOwn(overrides, collection.slug)
          ? overrides[collection.slug]
          : undefined;
      const setting = modelSetting ?? centralSetting ?? true;
      if (setting === false) continue;
      managed.push({ collection, setting });
    }

    const prefixes = new Map<string, string>();
    const replacements = new Map<string, CollectionConfig>();
    const guards: TypeIdTableGuard[] = [];
    for (const { collection, setting } of managed) {
      const prefix = setting === true ? deriveCollectionPrefix(collection.slug) : setting;
      validateCollectionPrefix(collection.slug, prefix);

      const existing = prefixes.get(prefix);
      if (existing) {
        throw new TypeError(
          `Collections "${existing}" and "${collection.slug}" resolve to duplicate TypeID prefix "${prefix}". Set an explicit prefix on one of them with custom.typeId or collections.`,
        );
      }
      prefixes.set(prefix, collection.slug);

      const fieldName = strategy === "primary" ? "id" : "type_id";
      if (hasCollectionField(collection.fields, fieldName)) {
        throw new TypeError(
          strategy === "primary"
            ? `Collection "${collection.slug}" already has a collection-level field named "id". Set custom.typeId = false or rename that field before enabling TypeIDs.`
            : `Collection "${collection.slug}" already has a field named "type_id". Set custom.typeId = false or rename that field before enabling the secondary TypeID strategy.`,
        );
      }
      replacements.set(
        collection.slug,
        strategy === "primary"
          ? withIDOwnership(collection, prefix)
          : withSecondaryIdentity(collection, prefix),
      );
      guards.push({ slug: collection.slug, prefix, versioned: Boolean(collection.versions) });
    }

    const onInit = config.onInit;
    const db = strategy === "secondary" ? withSecondarySchemaHooks(config.db, guards) : config.db;
    return {
      ...config,
      db,
      collections: collections.map((collection) => replacements.get(collection.slug) ?? collection),
      onInit: async (payload) => {
        await onInit?.(payload);
        if (strategy === "primary") {
          await installTypeIdDatabaseGuards(payload, guards);
        } else {
          await installSecondaryTypeIdDatabaseGuards(payload, guards);
        }
      },
    };
  };

  plugin.slug = "payload-typeid";
  plugin.order = Number.MAX_SAFE_INTEGER;
  return plugin;
}
