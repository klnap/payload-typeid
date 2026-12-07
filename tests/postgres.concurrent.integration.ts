import { afterAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import type { Config, Payload } from "payload";
import { typeId } from "@klnap/payload-typeid";

const databaseURL = process.env.PAYLOAD_TYPEID_TEST_DATABASE_URL;
if (!databaseURL) {
  throw new Error(
    "PAYLOAD_TYPEID_TEST_DATABASE_URL must point to a disposable PostgreSQL database.",
  );
}

const admin = new Pool({ connectionString: databaseURL, max: 2 });
const pools: Pool[] = [];
const schemas: string[] = [];
afterAll(async () => {
  for (const schema of schemas) await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await Promise.all([admin, ...pools].map((pool) => pool.end()));
});

type Query = (text: string, values?: unknown[]) => Promise<unknown>;
const isDdlBatch = (text: string) => /^\s*(CREATE|ALTER)\b/i.test(text);

// Holds an instance's DDL batch until its peer has either reached its own DDL batch (both
// planned from the same empty catalog) or is blocked on a database lock held by this instance.
// Both outcomes are observed, never timed, so the interleaving is the same on every run.
function createGate() {
  const reachedDdl = new Set<string>();
  const waiters = new Map<string, () => void>();
  const gate = async (name: string, peer: string, run: () => Promise<unknown>) => {
    reachedDdl.add(name);
    waiters.get(peer)?.();
    if (!reachedDdl.has(peer)) {
      await new Promise<void>((resolve, reject) => {
        waiters.set(name, resolve);
        const deadline = Date.now() + 15_000;
        const poll = async () => {
          if (reachedDdl.has(peer)) return resolve();
          const { rows } = await admin.query(
            "SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'",
            [peer],
          );
          if (rows.length > 0) return resolve();
          if (Date.now() > deadline) return reject(new Error(`${peer} never reached a gate state`));
          setTimeout(poll, 20);
        };
        poll().catch(reject);
      });
    }
    return run();
  };
  return gate;
}

function instrumentedPool(name: string, peer?: string, gate?: ReturnType<typeof createGate>) {
  const pool = new Pool({ connectionString: databaseURL, application_name: name, max: 3 });
  pools.push(pool);
  const guarded =
    (query: Query): Query =>
    (text, values) =>
      gate && peer && isDdlBatch(text)
        ? gate(name, peer, () => query(text, values))
        : query(text, values);
  // A facade, not a patched Pool: pg's Pool.query calls its own connect() with a callback.
  return {
    query: guarded(pool.query.bind(pool) as Query),
    connect: async () => {
      const client = await pool.connect();
      return {
        query: guarded(client.query.bind(client) as Query),
        release: (destroy?: boolean) => client.release(destroy),
      };
    },
  };
}

type Strategy = "primary" | "secondary";

async function prepareSchema(strategy: Strategy) {
  const schema = `typeid_race_${strategy}_${randomBytes(4).toString("hex")}`;
  schemas.push(schema);
  await admin.query(`CREATE SCHEMA "${schema}"`);
  if (strategy === "primary") {
    await admin.query(`CREATE TABLE "${schema}"."notes" (id varchar PRIMARY KEY, body text)`);
    await admin.query(`CREATE TABLE "${schema}"."authors" (id varchar PRIMARY KEY, name text)`);
  } else {
    await admin.query(
      `CREATE TABLE "${schema}"."notes" (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), type_id text NOT NULL UNIQUE, body text)`,
    );
  }
  return schema;
}

async function startup(
  strategy: Strategy,
  schema: string,
  pool: ReturnType<typeof instrumentedPool>,
) {
  const config = {
    collections:
      strategy === "primary"
        ? [
            { slug: "notes", fields: [] },
            { slug: "authors", custom: { typeId: "author" }, fields: [] },
          ]
        : [{ slug: "notes", fields: [] }],
  } as unknown as Config;
  const { onInit } = (await typeId({ strategy })(config)) as {
    onInit: (payload: Payload) => Promise<void>;
  };
  return onInit({
    db: { name: "postgres", idType: "uuid", schemaName: schema, pool },
    logger: { warn() {} },
  } as unknown as Payload);
}

async function initializeConcurrently(strategy: Strategy) {
  const schema = await prepareSchema(strategy);
  const gate = createGate();
  const results = await Promise.allSettled([
    startup(strategy, schema, instrumentedPool("typeid-a", "typeid-b", gate)),
    startup(strategy, schema, instrumentedPool("typeid-b", "typeid-a", gate)),
  ]);
  return { schema, results };
}

const outcomes = (results: PromiseSettledResult<unknown>[]) =>
  results.map((result) => (result.status === "fulfilled" ? "fulfilled" : String(result.reason)));

const count = async (sql: string, values: unknown[]) =>
  Number((await admin.query(sql, values)).rows[0].count);

const guardObjects = async (schema: string) => ({
  triggers: await count(
    `SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND NOT t.tgisinternal`,
    [schema],
  ),
  checks: await count(
    `SELECT count(*) FROM pg_constraint k JOIN pg_namespace n ON n.oid = k.connamespace
      WHERE n.nspname = $1 AND k.contype = 'c'`,
    [schema],
  ),
  functions: await count(
    `SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = $1 AND p.proname LIKE 'payload_typeid_%'`,
    [schema],
  ),
});

// Identity of every guard object: unchanged oids prove a restart validated rather than replaced.
const guardOids = async (schema: string) =>
  (
    await admin.query(
      `SELECT 'f:' || p.proname || ':' || p.oid AS id FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = $1 AND p.proname LIKE 'payload_typeid_%'
       UNION ALL SELECT 'c:' || k.conname || ':' || k.oid FROM pg_constraint k JOIN pg_namespace n ON n.oid = k.connamespace
        WHERE n.nspname = $1 AND k.contype = 'c'
       UNION ALL SELECT 't:' || t.tgname || ':' || t.oid FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND NOT t.tgisinternal
       ORDER BY 1`,
      [schema],
    )
  ).rows.map((row) => row.id as string);

const expected = {
  primary: { triggers: 2, checks: 2, functions: 3 },
  secondary: { triggers: 1, checks: 1, functions: 1 },
} as const;

for (const strategy of ["primary", "secondary"] as const) {
  test(`${strategy} guards tolerate two instances initializing the same empty schema`, async () => {
    const { schema, results } = await initializeConcurrently(strategy);
    expect(outcomes(results)).toEqual(["fulfilled", "fulfilled"]);
    expect(await guardObjects(schema)).toEqual(expected[strategy]);

    // A later independent startup validates the committed guards and replaces none of them.
    const before = await guardOids(schema);
    await startup(strategy, schema, instrumentedPool("typeid-restart"));
    expect(await guardOids(schema)).toEqual(before);
  }, 60_000);

  test(`${strategy} failed installation rolls back, keeps rows, and leaves no lock behind`, async () => {
    const schema = await prepareSchema(strategy);
    const table = strategy === "primary" ? "authors" : "notes";
    // The last planned statement fails: earlier functions, constraints and triggers must roll back.
    await admin.query(
      `INSERT INTO "${schema}"."${table}" (${strategy === "primary" ? "id" : "type_id"}) VALUES ('legacy-1')`,
    );
    const rowsBefore = (await admin.query(`SELECT * FROM "${schema}"."${table}"`)).rows;

    const pool = instrumentedPool("typeid-failing");
    await expect(startup(strategy, schema, pool)).rejects.toThrow(/check constraint|violat/i);
    expect(await guardObjects(schema)).toEqual({ triggers: 0, checks: 0, functions: 0 });
    expect((await admin.query(`SELECT * FROM "${schema}"."${table}"`)).rows).toEqual(rowsBefore);

    const held = await count(
      `SELECT count(*) FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE l.locktype = 'advisory' AND a.application_name = 'typeid-failing'`,
      [],
    );
    expect(held).toBe(0);
    const states = (
      await admin.query(
        "SELECT state FROM pg_stat_activity WHERE application_name = 'typeid-failing'",
      )
    ).rows.map((row) => row.state);
    expect(states.every((state) => state === "idle")).toBe(true);

    // The failed installer's connection is reusable, and an independent installer proceeds
    // immediately once the data is repaired.
    await admin.query(`DELETE FROM "${schema}"."${table}"`);
    await startup(strategy, schema, instrumentedPool("typeid-recovery"));
    await startup(strategy, schema, pool);
    expect(await guardObjects(schema)).toEqual(expected[strategy]);
  }, 60_000);
}
