#!/usr/bin/env bash
set -euo pipefail

: "${DATABASE_URL:?Set DATABASE_URL to a disposable PostgreSQL database}"
: "${TYPEID_STRATEGY:?Set TYPEID_STRATEGY to primary or secondary}"
: "${PAYLOAD_SECRET:?Set a synthetic PAYLOAD_SECRET}"
node --input-type=module - "$DATABASE_URL" <<'NODE'
const url = new URL(process.argv[2]);
if (!new Set(["localhost", "127.0.0.1", "::1", "[::1]"]).has(url.hostname)) {
  throw new Error("Refusing migration acceptance: DATABASE_URL must use loopback PostgreSQL.");
}
const database = decodeURIComponent(url.pathname.slice(1));
if (!/^payload_typeid_migration_[a-z0-9_]+$/.test(database)) {
  throw new Error("Refusing migration acceptance: use a uniquely named disposable payload_typeid_migration_* database.");
}
NODE
if [[ "$TYPEID_STRATEGY" != primary && "$TYPEID_STRATEGY" != secondary ]]; then
  echo 'TYPEID_STRATEGY must be primary or secondary' >&2
  exit 2
fi
if [[ "$TYPEID_STRATEGY" == secondary ]]; then
  export TYPEID_NATIVE_ID_TYPE="${TYPEID_NATIVE_ID_TYPE:-serial}"
  if [[ "$TYPEID_NATIVE_ID_TYPE" != serial && "$TYPEID_NATIVE_ID_TYPE" != uuid ]]; then
    echo 'TYPEID_NATIVE_ID_TYPE must be serial or uuid' >&2
    exit 2
  fi
fi

export PAYLOAD_CONFIG_PATH="$PWD/payload.config.ts"
# Keep the adapter from applying development schema push before native migrations run.
export PAYLOAD_MIGRATING=true
count_migrations() {
  find migrations -maxdepth 1 -type f \( -name '*.ts' -o -name '*.js' \) \
    ! -name 'index.ts' ! -name 'index.js' -print | wc -l
}

./node_modules/.bin/payload migrate:create typeid-initial
initial_migrations="$(count_migrations)"
if ((initial_migrations == 0)); then
  echo 'Payload migrate:create did not produce migration artifacts' >&2
  exit 1
fi
./node_modules/.bin/payload migrate
node verify.mjs

export MIGRATION_ACCEPTANCE_EXTRA_FIELD=true
./node_modules/.bin/payload migrate:create unrelated-schema-change
subsequent_migrations="$(count_migrations)"
if ((subsequent_migrations <= initial_migrations)); then
  echo 'Subsequent Payload migrate:create did not produce a new migration artifact' >&2
  exit 1
fi
./node_modules/.bin/payload migrate
node verify.mjs

echo 'Native migration, restart verification, and subsequent schema migration passed.'
