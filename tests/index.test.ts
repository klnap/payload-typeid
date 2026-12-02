import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { APIError, type Config, type Field, flattenAllFields } from "payload";
import {
  fromUUID,
  generateTypeId,
  isTypeId,
  parseTypeId,
  type TypeID,
  type TypeIdOptions,
  type TypeIdStrategy,
  toUUID,
  typeId,
} from "../src/index.js";

const validVectors = JSON.parse(
  readFileSync(new URL("./fixtures/typeid-valid.json", import.meta.url), "utf8"),
) as Array<{ typeid: string; prefix: string; uuid: string }>;
const invalidVectors = [
  ...readFileSync(new URL("./fixtures/typeid-invalid.yml", import.meta.url), "utf8").matchAll(
    /^\s*typeid: "(.*)"$/gm,
  ),
].map(([, value]) => value);
const config = (slugs: string[], fields: object[] = []) =>
  ({
    collections: slugs.map((slug) => ({ slug, fields })),
    plugins: [],
  }) as unknown as Config;

test("matches every official valid TypeID vector", () => {
  for (const vector of validVectors) {
    expect(toUUID(vector.typeid)).toBe(vector.uuid);
    expect(fromUUID(vector.prefix, vector.uuid)).toBe(vector.typeid);
    expect(parseTypeId(vector.typeid)).toEqual({ prefix: vector.prefix, uuid: vector.uuid });
    expect(isTypeId(vector.typeid)).toBe(true);
  }
});

test("parses expected prefixes only when runtime validation confirms them", () => {
  const article = generateTypeId("article");
  const parsed = parseTypeId(article);
  const expectedPrefix = parseTypeId(article, "article");

  expect(parsed.prefix).toBe("article");
  expect(expectedPrefix).toEqual({ prefix: "article", uuid: parsed.uuid });
  expect(() => parseTypeId(article, "author")).toThrow(/prefix.*author/i);
  expect(() => parseTypeId(article, "Invalid Prefix")).toThrow(/Invalid TypeID prefix/);
  expect(() => parseTypeId(42)).toThrow(/must be a string/i);
  expect(() => parseTypeId("article_9zzzzzzzzzzzzzzzzzzzzzzzzz")).toThrow(TypeError);
  expect(() => fromUUID("article", { toString: () => parsed.uuid } as unknown as string)).toThrow(
    /UUID string/,
  );
  expect(() => generateTypeId({ toString: () => "article" } as unknown as string)).toThrow(
    /Invalid TypeID prefix/,
  );

  const unknown: unknown = article;
  expect(isTypeId(unknown)).toBe(true);
  expect(isTypeId(unknown, "article")).toBe(true);
  expect(isTypeId(unknown, "author")).toBe(false);
  expect(isTypeId(42)).toBe(false);
});

test("public parse and type guard inference does not invent an unvalidated prefix", () => {
  const article = generateTypeId("article");
  const parsed = parseTypeId(article);
  const expectedPrefix = parseTypeId(article, "article");

  const anyPrefix: string = parsed.prefix;
  const articlePrefix: "article" = expectedPrefix.prefix;
  void anyPrefix;
  void articlePrefix;

  // @ts-expect-error The prefix type can only be narrowed by passing a runtime-checked prefix.
  parseTypeId<"article">(article);

  const candidate: unknown = article;
  if (isTypeId(candidate, "article")) {
    const confirmedArticle: TypeID<"article"> = candidate;
    void confirmedArticle;
  }

  // @ts-expect-error A generic prefix cannot be asserted without an expectedPrefix argument.
  isTypeId<"article">(candidate);
});

test("rejects every official invalid TypeID vector", () => {
  expect(invalidVectors).toHaveLength(21);
  for (const value of invalidVectors) {
    expect(isTypeId(value)).toBe(false);
    expect(() => parseTypeId(value)).toThrow(TypeError);
  }
});

test("generates UUIDv7 TypeIDs with secure UUID bits and timestamp", () => {
  const before = Date.now();
  const ids = Array.from({ length: 1_000 }, () => generateTypeId("user"));
  const after = Date.now();

  expect(new Set(ids).size).toBe(ids.length);
  for (const id of ids) {
    expect(isTypeId(id, "user")).toBe(true);
    const { uuid } = parseTypeId(id);
    expect(uuid[14]).toBe("7");
    expect(["8", "9", "a", "b"]).toContain(uuid[19]);
    const timestamp = Number.parseInt(uuid.slice(0, 8) + uuid.slice(9, 13), 16);
    expect(timestamp).toBeGreaterThanOrEqual(before);
    expect(timestamp).toBeLessThanOrEqual(after);
  }
});

test("round-trips random UUIDs and canonical prefixes", () => {
  for (let index = 0; index < 500; index += 1) {
    const uuid = randomUUID();
    const typeid = fromUUID("random_test", uuid);
    expect(toUUID(typeid)).toBe(uuid);
    expect(fromUUID("random_test", uuid.toUpperCase())).toBe(typeid);
    expect(isTypeId(typeid, "random_test")).toBe(true);
    expect(isTypeId(typeid, "other")).toBe(false);
  }

  const prefixless = generateTypeId("");
  expect(prefixless).toHaveLength(26);
  expect(parseTypeId(prefixless).prefix).toBe("");
  expect(generateTypeId("a".repeat(63))).toStartWith(`${"a".repeat(63)}_`);
  expect(() => generateTypeId("a".repeat(64))).toThrow(/Invalid TypeID prefix/);
});

test("concurrent generation produces unique IDs in the sample", async () => {
  const ids = await Promise.all(
    Array.from({ length: 1_000 }, (_, index) =>
      Promise.resolve().then(() => generateTypeId(index % 2 ? "one" : "two")),
    ),
  );
  expect(new Set(ids).size).toBe(ids.length);
});

test("generates distinct IDs within the same millisecond", () => {
  const originalNow = Date.now;
  const timestamp = 1_700_000_000_000;
  Date.now = () => timestamp;
  let ids: TypeID<"article">[];
  try {
    ids = Array.from({ length: 1_000 }, () => generateTypeId("article"));
  } finally {
    Date.now = originalNow;
  }

  expect(new Set(ids).size).toBe(ids.length);
  const timestamps = new Set(
    ids.map((id) => {
      const uuid = parseTypeId(id).uuid;
      return uuid.slice(0, 8) + uuid.slice(9, 13);
    }),
  );
  expect(timestamps.size).toBe(1);
});

type TestCollection = { slug: string; fields: Field[]; custom?: Record<string, unknown> };
const runPlugin = (
  collections: TestCollection[],
  options?: TypeIdOptions,
  globals: object[] = [],
): Config => typeId(options)({ collections, globals, plugins: [] } as unknown as Config) as Config;
const idField = (fields: Field[]) => fields.find((field) => "name" in field && field.name === "id");
const managedPrefix = (collection: { fields: Field[] } | undefined): string | false => {
  const field = collection && idField(collection.fields);
  const hook =
    field && "hooks" in field
      ? (field.hooks as { beforeChange?: unknown[] } | undefined)?.beforeChange?.[0]
      : undefined;
  if (typeof hook !== "function") return false;
  const generated = (hook as unknown as (args: unknown) => unknown)({
    operation: "create",
    value: undefined,
  });
  return typeof generated === "string" ? parseTypeId(generated).prefix : false;
};

test("typeId() manages every collection by default with a derived prefix", () => {
  const collections = [
    { slug: "articles", fields: [] },
    { slug: "users", fields: [] },
  ];
  const result = runPlugin(collections, undefined);
  const emptyCentral = runPlugin(collections, { collections: {} });

  for (const config of [result, emptyCentral]) {
    expect(config.collections?.map((collection) => managedPrefix(collection))).toEqual([
      "article",
      "user",
    ]);
  }
});

test("the omitted strategy and explicit primary strategy preserve the primary contract", () => {
  const defaultResult = runPlugin([{ slug: "articles", fields: [] }]);
  const explicitResult = runPlugin([{ slug: "articles", fields: [] }], { strategy: "primary" });
  const defaultField = defaultResult.collections?.[0]?.fields[0];
  const explicitField = explicitResult.collections?.[0]?.fields[0];

  expect(defaultField).toMatchObject({ name: "id", type: "text", required: false });
  expect(explicitField).toMatchObject({ name: "id", type: "text", required: false });
  expect(defaultField && "name" in defaultField ? defaultField.name : undefined).toBe(
    explicitField && "name" in explicitField ? explicitField.name : undefined,
  );
});

test("Primary leaves the configured database adapter initialization unchanged", async () => {
  const database = { name: "postgres", init: () => ({ name: "postgres" }) };
  const configured = await typeId()({
    ...config(["articles"]),
    db: database,
  } as unknown as Config);

  expect(configured.db).toBe(database as unknown as Config["db"]);
});

test("secondary strategy injects one immutable, non-localized, unique type_id field", () => {
  const originalField = { name: "title", type: "text" } as Field;
  const originalCollection = { slug: "articles", fields: [originalField] };
  const result = runPlugin([originalCollection], { strategy: "secondary" });
  const configured = result.collections?.[0];
  const typeIdField = configured?.fields[0];

  expect(typeIdField).toMatchObject({
    name: "type_id",
    label: "TypeID",
    type: "text",
    required: true,
    unique: true,
    localized: false,
    admin: { readOnly: true },
  });
  expect(configured?.fields[1]).toBe(originalField);
  expect(configured?.fields.some((field) => "name" in field && field.name === "id")).toBe(false);
  expect(configured?.hooks?.beforeOperation).toHaveLength(1);
  expect(configured?.hooks?.beforeValidate).toHaveLength(1);

  const defaultStrategy: TypeIdStrategy = "primary";
  const secondaryStrategy: TypeIdStrategy = "secondary";
  // @ts-expect-error Only the two supported identity strategies are valid.
  const invalidStrategy: TypeIdStrategy = "external";
  void defaultStrategy;
  void secondaryStrategy;
  void invalidStrategy;
});

test("secondary PostgreSQL schema hook keeps document and version identities NOT NULL", async () => {
  const adapter = {
    beforeSchemaInit: [({ schema }: { schema: Record<string, unknown> }) => schema],
    afterSchemaInit: [({ schema }: { schema: Record<string, unknown> }) => schema],
    name: "postgres",
    rawTables: {
      content_articles: { columns: { type_id: { name: "type_id", notNull: false } } },
      _content_articles_history: {
        columns: { version_type_id: { name: "version_type_id", notNull: false } },
      },
    },
    tableNameMap: new Map([
      ["articles", "content_articles"],
      ["_articles_history", "_content_articles_history"],
    ]),
    versionsSuffix: "_history",
  };
  const originalBeforeSchemaInit = adapter.beforeSchemaInit;
  const originalAfterSchemaInit = adapter.afterSchemaInit;
  const configured = await typeId({ strategy: "secondary" })({
    ...config(["articles"]),
    collections: [
      { slug: "articles", dbName: "content_articles", versions: { drafts: true }, fields: [] },
    ],
    db: { name: "postgres", init: () => adapter },
  } as unknown as Config);
  const initialized = configured.db.init({ payload: {} as never }) as unknown as typeof adapter & {
    beforeSchemaInit: Array<
      (args: { adapter: typeof adapter; schema: Record<string, unknown> }) => unknown
    >;
  };
  const initializedAgain = configured.db.init({
    payload: {} as never,
  }) as unknown as typeof adapter;
  const schema = { tables: {}, relations: {}, enums: {} };
  for (const hook of initialized.beforeSchemaInit) {
    hook({ adapter: initialized, schema });
  }

  expect(initialized.rawTables.content_articles.columns.type_id?.notNull).toBe(true);
  expect(initialized.rawTables._content_articles_history.columns.version_type_id?.notNull).toBe(
    true,
  );
  expect(initialized.beforeSchemaInit).toHaveLength(2);
  expect(initialized.afterSchemaInit).toHaveLength(2);
  expect(initializedAgain).toBe(adapter);
  expect(originalBeforeSchemaInit).toHaveLength(1);
  expect(originalAfterSchemaInit).toHaveLength(1);
});

test("secondary schema integration supports the Payload 3.1 adapter hook contract", async () => {
  const adapter = {
    name: "postgres",
    beforeSchemaInit: [({ schema }: { schema: Record<string, unknown> }) => schema],
    afterSchemaInit: [({ schema }: { schema: Record<string, unknown> }) => schema],
    tableNameMap: new Map([
      ["articles", "content_articles"],
      ["_articles_history", "_content_articles_history"],
    ]),
    versionsSuffix: "_history",
  };
  const configured = await typeId({ strategy: "secondary" })({
    ...config(["articles"]),
    collections: [
      { slug: "articles", dbName: "content_articles", versions: { drafts: true }, fields: [] },
    ],
    // Payload 3.1's adapter config does not include `name`; the initialized adapter does.
    db: { init: () => adapter },
  } as unknown as Config);
  const initialized = configured.db.init({ payload: {} as never }) as unknown as typeof adapter & {
    beforeSchemaInit: Array<
      (args: { adapter: typeof adapter; schema: Record<string, unknown> }) => unknown
    >;
    afterSchemaInit: Array<
      (args: {
        adapter: typeof adapter;
        schema: {
          tables: Record<string, Record<string, { notNull: boolean }>>;
        };
      }) => unknown
    >;
  };
  const beforeSchema = { tables: {}, relations: {}, enums: {} };
  for (const hook of initialized.beforeSchemaInit) {
    hook({ adapter: initialized, schema: beforeSchema });
  }
  const schema = {
    tables: {
      content_articles: { type_id: { notNull: false } },
      _content_articles_history: { version_type_id: { notNull: false } },
    },
  };
  for (const hook of initialized.afterSchemaInit) {
    hook({ adapter: initialized, schema });
  }

  expect(schema.tables.content_articles.type_id.notNull).toBe(true);
  expect(schema.tables._content_articles_history.version_type_id.notNull).toBe(true);
  expect(initialized.beforeSchemaInit).toHaveLength(2);
  expect(initialized.afterSchemaInit).toHaveLength(2);
});

test("secondary strategy preserves collection opt-out and rejects field collisions", () => {
  const optedOut = { slug: "legacy", custom: { typeId: false }, fields: [] };
  const managed = { slug: "articles", fields: [] };
  const result = runPlugin([optedOut, managed], { strategy: "secondary" });

  expect(result.collections?.[0]).toBe(optedOut);
  expect(result.collections?.[1]?.fields[0]).toMatchObject({ name: "type_id" });
  expect(() =>
    runPlugin([{ slug: "articles", fields: [{ name: "type_id", type: "text" } as Field] }], {
      strategy: "secondary",
    }),
  ).toThrow(/already has a field named "type_id"/);
});

test("secondary strategy validates its value and only accepts the two supported strategies", () => {
  expect(() =>
    typeId({ strategy: "tertiary" } as unknown as TypeIdOptions)(config(["articles"])),
  ).toThrow(/strategy must be either "primary" or "secondary"/);
  expect(() =>
    typeId({ strategy: "secondary", unexpected: true } as unknown as TypeIdOptions)(
      config(["articles"]),
    ),
  ).toThrow(/only support "strategy" and "collections"/);
});

test("secondary hooks assign, preserve, duplicate, and restore the managed identity", () => {
  const collection = runPlugin([{ slug: "articles", fields: [] }], { strategy: "secondary" })
    .collections?.[0];
  if (!collection) throw new Error("Expected configured collection.");
  const field = collection.fields[0];
  if (!field || !("name" in field) || field.name !== "type_id" || !("hooks" in field)) {
    throw new Error("Expected the managed type_id field.");
  }
  const beforeOperation = collection.hooks?.beforeOperation?.at(-1) as (args: {
    operation: "create" | "update";
    args: { data?: Record<string, unknown>; duplicateFromID?: unknown; where?: unknown };
  }) => unknown;
  const beforeValidate = collection.hooks?.beforeValidate?.at(-1) as (args: {
    data: Record<string, unknown>;
    operation: "create" | "update";
    originalDoc?: Record<string, unknown>;
    req: { context: Record<string, unknown> };
  }) => Record<string, unknown>;
  const fieldHooks = field.hooks;
  if (!fieldHooks) throw new Error("Expected managed type_id hooks.");
  const beforeDuplicate = fieldHooks.beforeDuplicate?.[0] as () => string;
  const beforeChange = fieldHooks.beforeChange?.[0] as (args: {
    operation: "create" | "update";
    originalDoc?: Record<string, unknown>;
    req: { context: Record<string, unknown> };
    value?: unknown;
  }) => unknown;

  expect(() =>
    beforeOperation({ operation: "create", args: { data: { type_id: "article_untrusted" } } }),
  ).toThrow(
    expect.objectContaining({
      constructor: APIError,
      isPublic: true,
      message: expect.stringMatching(/owns type_id/),
      status: 400,
    }),
  );
  expect(
    beforeOperation({
      operation: "create",
      args: { data: { type_id: "article_stale" }, duplicateFromID: "existing-id" },
    }),
  ).toEqual({ data: {}, duplicateFromID: "existing-id" });

  const created = beforeValidate({
    data: { title: "First" },
    operation: "create",
    req: { context: {} },
  });
  expect(isTypeId(created.type_id, "article")).toBe(true);
  expect(
    beforeOperation({
      operation: "update",
      args: { data: { type_id: created.type_id } },
    }),
  ).toEqual({ data: { type_id: created.type_id } });
  expect(() =>
    beforeOperation({
      operation: "update",
      args: { where: { id: { equals: "doc-id" } }, data: { type_id: created.type_id } },
    }),
  ).toThrow(
    expect.objectContaining({
      constructor: APIError,
      isPublic: true,
      message: expect.stringMatching(/update-by-where/),
      status: 400,
    }),
  );

  const duplicate = beforeDuplicate();
  expect(isTypeId(duplicate, "article")).toBe(true);
  expect(duplicate).not.toBe(created.type_id);

  const updated = beforeValidate({
    data: { title: "Updated" },
    operation: "update",
    originalDoc: { type_id: created.type_id },
    req: { context: {} },
  });
  expect(updated.type_id).toBe(created.type_id);
  expect(
    beforeValidate({
      data: { type_id: created.type_id },
      operation: "update",
      originalDoc: { type_id: created.type_id },
      req: { context: {} },
    }).type_id,
  ).toBe(created.type_id);
  expect(() =>
    beforeValidate({
      data: { type_id: duplicate },
      operation: "update",
      originalDoc: { type_id: created.type_id },
      req: { context: {} },
    }),
  ).toThrow(
    expect.objectContaining({
      constructor: APIError,
      isPublic: true,
      message: expect.stringMatching(/immutable/),
      status: 400,
    }),
  );

  const restored = beforeValidate({
    data: { title: "Restored", type_id: duplicate },
    operation: "update",
    originalDoc: { type_id: created.type_id },
    req: { context: { isRestoringVersion: true } },
  });
  expect(restored.type_id).toBe(created.type_id);
  expect(() =>
    beforeChange({
      operation: "update",
      originalDoc: { type_id: created.type_id },
      req: { context: {} },
      value: duplicate,
    }),
  ).toThrow(
    expect.objectContaining({
      constructor: APIError,
      isPublic: true,
      message: expect.stringMatching(/immutable/),
      status: 400,
    }),
  );
  expect(
    beforeChange({
      operation: "update",
      originalDoc: { type_id: created.type_id },
      req: { context: { isRestoringVersion: true } },
      value: duplicate,
    }),
  ).toBe(created.type_id);
});

test("model and central settings override the default per collection", () => {
  const result = runPlugin(
    [
      { slug: "articles", custom: { typeId: "art" }, fields: [] },
      { slug: "authors", fields: [] },
      { slug: "categories", fields: [] },
      { slug: "pages", fields: [] },
      { slug: "tags", custom: { typeId: false }, fields: [] },
    ],
    { collections: { categories: "category", pages: false, tags: true } },
  );

  expect(result.collections?.map((collection) => managedPrefix(collection))).toEqual([
    "art",
    "author",
    "category",
    false,
    false,
  ]);
});

test("a collection opted out with custom.typeId false keeps its ID strategy", () => {
  const optedOut = {
    slug: "plugin-documents",
    custom: { typeId: false },
    fields: [{ name: "title", type: "text" }] as unknown as Field[],
  };
  const result = runPlugin([optedOut, { slug: "notes", fields: [] }]);

  expect(result.collections?.[0]).toBe(optedOut);
  expect(managedPrefix(result.collections?.[1])).toBe("note");
});

test("resolves every model and central combination before validation", () => {
  const cases: Array<[boolean | string | undefined, boolean | string | undefined, string | false]> =
    [
      [undefined, undefined, "article"],
      [true, undefined, "article"],
      ["post", undefined, "post"],
      [false, undefined, false],
      [undefined, true, "article"],
      [undefined, "article", "article"],
      [false, true, "article"],
      [false, "article", "article"],
      [true, false, false],
      ["post", "article", "article"],
      ["post", true, "article"],
      [true, "article", "article"],
    ];
  for (const [central, model, expected] of cases) {
    const result = runPlugin(
      [{ slug: "articles", custom: model === undefined ? {} : { typeId: model }, fields: [] }],
      central === undefined ? undefined : { collections: { articles: central } },
    );
    expect({ central, model, prefix: managedPrefix(result.collections?.[0]) }).toEqual({
      central,
      model,
      prefix: expected,
    });
  }
});

test("explicit model false overrides a central prefix and preserves custom data", () => {
  const custom = { typeId: false, tracking: "editorial" };
  const collection = { slug: "articles", custom, fields: [] };
  const result = runPlugin([collection], { collections: { articles: "post" } });

  expect(result.collections?.[0]).toBe(collection);
  expect(result.collections?.[0]?.custom).toBe(custom);
});

test("no false collisions from shadowed central settings", () => {
  const result = runPlugin(
    [
      { slug: "articles", custom: { typeId: "article" }, fields: [] },
      { slug: "authors", custom: { typeId: false }, fields: [] },
      { slug: "categories", custom: { typeId: "category" }, fields: [] },
    ],
    { collections: { articles: "shared", authors: "shared", categories: "shared" } },
  );

  expect(result.collections?.map((collection) => managedPrefix(collection))).toEqual([
    "article",
    false,
    "category",
  ]);
  expect(() =>
    runPlugin(
      [
        { slug: "articles", fields: [] },
        { slug: "authors", fields: [] },
      ],
      { collections: { articles: "same", authors: "same" } },
    ),
  ).toThrow(/duplicate TypeID prefix/);
});

test("derives singular prefixes from slugs only", () => {
  const cases: Array<[string, string]> = [
    ["articles", "article"],
    ["authors", "author"],
    ["categories", "category"],
    ["pages", "page"],
    ["projects", "project"],
    ["article-authors", "article_author"],
    ["ArticleAuthors", "article_author"],
    ["Article_Tags", "article_tag"],
    ["audit-logs", "audit_log"],
    ["staff-members", "staff_member"],
    ["people", "person"],
    ["criteria", "criterion"],
    ["faqs", "faq"],
    ["news", "news"],
    ["status", "status"],
    ["sheep", "sheep"],
    ["my_page", "my_page"],
    ["x", "x"],
    ["data", "datum"],
  ];
  for (const [slug, prefix] of cases) {
    const first = managedPrefix(
      runPlugin([{ slug, custom: { typeId: true }, fields: [] }]).collections?.[0],
    );
    const second = managedPrefix(
      runPlugin([{ slug, custom: { typeId: true }, fields: [] }]).collections?.[0],
    );
    expect({ slug, prefix: first }).toEqual({ slug, prefix });
    expect(second).toBe(first);
  }
});

test("ignores labels, GraphQL names, and database names when deriving prefixes", () => {
  const result = runPlugin([
    {
      slug: "articles",
      custom: { typeId: true },
      labels: { singular: "Story", plural: "Stories" },
      graphQL: { singularName: "Story" },
      dbName: "stories",
      fields: [],
    } as TestCollection,
  ]);

  expect(managedPrefix(result.collections?.[0])).toBe("article");
});

test("rejects slugs that cannot derive a valid prefix and recommends an override", () => {
  for (const slug of [
    "APIKeys",
    "HTMLPages",
    "a-b",
    "café-menus",
    "users-2fa",
    "uploads-v2",
    "FAQs",
    "email/templates",
  ]) {
    expect(() => runPlugin([{ slug, custom: { typeId: true }, fields: [] }])).toThrow(
      new RegExp(
        `Collection "${slug.replace(/[/.+*?^${}()|[\]\\]/g, "\\$&")}" cannot derive a TypeID prefix`,
      ),
    );
    expect(() => runPlugin([{ slug, fields: [] }], { collections: { [slug]: true } })).toThrow(
      /explicit prefix string/,
    );
    expect(
      managedPrefix(
        runPlugin([{ slug, fields: [] }], { collections: { [slug]: "custom" } }).collections?.[0],
      ),
    ).toBe("custom");
  }
});

test("uses explicit overrides for undesirable derived prefixes and collisions", () => {
  const result = runPlugin(
    [
      { slug: "articles", custom: { typeId: true }, fields: [] },
      { slug: "article", fields: [] },
      { slug: "data", fields: [] },
    ],
    { collections: { article: "story", data: "record" } },
  );

  expect(result.collections?.map((collection) => managedPrefix(collection))).toEqual([
    "article",
    "story",
    "record",
  ]);
  expect(() =>
    runPlugin([
      { slug: "articles", custom: { typeId: true }, fields: [] },
      { slug: "article", custom: { typeId: true }, fields: [] },
    ]),
  ).toThrow(/"articles" and "article" resolve to duplicate TypeID prefix "article"/);
});

test("validates explicit prefixes exactly without singularizing or normalizing them", () => {
  expect(
    managedPrefix(
      runPlugin([{ slug: "articles", custom: { typeId: "editorial_articles" }, fields: [] }])
        .collections?.[0],
    ),
  ).toBe("editorial_articles");
  expect(
    managedPrefix(
      runPlugin([{ slug: "articles", custom: { typeId: "a".repeat(63) }, fields: [] }])
        .collections?.[0],
    ),
  ).toBe("a".repeat(63));
  for (const prefix of [
    "",
    "Article",
    "article-x",
    "_article",
    "article_",
    "1article",
    "a".repeat(64),
    "é",
  ]) {
    expect(() => runPlugin([{ slug: "articles", custom: { typeId: prefix }, fields: [] }])).toThrow(
      /Invalid TypeID prefix|empty TypeID prefix/,
    );
  }
});

test("rejects invalid setting types with actionable messages", () => {
  expect(() => runPlugin([{ slug: "articles", custom: { typeId: 42 }, fields: [] }])).toThrow(
    /custom\.typeId must be true, false, a prefix string, or undefined/,
  );
  expect(() =>
    runPlugin([{ slug: "articles", fields: [] }], {
      collections: { articles: 42 as unknown as string },
    }),
  ).toThrow(/must be true, false, or a prefix string/);
  expect(() =>
    runPlugin([{ slug: "articles", fields: [] }], { collections: null as never }),
  ).toThrow(/record of collection slugs/);
});

test("rejects unknown central collections even when a model setting shadows them", () => {
  expect(() =>
    runPlugin([{ slug: "articles", custom: { typeId: "article" }, fields: [] }], {
      collections: { articles: "post", unknown: true },
    }),
  ).toThrow(/unknown collection "unknown"/);
});

test("does not validate central prefixes shadowed by model settings", () => {
  const result = runPlugin([{ slug: "articles", custom: { typeId: "article" }, fields: [] }], {
    collections: { articles: "Not Valid" },
  });

  expect(managedPrefix(result.collections?.[0])).toBe("article");
});

test("rejects the obsolete custom.typeid spelling on collections and globals", () => {
  expect(() =>
    runPlugin([{ slug: "articles", custom: { typeid: "article" }, fields: [] }]),
  ).toThrow(/obsolete custom\.typeid key; rename it to custom\.typeId/);
  expect(() => runPlugin([{ slug: "users", custom: { typeid: false }, fields: [] }])).toThrow(
    /obsolete custom\.typeid key/,
  );
  expect(() =>
    runPlugin([], undefined, [{ slug: "site-settings", custom: { typeid: false }, fields: [] }]),
  ).toThrow(/obsolete custom\.typeid key/);
});

test("preserves unrelated custom properties", () => {
  const custom = { typeId: "article", tracking: "editorial" };
  const unmanagedCustom = { tracking: "editorial" };
  const result = runPlugin([
    { slug: "articles", custom, fields: [] },
    { slug: "authors", custom: unmanagedCustom, fields: [] },
  ]);

  expect(managedPrefix(result.collections?.[0])).toBe("article");
  expect(result.collections?.[0]?.custom).toBe(custom);
  expect(managedPrefix(result.collections?.[1])).toBe("author");
  expect(result.collections?.[1]?.custom).toBe(unmanagedCustom);
});

test("handles Globals without configurable IDs", () => {
  const omitted = { slug: "site-settings", fields: [] };
  const disabled = { slug: "footer", custom: { typeId: false }, fields: [] };
  const result = runPlugin([], undefined, [omitted, disabled]);

  expect(result.globals?.[0]).toBe(omitted);
  expect(result.globals?.[1]).toBe(disabled);
  expect(() =>
    runPlugin([], undefined, [{ slug: "site-settings", custom: { typeId: true }, fields: [] }]),
  ).toThrow(/cannot use custom\.typeId true/);
  expect(() =>
    runPlugin([], undefined, [
      { slug: "site-settings", custom: { typeId: "settings" }, fields: [] },
    ]),
  ).toThrow(/cannot use custom\.typeId "settings"/);
  expect(() =>
    runPlugin([], undefined, [{ slug: "site-settings", custom: { typeId: 42 }, fields: [] }]),
  ).toThrow(/Invalid TypeID configuration for Global "site-settings"/);
});

test("rejects invalid prefixes, unknown collections, duplicate prefixes, and collection IDs", () => {
  expect(() => typeId({ collections: { users: "Bad" } })(config(["users"]))).toThrow(
    /Invalid TypeID prefix/,
  );
  expect(() => typeId({ collections: { unknown: "valid" } })(config(["users"]))).toThrow(
    /unknown collection/,
  );
  expect(() =>
    typeId({ collections: { users: "same", products: "same" } })(config(["users", "products"])),
  ).toThrow(/duplicate TypeID prefix/);
  expect(() =>
    typeId({ collections: { users: true } })(config(["users"], [{ name: "id", type: "text" }])),
  ).toThrow(/collection-level field named "id"/);
});

test("detects collection-level IDs inside flattened Payload layouts", () => {
  const id = { name: "id", type: "text" };
  const layouts: Field[] = [
    { type: "row", fields: [id] },
    { type: "collapsible", label: "Details", fields: [id] },
    { type: "tabs", tabs: [{ label: "Details", fields: [id] }] },
    { name: "id", type: "group", fields: [] },
  ] as unknown as Field[];

  for (const field of layouts) {
    expect(() =>
      typeId({ collections: { documents: true } })(config(["documents"], [field])),
    ).toThrow(/collection-level field named "id"/);
  }
});

test("allows nested fields named id and adds exactly one collection ID", async () => {
  const fields: Field[] = [
    { name: "metadata", type: "group", fields: [{ name: "id", type: "text" }] },
    { name: "items", type: "array", fields: [{ name: "id", type: "text" }] },
    {
      name: "body",
      type: "blocks",
      blocks: [{ slug: "copy", fields: [{ name: "id", type: "text" }] }],
    },
    {
      type: "tabs",
      tabs: [{ label: "Details", name: "details", fields: [{ name: "id", type: "text" }] }],
    },
  ] as unknown as Field[];
  const result = (await typeId({ collections: { documents: true } })(
    config(["documents"], fields),
  )) as Config;
  const collectionFields = result.collections?.[0]?.fields;
  if (!collectionFields) throw new Error("Expected configured collection fields.");

  expect(collectionFields[0]).toMatchObject({ name: "id", type: "text" });
  expect(
    flattenAllFields({ fields: collectionFields }).filter(
      (field) => "name" in field && field.name === "id",
    ),
  ).toHaveLength(1);
});

test("accepts PostgreSQL collections with arrays and blocks and prepends the ID", async () => {
  const fields = [
    { name: "items", type: "array", fields: [{ name: "value", type: "text" }] },
    { name: "body", type: "blocks", blocks: [{ slug: "copy", fields: [] }] },
  ] as unknown as Field[];
  const original = {
    collections: [{ slug: "projects", custom: { typeId: true }, fields }],
    db: { name: "postgres" },
    plugins: [],
  } as unknown as Config;
  const result = (await typeId()(original)) as Config;

  expect(result.collections?.[0]?.fields[0]).toMatchObject({ name: "id", type: "text" });
  expect(result.collections?.[0]?.fields.slice(1)).toEqual(fields);
});

test("normalizes and applies overrides without mutating config", async () => {
  const original = {
    collections: [
      { slug: "users", custom: { typeId: true }, fields: [] },
      { slug: "product-variants", fields: [] },
      { slug: "audit-logs", fields: [] },
    ],
    plugins: [],
  } as unknown as Config;
  const options = {
    collections: {
      users: "user",
      "product-variants": true,
      "audit-logs": false,
    },
  } as const;
  const result = (await typeId(options)(original)) as Config;

  expect(result).not.toBe(original);
  expect(original.collections?.[0]?.fields).toHaveLength(0);
  expect(result.collections?.map((collection) => managedPrefix(collection))).toEqual([
    "user",
    "product_variant",
    false,
  ]);
  expect(options.collections).toEqual({
    users: "user",
    "product-variants": true,
    "audit-logs": false,
  });
  expect(typeId().order).toBe(Number.MAX_SAFE_INTEGER);
});

test("owns new IDs and tolerates the same ID in a Payload update form", async () => {
  const collection = (
    await typeId({
      collections: { users: "user" },
    })({
      collections: [{ slug: "users", fields: [] }],
      plugins: [],
    } as unknown as Config)
  ).collections?.[0];
  if (!collection) throw new Error("Expected configured collection.");
  const beforeOperation = collection.hooks?.beforeOperation?.[0] as (args: {
    operation: "create" | "update";
    args: { id?: unknown; customID?: string; data?: Record<string, unknown> };
  }) => unknown;

  expect(() =>
    beforeOperation({ operation: "create", args: { data: { id: "user_custom" } } }),
  ).toThrow(/owns its IDs/);
  expect(() => beforeOperation({ operation: "create", args: { customID: "user_custom" } })).toThrow(
    /owns its IDs/,
  );
  expect(
    beforeOperation({
      operation: "update",
      args: { id: "user_existing", data: { id: "user_existing", name: "Ada" } },
    }),
  ).toEqual({ id: "user_existing", data: { name: "Ada" } });
  let mutationError: unknown;
  try {
    beforeOperation({
      operation: "update",
      args: { id: "user_existing", data: { id: "user_custom" } },
    });
  } catch (error) {
    mutationError = error;
  }
  expect(mutationError).toBeInstanceOf(APIError);
  expect((mutationError as APIError).status).toBe(400);
  expect(
    beforeOperation({ operation: "create", args: { data: { email: "a@example.com" } } }),
  ).toEqual({
    data: { email: "a@example.com" },
  });
});

const userID: TypeID<"user"> = generateTypeId("user");
void userID;
// @ts-expect-error Distinct TypeID prefixes are not interchangeable.
const wrongUserID: TypeID<"user"> = generateTypeId("product");
void wrongUserID;
