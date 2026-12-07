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

function instrumentedPool(name: string, peer: string, gate: ReturnType<typeof createGate>) {
  const pool = new Pool({ connectionString: databaseURL, application_name: name, max: 3 });
  pools.push(pool);
  const guarded =
    (query: Query): Query =>
    (text, values) =>
      isDdlBatch(text) ? gate(name, peer, () => query(text, values)) : query(text, values);
  // A facade, not a patched Pool: pg's Pool.query calls its own connect() with a callback.
  return {
    query: guarded(pool.query.bind(pool) as Query),
    connect: async () => {
      const client = await pool.connect();
      return {
        query: guarded(client.query.bind(client) as Query),
        release: () => client.release(),
      };
    },
  };
}

async function initialize(strategy: "primary" | "secondary") {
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

  const gate = createGate();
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
  const instance = (name: string, peer: string) =>
    onInit({
      db: {
        name: "postgres",
        idType: "uuid",
        schemaName: schema,
        pool: instrumentedPool(name, peer, gate),
      },
      logger: { warn() {} },
    } as unknown as Payload);

  const results = await Promise.allSettled([
    instance("typeid-a", "typeid-b"),
    instance("typeid-b", "typeid-a"),
  ]);
  return { schema, results };
}

const objectCount = async (schema: string, relation: "pg_trigger" | "pg_constraint") =>
  Number(
    (
      await admin.query(
        relation === "pg_trigger"
          ? `SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND NOT t.tgisinternal`
          : `SELECT count(*) FROM pg_constraint k JOIN pg_namespace n ON n.oid = k.connamespace WHERE n.nspname = $1 AND k.contype = 'c'`,
        [schema],
      )
    ).rows[0].count,
  );

for (const [strategy, triggers, checks] of [
  ["primary", 2, 2],
  ["secondary", 1, 1],
] as const) {
  test(`${strategy} guards tolerate two instances initializing the same empty schema`, async () => {
    const { schema, results } = await initialize(strategy);
    expect(
      results.map((result) =>
        result.status === "fulfilled" ? "fulfilled" : String(result.reason),
      ),
    ).toEqual(["fulfilled", "fulfilled"]);
    expect(await objectCount(schema, "pg_trigger")).toBe(triggers);
    expect(await objectCount(schema, "pg_constraint")).toBe(checks);
  }, 60_000);
}
