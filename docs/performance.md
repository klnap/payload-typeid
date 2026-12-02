# Performance

## Measured local workload

The following snapshot compares Payload without this plugin (`Native`), the `primary` strategy, and the `secondary` strategy. It was measured on a WSL host with approximately 6.8 GiB of memory, Node.js 26.13.1, and PostgreSQL 17.6. A synthetic inventory of 1,000 or 10,000 documents was preloaded per strategy with one self-relationship and approximately one version row per document. Measurements were real Payload operations. The 10k table below reports medians in milliseconds; the parenthesized values are the recorded p95 samples (`n=30` per operation and strategy).

| Operation, 10k records  |        Native |       Primary |      Secondary |
| ----------------------- | ------------: | ------------: | -------------: |
| Create                  | 16.97 (54.12) | 14.88 (29.92) |  17.97 (42.76) |
| Update                  | 24.52 (40.27) | 24.54 (48.63) | 28.43 (111.03) |
| Native ID lookup        |   1.84 (2.70) |   2.08 (4.02) |    1.94 (3.77) |
| TypeID lookup           |             — |             — |    3.56 (8.52) |
| Relationship resolution |   3.77 (8.59) |   4.20 (9.32) |    4.00 (9.00) |

These are local observations from one run, not service-level expectations. At `n=30`, p95 is sensitive to individual slow samples and should be treated as descriptive. Secondary's update median and p95 were higher in this run (28.43 ms and 111.03 ms); because raw samples were not retained and there was one measurement run, this is an observation to consider in application profiling, not evidence of a repeatable regression. The measurements do not show that Primary accelerates Payload; small differences can reflect local run variance. Secondary adds a text field and a unique index and performs parent-identity checks for version rows.

At 1,000 records, recorded medians were: create 11.51/12.08/12.08 ms, update 16.26/16.08/18.03 ms, native ID lookup 1.47/1.69/1.44 ms, and relationship resolution 2.70/2.94/2.80 ms (Native/Primary/Secondary). Secondary TypeID lookup was 2.67 ms. Raw 1k samples were not retained.

### Query and storage observations at 10k

The TypeID equality query used an `Index Scan` on the unique `type_id` index. The version-parent check used an `Index Scan` on the parent primary key. Both server-side execution measurements were below 0.1 ms in that run; client-side times in the table include Payload and connection overhead.

The observed relation/table sizes were:

| Strategy  | Table bytes | Index bytes |
| --------- | ----------: | ----------: |
| Native    |   1,892,352 |   1,802,240 |
| Primary   |   2,359,296 |   2,465,792 |
| Secondary |   2,547,712 |   2,809,856 |

Secondary's additional unique index has a storage and write-maintenance cost. These sizes are from one schema and dataset; they are not general sizing factors.

Client-side query instrumentation recorded 9 round trips per create for all three variants; updates used 12 for Native, about 11.93 for Primary, and 12 for Secondary. Native ID lookup used 1, while secondary TypeID lookup and relationship population used 2. This count wraps the Node PostgreSQL client and does not include SQL statements executed inside PostgreSQL triggers.

### Backfill and memory

On the same PostgreSQL 17.6 environment, the secondary backfill assigned 10,000 rows in about 0.68 seconds (about 14,771 rows/second), using batches of 250 and 168 client SQL statements. Existing values were validated and preserved. This is one local run and should not be extrapolated linearly to larger production databases.

The benchmark process held three Payload adapters. After forced garbage collection, observed heap was 45.2 MiB after the 1k stage and 45.0 MiB after the 10k stage; it was 44.9 MiB after backfill. Peak sampled RSS was 258.5 MiB and peak heap was 76.4 MiB. This bounded observation showed no retained heap increase in that process; it is not a universal leak test or a per-strategy memory profile. RSS can include memory that the JavaScript heap has already released.

## Reproduce the checked-in benchmark

The checked-in harness runs a short smoke workload by default. Set `PAYLOAD_TYPEID_BENCH_DATASET_ROWS=1000` or `10000` to seed that many Payload documents for each strategy before sampling. The seeded collection has a self-relationship and draft/version support. Each strategy then warms with 12 creates and samples 80 creates, native lookups, metadata updates, relationship updates, and relationship resolutions; it also samples 40 draft creates and eight batches of five concurrent creates and updates. Secondary runs include TypeID lookup and `EXPLAIN ANALYZE` plans. The larger run also exercises the packaged backfill helper against a separate nullable-field schema. JSON output contains raw latency samples, per-operation client SQL counts, sampled process memory, process CPU time, startup timings, and index/table sizes. Client SQL counts do not include statements executed inside PostgreSQL triggers.

From the package root, after installing the locked development dependencies, run the small smoke workload with:

```sh
bun run build
env -u PAYLOAD_TYPEID_TEST_DATABASE_URL timeout 300s \
  bun scripts/with-ephemeral-postgres.mjs scripts/ephemeral-postgres.config.mjs -- \
  bun scripts/benchmark-strategies.mjs
```

The harness uses the PostgreSQL 16 image pinned in `scripts/ephemeral-postgres.config.mjs`, creates isolated schemas, and drops them after measurement. The ephemeral harness owns and removes its own container. Do not point it at an application or production database. To capture a 1k or 10k inventory run, create a new output path for each invocation; the script refuses to overwrite an existing raw-sample file:

```sh
mkdir -p /tmp/payload-typeid-benchmarks
PAYLOAD_TYPEID_BENCH_DATASET_ROWS=1000 \
  PAYLOAD_TYPEID_BENCH_RAW_FILE=/tmp/payload-typeid-benchmarks/1000-normal.jsonl \
  env -u PAYLOAD_TYPEID_TEST_DATABASE_URL timeout 900s \
  bun scripts/with-ephemeral-postgres.mjs scripts/ephemeral-postgres.config.mjs -- \
  bun scripts/benchmark-strategies.mjs
PAYLOAD_TYPEID_BENCH_DATASET_ROWS=1000 \
  PAYLOAD_TYPEID_BENCH_REVERSE_ORDER=true \
  PAYLOAD_TYPEID_BENCH_RAW_FILE=/tmp/payload-typeid-benchmarks/1000-reversed.jsonl \
  env -u PAYLOAD_TYPEID_TEST_DATABASE_URL timeout 900s \
  bun scripts/with-ephemeral-postgres.mjs scripts/ephemeral-postgres.config.mjs -- \
  bun scripts/benchmark-strategies.mjs
PAYLOAD_TYPEID_BENCH_DATASET_ROWS=10000 \
  PAYLOAD_TYPEID_BENCH_RAW_FILE=/tmp/payload-typeid-benchmarks/10000-normal.jsonl \
  env -u PAYLOAD_TYPEID_TEST_DATABASE_URL timeout 1800s \
  bun scripts/with-ephemeral-postgres.mjs scripts/ephemeral-postgres.config.mjs -- \
  bun scripts/benchmark-strategies.mjs
PAYLOAD_TYPEID_BENCH_DATASET_ROWS=10000 \
  PAYLOAD_TYPEID_BENCH_REVERSE_ORDER=true \
  PAYLOAD_TYPEID_BENCH_RAW_FILE=/tmp/payload-typeid-benchmarks/10000-reversed.jsonl \
  env -u PAYLOAD_TYPEID_TEST_DATABASE_URL timeout 1800s \
  bun scripts/with-ephemeral-postgres.mjs scripts/ephemeral-postgres.config.mjs -- \
  bun scripts/benchmark-strategies.mjs
```

Before a benchmark run, record `uptime`, `free -h`, `cat /proc/pressure/{cpu,memory,io}`, and `docker stats --no-stream`; do not run the benchmark under substantial competing CPU or I/O pressure. The historical 1k/10k figures above came from a separate one-run harness with 30 samples per operation and strategy. Its raw samples and exact seed command were not retained, so they cannot be reproduced exactly. The new commands create reproducible inventories and preserve their own raw samples, but their results must be measured and reported separately; the historical table is not evidence for the new harness.
