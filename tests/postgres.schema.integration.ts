import { afterAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { postgresAdapter } from "@payloadcms/db-postgres";
import { buildConfig, type CollectionConfig, type Config, getPayload, type Payload } from "payload";
import { Client } from "pg";
import { isTypeId, typeId } from "@klnap/payload-typeid";

function getDatabaseUrl(): string {
  const value = process.env.PAYLOAD_TYPEID_TEST_DATABASE_URL;
  if (!value) {
    throw new Error(
      "PAYLOAD_TYPEID_TEST_DATABASE_URL must point to a disposable PostgreSQL database.",
    );
  }
  return value;
}

const databaseUrl = getDatabaseUrl();

const suffix = randomBytes(4).toString("hex");
const role = `typeid_rt_${suffix}`;
const schema = `cms_${suffix}`;
const databases: string[] = [];

const adminUrl = new URL(databaseUrl);
adminUrl.pathname = "/postgres";

function urlFor(database: string, user?: { name: string; password: string }): string {
  const url = new URL(databaseUrl);
  url.pathname = `/${database}`;
  if (user) {
    url.username = user.name;
    url.password = user.password;
  }
  return url.toString();
}

async function withClient<T>(url: string, run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

// Each test gets its own database so Payload's schema push never sees another test's tables.
async function freshDatabase(name: string): Promise<string> {
  const database = `typeid_${name}_${suffix}`;
  databases.push(database);
  await withClient(adminUrl.toString(), (client) => client.query(`CREATE DATABASE "${database}"`));
  return database;
}

afterAll(async () => {
  for (const payload of openInstances) await closePayload(payload).catch(() => undefined);
  await withClient(adminUrl.toString(), async (client) => {
    for (const database of databases) {
      await client.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    }
    await client.query(`DROP ROLE IF EXISTS "${role}"`);
  });
});

function makeConfig(options: {
  url: string;
  schemaName?: string;
  push: boolean;
  optOut?: boolean;
}) {
  const articles: CollectionConfig = {
    slug: "articles",
    ...(options.optOut ? { custom: { typeId: false } } : {}),
    fields: [{ name: "title", type: "text" }],
  };
  return buildConfig({
    secret: "schema-test-secret-not-for-production",
    collections: [articles],
    db: postgresAdapter({
      idType: "uuid",
      push: options.push,
      schemaName: options.schemaName,
      pool: { connectionString: options.url },
    }),
    plugins: [typeId()],
  });
}

const guardConfig = typeId()({
  collections: [{ slug: "articles", fields: [] }],
  globals: [],
  plugins: [],
} as unknown as Config) as Config;

const serialGuardConfig = typeId()({
  collections: [{ slug: "articles", fields: [] }],
  globals: [],
  plugins: [],
} as unknown as Config) as Config;

const noGuardConfig = typeId({ collections: { articles: false } })({
  collections: [{ slug: "articles", fields: [] }],
  globals: [],
  plugins: [],
} as unknown as Config) as Config;

async function validateGuardSchema(client: Client, schemaName?: string) {
  await guardConfig.onInit?.({
    // A single connection stands in for the adapter's pool: the one checkout is the connection itself.
    db: {
      name: "postgres",
      idType: "uuid",
      pool: {
        query: client.query.bind(client),
        connect: async () => ({ query: client.query.bind(client), release: () => undefined }),
      },
      schemaName,
    },
    logger: { warn: () => undefined },
  } as unknown as Payload);
}

async function freshGuardDatabase(name: string) {
  const database = await freshDatabase(name);
  await withClient(urlFor(database), (client) =>
    client.query("CREATE TABLE public.articles (id varchar PRIMARY KEY)"),
  );
  await withClient(urlFor(database), (client) => validateGuardSchema(client));
  return database;
}

async function expectGuardSchemaFailure(name: string, mutation: string, expected: RegExp) {
  const database = await freshGuardDatabase(name);
  await withClient(urlFor(database), async (client) => {
    await client.query(mutation);
    const snapshot = () =>
      client.query(
        `SELECT
           (SELECT pg_get_constraintdef(c.oid) || ':' || c.convalidated::text
              FROM pg_constraint c WHERE c.conname = 'payload_typeid_articles_id_check') AS constraint_state,
           (SELECT pg_get_triggerdef(t.oid) || ':' || t.tgenabled::text || ':' || t.tgfoid::regprocedure::text
              FROM pg_trigger t WHERE t.tgname = 'payload_typeid_articles_guard') AS trigger_state,
           (SELECT p.prosrc FROM pg_proc p WHERE p.oid = to_regprocedure('payload_typeid_encode(text)')) AS function_state,
           (SELECT format_type(a.atttypid, a.atttypmod) FROM pg_attribute a
             WHERE a.attrelid = 'public.articles'::regclass AND a.attname = 'id') AS id_type`,
      );
    const before = await snapshot();
    await expect(validateGuardSchema(client)).rejects.toThrow(expected);
    expect(await snapshot()).toEqual(before);
  });
}

const openInstances: Array<Awaited<ReturnType<typeof getPayload>>> = [];

async function initPayload(options: Parameters<typeof makeConfig>[0], key: string) {
  const payload = await getPayload({ config: await makeConfig(options), key });
  openInstances.push(payload);
  return payload;
}

// db.destroy() alone can leave idle pool clients behind; DROP DATABASE ... FORCE then reports them.
async function closePayload(payload: Awaited<ReturnType<typeof getPayload>>) {
  await payload.db.destroy?.();
  const pool = (payload.db as unknown as { pool?: { ending?: boolean; end(): Promise<void> } })
    .pool;
  // db.destroy() may already have ended the pool; pg-pool rejects a second end(). On some Payload
  // versions end() waits for a client that is never released, so the wait is bounded and the
  // database drop below (WITH FORCE) closes whatever remains.
  if (pool && !pool.ending) {
    await Promise.race([pool.end(), new Promise((resolve) => setTimeout(resolve, 5000))]);
  }
}

function guardCounts(client: Client, tableSchema: string, table: string) {
  return client
    .query<{ constraints: number; triggers: number }>(
      `SELECT
         (SELECT count(*)::int FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid
            JOIN pg_namespace n ON n.oid = r.relnamespace
           WHERE n.nspname = $1 AND r.relname = $2 AND c.conname LIKE 'payload_typeid_%') AS constraints,
         (SELECT count(*)::int FROM pg_trigger t JOIN pg_class r ON r.oid = t.tgrelid
            JOIN pg_namespace n ON n.oid = r.relnamespace
           WHERE n.nspname = $1 AND r.relname = $2 AND NOT t.tgisinternal
             AND t.tgname LIKE 'payload_typeid_%') AS triggers`,
      [tableSchema, table],
    )
    .then(({ rows }) => rows[0]);
}

test("guards target the configured schema, not a same-named table in public", async () => {
  const database = await freshDatabase("schema");
  await withClient(urlFor(database), async (client) => {
    await client.query(`CREATE TABLE public.articles (id text PRIMARY KEY, sentinel text)`);
    await client.query(
      `INSERT INTO public.articles VALUES ('sentinel-1', 'do-not-touch'), ('not-a-typeid', 'bad row')`,
    );
  });

  const payload = await initPayload(
    { url: urlFor(database), schemaName: schema, push: true },
    `schema-${suffix}`,
  );
  try {
    await withClient(urlFor(database), async (client) => {
      expect(await guardCounts(client, "public", "articles")).toEqual({
        constraints: 0,
        triggers: 0,
      });
      expect(await guardCounts(client, schema, "articles")).toEqual({
        constraints: 1,
        triggers: 1,
      });

      const sentinel = await client.query(`SELECT sentinel FROM public.articles ORDER BY id`);
      expect(sentinel.rows.map((row) => row.sentinel)).toEqual(["bad row", "do-not-touch"]);

      await expect(
        client.query(
          `INSERT INTO "${schema}"."articles" (id, title) VALUES ('not-a-typeid', 'raw')`,
        ),
      ).rejects.toThrow(/payload_typeid_articles_id_check/);
    });
  } finally {
    await closePayload(payload);
  }
}, 120_000);

test("database initialization rejects a disabled TypeID trigger", async () => {
  const database = await freshGuardDatabase("disabled-trigger");
  await withClient(urlFor(database), (client) =>
    client.query('ALTER TABLE public.articles DISABLE TRIGGER "payload_typeid_articles_guard"'),
  );

  await expect(
    withClient(urlFor(database), (client) => validateGuardSchema(client)),
  ).rejects.toThrow(/trigger.*not active/i);
  await withClient(urlFor(database), async (client) => {
    const state = await client.query<{ tgenabled: string }>(
      `SELECT tgenabled FROM pg_trigger WHERE tgname = 'payload_typeid_articles_guard'`,
    );
    expect(state.rows[0]?.tgenabled).toBe("D");
    await client.query(
      'ALTER TABLE public.articles ENABLE REPLICA TRIGGER "payload_typeid_articles_guard"',
    );
    await expect(validateGuardSchema(client)).rejects.toThrow(/trigger.*not active/i);
    await client.query(
      'ALTER TABLE public.articles ENABLE ALWAYS TRIGGER "payload_typeid_articles_guard"',
    );
    await validateGuardSchema(client);
  });
});

test("PostgreSQL requires idType uuid before inspecting or changing the schema", async () => {
  let queries = 0;
  await expect(
    serialGuardConfig.onInit?.({
      db: {
        idType: "serial",
        name: "postgres",
        pool: {
          query: async () => {
            queries++;
            return { rows: [] };
          },
        },
      },
      logger: { warn: () => undefined },
    } as unknown as Payload),
  ).rejects.toThrow(/idType: "uuid"/);
  expect(queries).toBe(0);
});

test("PostgreSQL ID strategy is irrelevant when no collection uses TypeIDs", async () => {
  let queries = 0;
  await noGuardConfig.onInit?.({
    db: {
      idType: "serial",
      name: "postgres",
      pool: {
        query: async () => {
          queries++;
          return { rows: [] };
        },
      },
    },
    logger: { warn: () => undefined },
  } as unknown as Payload);
  expect(queries).toBe(0);
});

test("database initialization rejects a trigger wired to the wrong function or event", async () => {
  await expectGuardSchemaFailure(
    "wrong-trigger-function",
    `CREATE FUNCTION public.other_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
     DROP TRIGGER payload_typeid_articles_guard ON public.articles;
     CREATE TRIGGER payload_typeid_articles_guard BEFORE INSERT OR UPDATE ON public.articles FOR EACH ROW EXECUTE FUNCTION public.other_guard()`,
    /trigger.*does not match/i,
  );
  await expectGuardSchemaFailure(
    "wrong-trigger-event",
    `DROP TRIGGER payload_typeid_articles_guard ON public.articles;
     CREATE TRIGGER payload_typeid_articles_guard AFTER INSERT OR UPDATE ON public.articles FOR EACH ROW EXECUTE FUNCTION public.payload_typeid_guard('article')`,
    /trigger.*does not match/i,
  );
});

test("database initialization rejects altered or unvalidated constraints without replacing them", async () => {
  await expectGuardSchemaFailure(
    "wrong-constraint",
    `ALTER TABLE public.articles DROP CONSTRAINT payload_typeid_articles_id_check;
     ALTER TABLE public.articles ADD CONSTRAINT payload_typeid_articles_id_check CHECK (id <> '')`,
    /constraint.*invalid/i,
  );
  await expectGuardSchemaFailure(
    "not-valid-constraint",
    `ALTER TABLE public.articles DROP CONSTRAINT payload_typeid_articles_id_check;
     ALTER TABLE public.articles ADD CONSTRAINT payload_typeid_articles_id_check CHECK (id ~ '^article_[0-7][0-9a-hjkmnp-tv-z]{25}$') NOT VALID`,
    /constraint.*invalid/i,
  );
});

test("database initialization rejects altered functions and non-text ID columns", async () => {
  await expectGuardSchemaFailure(
    "wrong-function",
    `CREATE OR REPLACE FUNCTION public.payload_typeid_encode(hex text) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN RETURN hex; END $$`,
    /function.*differs in body/i,
  );

  const database = await freshGuardDatabase("wrong-id-type");
  await withClient(urlFor(database), async (client) => {
    await client.query("DROP TRIGGER payload_typeid_articles_guard ON public.articles");
    await client.query(
      "ALTER TABLE public.articles DROP CONSTRAINT payload_typeid_articles_id_check",
    );
    await client.query(
      "ALTER TABLE public.articles ALTER COLUMN id TYPE integer USING NULL::integer",
    );
    await expect(validateGuardSchema(client)).rejects.toThrow(/column "id".*must be text/i);
  });
});

test("database initialization installs missing guards without dropping existing objects", async () => {
  const missingTriggerDatabase = await freshGuardDatabase("missing-trigger");
  await withClient(urlFor(missingTriggerDatabase), async (client) => {
    await client.query("DROP TRIGGER payload_typeid_articles_guard ON public.articles");
    await validateGuardSchema(client);
    const inserted = await client.query("INSERT INTO public.articles DEFAULT VALUES RETURNING id");
    expect(isTypeId(String(inserted.rows[0]?.id), "article")).toBe(true);
  });

  const missingConstraintDatabase = await freshGuardDatabase("missing-constraint");
  await withClient(urlFor(missingConstraintDatabase), async (client) => {
    await client.query(
      "ALTER TABLE public.articles DROP CONSTRAINT payload_typeid_articles_id_check",
    );
    await validateGuardSchema(client);
    await expect(
      client.query("INSERT INTO public.articles (id) VALUES ('not-a-typeid')"),
    ).rejects.toThrow(/payload_typeid_articles_id_check/);
  });
});

test("failed guard installation preserves the schema and existing rows", async () => {
  const database = await freshGuardDatabase("failed-install");
  await withClient(urlFor(database), async (client) => {
    await client.query("DROP TRIGGER payload_typeid_articles_guard ON public.articles");
    await client.query(
      "ALTER TABLE public.articles DROP CONSTRAINT payload_typeid_articles_id_check",
    );
    await client.query("INSERT INTO public.articles (id) VALUES ('legacy-invalid')");

    await expect(validateGuardSchema(client)).rejects.toThrow(/check constraint/i);
    expect(await guardCounts(client, "public", "articles")).toEqual({
      constraints: 0,
      triggers: 0,
    });
    const rows = await client.query<{ id: string }>("SELECT id FROM public.articles");
    expect(rows.rows).toEqual([{ id: "legacy-invalid" }]);
  });
});

test("a restricted runtime role starts without DDL when the guards are already current", async () => {
  const database = await freshDatabase("role");
  const owner = await initPayload({ url: urlFor(database), push: true }, `owner-${suffix}`);
  await closePayload(owner);

  const password = `rt-${suffix}`;
  await withClient(urlFor(database), async (client) => {
    await client.query(`DROP ROLE IF EXISTS "${role}"`);
    await client.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}'`);
    await client.query(`GRANT USAGE ON SCHEMA public TO "${role}"`);
    await client.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${role}"`,
    );
  });

  const triggerOids = `SELECT string_agg(oid::text, ',' ORDER BY oid) AS oids FROM pg_trigger WHERE tgname LIKE 'payload_typeid_%'`;
  const before = await withClient(urlFor(database), (client) => client.query(triggerOids));

  const restricted = await initPayload(
    { url: urlFor(database, { name: role, password }), push: false },
    `rt-${suffix}`,
  );
  try {
    const created = await restricted.create({
      collection: "articles",
      data: { title: "via restricted role" },
    });
    expect(String(created.id).startsWith("article_")).toBe(true);
  } finally {
    await closePayload(restricted);
  }

  const after = await withClient(urlFor(database), (client) => client.query(triggerOids));
  expect(after.rows[0]?.oids).toBe(before.rows[0]?.oids);
}, 120_000);

test("opt-out after activation keeps existing guards and documents keep TypeIDs", async () => {
  const database = await freshDatabase("optout");
  const managed = await initPayload({ url: urlFor(database), push: true }, `managed-${suffix}`);
  await closePayload(managed);

  const optedOut = await initPayload(
    { url: urlFor(database), push: false, optOut: true },
    `optout-${suffix}`,
  );
  try {
    await withClient(urlFor(database), async (client) => {
      expect(await guardCounts(client, "public", "articles")).toEqual({
        constraints: 1,
        triggers: 1,
      });
    });
    const created = await optedOut.create({
      collection: "articles",
      data: { title: "after opt-out" },
    });
    expect(String(created.id).startsWith("article_")).toBe(true);
  } finally {
    await closePayload(optedOut);
  }
}, 120_000);
