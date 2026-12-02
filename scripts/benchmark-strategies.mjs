// Reproducible, small local comparison; never points at a configured application database.
// Run after `bun run build`:
// env -u PAYLOAD_TYPEID_TEST_DATABASE_URL timeout 300s bun scripts/with-ephemeral-postgres.mjs scripts/ephemeral-postgres.config.mjs -- bun scripts/benchmark-strategies.mjs
// Each strategy gets an isolated schema on one fresh PostgreSQL 16 instance from the shared harness.
import { performance } from "node:perf_hooks";
import { availableParallelism, freemem, loadavg, totalmem } from "node:os";
import { appendFile, writeFile } from "node:fs/promises";
import { Pool, Client } from "pg";
import { postgresAdapter } from "@payloadcms/db-postgres";
import { buildConfig, getPayload } from "payload";
import { typeId } from "../dist/index.js";
import { backfillSecondaryTypeIds } from "../migrations/backfill-secondary.mjs";

const databaseURL = process.env.PAYLOAD_TYPEID_TEST_DATABASE_URL;
if (!databaseURL) throw new Error("PAYLOAD_TYPEID_TEST_DATABASE_URL is required");
const datasetRows = Number(process.env.PAYLOAD_TYPEID_BENCH_DATASET_ROWS ?? 0);
if (!Number.isSafeInteger(datasetRows) || datasetRows < 0 || datasetRows > 10_000) {
  throw new TypeError("PAYLOAD_TYPEID_BENCH_DATASET_ROWS must be an integer from 0 to 10,000");
}
const rawFile = process.env.PAYLOAD_TYPEID_BENCH_RAW_FILE;
if (rawFile) await writeFile(rawFile, "", { flag: "wx" });
const emitResult = async (result) => {
  const line = JSON.stringify(result);
  console.log(line);
  if (rawFile) await appendFile(rawFile, `${line}\n`);
};

let countQueries = false;
let queryCount = 0;
let activeQueryLabel;
const queryCounts = {};
const originalQuery = Client.prototype.query;
Client.prototype.query = function (...args) {
  if (countQueries) {
    queryCount += 1;
    if (activeQueryLabel) queryCounts[activeQueryLabel] = (queryCounts[activeQueryLabel] ?? 0) + 1;
  }
  return originalQuery.apply(this, args);
};

const stats = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
  return {
    n: values.length,
    median_ms: Number(median.toFixed(3)),
    p95_ms: Number(sorted[Math.ceil(sorted.length * 0.95) - 1].toFixed(3)),
  };
};

const strategies =
  process.env.PAYLOAD_TYPEID_BENCH_REVERSE_ORDER === "true"
    ? ["secondary", "primary", "native"]
    : ["native", "primary", "secondary"];

for (const strategy of strategies) {
  queryCount = 0;
  countQueries = false;
  activeQueryLabel = undefined;
  for (const label of Object.keys(queryCounts)) delete queryCounts[label];
  const schema = `typeid_bench_${strategy}_${process.pid}`;
  const slug = "benchmark-items";
  const build = async (push) =>
    buildConfig({
      secret: "payload-typeid-benchmark-only",
      collections: [
        {
          slug,
          versions: { drafts: true, maxPerDoc: 5 },
          fields: [
            { name: "title", type: "text" },
            { name: "related", type: "relationship", relationTo: slug },
          ],
        },
      ],
      plugins:
        strategy === "native"
          ? []
          : [typeId(strategy === "primary" ? { strategy: "primary" } : { strategy: "secondary" })],
      db: postgresAdapter({
        idType: "uuid",
        schemaName: schema,
        push,
        pool: { connectionString: databaseURL },
      }),
      typescript: { autoGenerate: false },
    });

  const coldStart = performance.now();
  const initialConfig = await build(true);
  let payload = await getPayload({
    config: initialConfig,
    disableOnInit: strategy === "secondary",
    key: `bench-${strategy}-${process.pid}`,
  });
  if (strategy === "secondary") {
    await initialConfig.onInit?.(payload);
  }
  const setupMs = performance.now() - coldStart;
  await payload.db.destroy?.();

  const warmStart = performance.now();
  payload = await getPayload({
    config: await build(false),
    key: `bench-${strategy}-warm-${process.pid}`,
  });
  const startupValidationMs = performance.now() - warmStart;

  const cpuStart = process.cpuUsage();
  const peakMemory = process.memoryUsage();
  const memorySampler = setInterval(() => {
    const current = process.memoryUsage();
    for (const key of ["rss", "heapUsed", "external", "arrayBuffers"]) {
      peakMemory[key] = Math.max(peakMemory[key], current[key]);
    }
  }, 100);
  memorySampler.unref();

  let seedTargetID;
  const seedBatchSize = 20;
  for (let start = 0; start < datasetRows; start += seedBatchSize) {
    const batch = await Promise.all(
      Array.from({ length: Math.min(seedBatchSize, datasetRows - start) }, (_, offset) =>
        payload.create({
          collection: slug,
          data: {
            title: `inventory-${start + offset}`,
            ...(seedTargetID === undefined ? {} : { related: seedTargetID }),
          },
          overrideAccess: true,
        }),
      ),
    );
    seedTargetID = batch.at(-1)?.id ?? seedTargetID;
  }

  for (let index = 0; index < 12; index += 1) {
    await payload.create({
      collection: slug,
      data: { title: `warmup-${index}` },
      overrideAccess: true,
    });
  }

  const docs = [];
  queryCount = 0;
  countQueries = true;
  activeQueryLabel = "create";
  const createSamples = [];
  for (let index = 0; index < 80; index += 1) {
    const start = performance.now();
    docs.push(
      await payload.create({
        collection: slug,
        data: { title: `create-${index}` },
        overrideAccess: true,
      }),
    );
    createSamples.push(performance.now() - start);
  }
  const createQueries = queryCounts.create ?? 0;

  const readSamples = [];
  const typeIdReadSamples = [];
  const updateSamples = [];
  const relationshipUpdateSamples = [];
  const relationshipReadSamples = [];
  const draftCreateSamples = [];
  const queryDoc = docs[Math.floor(docs.length / 2)];
  const relationshipTargetID = seedTargetID ?? queryDoc.id;
  for (let index = 0; index < 80; index += 1) {
    const doc = docs[index % docs.length];
    let start = performance.now();
    activeQueryLabel = "native_id_lookup";
    await payload.findByID({ collection: slug, id: doc.id, depth: 0, overrideAccess: true });
    readSamples.push(performance.now() - start);

    if (strategy === "secondary") {
      start = performance.now();
      activeQueryLabel = "type_id_lookup";
      await payload.find({
        collection: slug,
        where: { type_id: { equals: queryDoc.type_id } },
        limit: 1,
        depth: 0,
        overrideAccess: true,
      });
      typeIdReadSamples.push(performance.now() - start);
    }

    start = performance.now();
    activeQueryLabel = "metadata_update";
    await payload.update({
      collection: slug,
      id: doc.id,
      data: { title: `update-${index}` },
      overrideAccess: true,
    });
    updateSamples.push(performance.now() - start);

    start = performance.now();
    activeQueryLabel = "relationship_update";
    await payload.update({
      collection: slug,
      id: doc.id,
      data: { related: relationshipTargetID },
      overrideAccess: true,
    });
    relationshipUpdateSamples.push(performance.now() - start);

    start = performance.now();
    activeQueryLabel = "relationship_resolution";
    await payload.findByID({
      collection: slug,
      id: doc.id,
      depth: 1,
      overrideAccess: true,
    });
    relationshipReadSamples.push(performance.now() - start);
  }

  for (let index = 0; index < 40; index += 1) {
    const start = performance.now();
    activeQueryLabel = "draft_create";
    await payload.create({
      collection: slug,
      data: { title: `draft-create-${index}` },
      draft: true,
      overrideAccess: true,
    });
    draftCreateSamples.push(performance.now() - start);
  }

  activeQueryLabel = "query_plan";
  const pool = payload.db.pool;
  const explain =
    strategy === "secondary"
      ? await pool.query(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT id FROM "${schema}"."benchmark_items" WHERE type_id = $1`,
          [queryDoc.type_id],
        )
      : undefined;
  const parentIdentityExplain =
    strategy === "secondary"
      ? await pool.query(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT type_id FROM "${schema}"."benchmark_items" WHERE id = $1`,
          [queryDoc.id],
        )
      : undefined;

  const concurrentSamples = [];
  for (let round = 0; round < 8; round += 1) {
    const start = performance.now();
    activeQueryLabel = "concurrent_create";
    await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        payload.create({
          collection: slug,
          data: { title: `concurrent-${round}-${index}` },
          overrideAccess: true,
        }),
      ),
    );
    concurrentSamples.push(performance.now() - start);
  }

  const concurrentUpdateSamples = [];
  for (let round = 0; round < 8; round += 1) {
    const start = performance.now();
    activeQueryLabel = "concurrent_update";
    await Promise.all(
      docs.slice(round * 5, round * 5 + 5).map((doc, index) =>
        payload.update({
          collection: slug,
          id: doc.id,
          data: { title: `concurrent-update-${round}-${index}` },
          overrideAccess: true,
        }),
      ),
    );
    concurrentUpdateSamples.push(performance.now() - start);
  }
  activeQueryLabel = undefined;
  countQueries = false;

  const indexState = await pool.query(
    `SELECT pg_indexes_size($1::regclass)::bigint AS index_size_bytes,
            pg_total_relation_size($1::regclass)::bigint AS total_relation_size_bytes,
            pg_size_pretty(pg_indexes_size($1::regclass)) AS index_size`,
    [`"${schema}"."benchmark_items"`],
  );
  const serverVersion = await pool.query("SELECT current_setting('server_version') AS version");
  const rowCount = await pool.query(
    `SELECT count(*)::int AS count FROM "${schema}"."benchmark_items"`,
  );
  clearInterval(memorySampler);
  const finalMemory = process.memoryUsage();
  const processCPU = process.cpuUsage(cpuStart);
  await emitResult({
    strategy,
    environment: {
      bun: process.versions.bun,
      nodeCompatibility: process.versions.node,
      cpuCount: availableParallelism(),
      memoryGiB: Number((totalmem() / 1024 ** 3).toFixed(1)),
      freeMemoryBytes: freemem(),
      loadAverage: loadavg(),
      postgres: serverVersion.rows[0]?.version,
    },
    datasetRows: rowCount.rows[0]?.count,
    seededRows: datasetRows,
    seed_batch_size: seedBatchSize,
    schema_setup_ms: Number(setupMs.toFixed(2)),
    startup_validation_ms: Number(startupValidationMs.toFixed(2)),
    process_cpu_ms: Number(((processCPU.user + processCPU.system) / 1000).toFixed(2)),
    memory_peak_sampled_bytes: peakMemory,
    memory_after_workload_bytes: finalMemory,
    create: stats(createSamples),
    create_client_round_trips_total: createQueries,
    create_client_round_trips_per_document: Number(
      (createQueries / createSamples.length).toFixed(2),
    ),
    client_sql_statements_by_operation: queryCounts,
    native_id_lookup: stats(readSamples),
    type_id_lookup: typeIdReadSamples.length ? stats(typeIdReadSamples) : null,
    update: stats(updateSamples),
    relationship_update: stats(relationshipUpdateSamples),
    relationship_resolution: stats(relationshipReadSamples),
    draft_create: stats(draftCreateSamples),
    concurrent_5_creates_per_batch: stats(concurrentSamples),
    concurrent_5_updates_per_batch: stats(concurrentUpdateSamples),
    table_index_size: indexState.rows[0]?.index_size,
    index_size_bytes: Number(indexState.rows[0]?.index_size_bytes),
    total_relation_size_bytes: Number(indexState.rows[0]?.total_relation_size_bytes),
    type_id_query_plan: explain?.rows[0]?.["QUERY PLAN"]?.[0]?.Plan ?? null,
    version_parent_identity_query_plan:
      parentIdentityExplain?.rows[0]?.["QUERY PLAN"]?.[0]?.Plan ?? null,
    raw_samples_ms: {
      create: createSamples,
      native_id_lookup: readSamples,
      type_id_lookup: typeIdReadSamples,
      update: updateSamples,
      relationship_update: relationshipUpdateSamples,
      relationship_resolution: relationshipReadSamples,
      draft_create: draftCreateSamples,
      concurrent_5_creates_per_batch: concurrentSamples,
      concurrent_5_updates_per_batch: concurrentUpdateSamples,
    },
  });

  await payload.db.destroy?.();
  const cleanup = new Pool({ connectionString: databaseURL });
  await cleanup.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await cleanup.end();
}

if (datasetRows > 0) {
  const strategy = "secondary-backfill";
  const schema = `typeid_bench_backfill_${process.pid}`;
  const slug = "benchmark-items";
  const table = "benchmark_items";
  const versionsTable = "_benchmark_items_v";
  const config = await buildConfig({
    secret: "payload-typeid-benchmark-only",
    collections: [
      {
        slug,
        versions: { drafts: true, maxPerDoc: 5 },
        fields: [
          { name: "title", type: "text" },
          { name: "related", type: "relationship", relationTo: slug },
          { name: "type_id", type: "text" },
        ],
      },
    ],
    db: postgresAdapter({
      idType: "uuid",
      schemaName: schema,
      push: true,
      pool: { connectionString: databaseURL },
    }),
    typescript: { autoGenerate: false },
  });
  const payload = await getPayload({
    config,
    key: `bench-${strategy}-${process.pid}`,
  });
  const seedStart = performance.now();
  let seedTargetID;
  for (let start = 0; start < datasetRows; start += 20) {
    const batch = await Promise.all(
      Array.from({ length: Math.min(20, datasetRows - start) }, (_, offset) =>
        payload.create({
          collection: slug,
          data: {
            title: `inventory-${start + offset}`,
            ...(seedTargetID === undefined ? {} : { related: seedTargetID }),
          },
          overrideAccess: true,
        }),
      ),
    );
    seedTargetID = batch.at(-1)?.id ?? seedTargetID;
  }
  const seedMs = performance.now() - seedStart;
  const pool = new Pool({ connectionString: databaseURL });
  const cpuStart = process.cpuUsage();
  const backfillPeakMemory = process.memoryUsage();
  const backfillMemorySampler = setInterval(() => {
    const current = process.memoryUsage();
    for (const key of ["rss", "heapUsed", "external", "arrayBuffers"]) {
      backfillPeakMemory[key] = Math.max(backfillPeakMemory[key], current[key]);
    }
  }, 100);
  backfillMemorySampler.unref();
  queryCount = 0;
  countQueries = true;
  activeQueryLabel = "backfill";
  const backfillStart = performance.now();
  const results = await backfillSecondaryTypeIds({
    pool,
    config: {
      schema,
      batchSize: 250,
      collections: [{ slug, table, prefix: "benchmark", versionsTable }],
    },
  });
  const backfillMs = performance.now() - backfillStart;
  countQueries = false;
  activeQueryLabel = undefined;
  const backfillQueries = queryCount;
  clearInterval(backfillMemorySampler);
  const backfillFinalMemory = process.memoryUsage();
  const rowCount = await pool.query(`SELECT count(*)::int AS count FROM "${schema}"."${table}"`);
  const versionCount = await pool.query(
    `SELECT count(*)::int AS count FROM "${schema}"."${versionsTable}"`,
  );
  const serverVersion = await pool.query("SELECT current_setting('server_version') AS version");
  const cpu = process.cpuUsage(cpuStart);
  await emitResult({
    strategy,
    environment: {
      bun: process.versions.bun,
      nodeCompatibility: process.versions.node,
      cpuCount: availableParallelism(),
      memoryGiB: Number((totalmem() / 1024 ** 3).toFixed(1)),
      freeMemoryBytes: freemem(),
      loadAverage: loadavg(),
      postgres: serverVersion.rows[0]?.version,
    },
    seededRows: datasetRows,
    documentRows: rowCount.rows[0]?.count,
    versionRows: versionCount.rows[0]?.count,
    seed_ms: Number(seedMs.toFixed(2)),
    backfill_ms: Number(backfillMs.toFixed(2)),
    backfill_rows_per_second: Number((datasetRows / (backfillMs / 1000)).toFixed(2)),
    backfill_client_sql_statements: backfillQueries,
    process_cpu_ms: Number(((cpu.user + cpu.system) / 1000).toFixed(2)),
    memory_peak_sampled_bytes: backfillPeakMemory,
    memory_after_workload_bytes: backfillFinalMemory,
    backfill_results: results,
  });
  await pool.end();
  await payload.db.destroy?.();
  const cleanup = new Pool({ connectionString: databaseURL });
  await cleanup.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await cleanup.end();
}

Client.prototype.query = originalQuery;
