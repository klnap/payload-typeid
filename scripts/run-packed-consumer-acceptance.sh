#!/usr/bin/env bash
set -euo pipefail

: "${CONSUMER_DIR:?Set CONSUMER_DIR to a freshly prepared packed-consumer directory}"
: "${DATABASE_URL:?Set DATABASE_URL to a disposable loopback PostgreSQL database}"
: "${PAYLOAD_SECRET:?Set a synthetic PAYLOAD_SECRET}"
: "${PLAYGROUND_ADMIN_EMAIL:?Set a synthetic PLAYGROUND_ADMIN_EMAIL}"
: "${PLAYGROUND_ADMIN_PASSWORD:?Set a synthetic PLAYGROUND_ADMIN_PASSWORD}"
: "${TYPEID_STRATEGY:?Set TYPEID_STRATEGY to primary or secondary}"
: "${PAYLOAD_ACCEPTANCE_MIGRATION:?Set this to the exact native migration name applied to this database}"

if [[ "$TYPEID_STRATEGY" != primary && "$TYPEID_STRATEGY" != secondary ]]; then
  echo 'TYPEID_STRATEGY must be primary or secondary' >&2
  exit 2
fi

if [[ ! -x "$CONSUMER_DIR/node_modules/.bin/next" ]]; then
  echo 'Install the isolated consumer dependencies before running acceptance.' >&2
  exit 2
fi

node --input-type=module - "$DATABASE_URL" <<'NODE'
const url = new URL(process.argv[2]);
if (!new Set(["localhost", "127.0.0.1", "::1", "[::1]"]).has(url.hostname)) {
  throw new Error("Refusing acceptance run: DATABASE_URL must use loopback PostgreSQL.");
}
const database = decodeURIComponent(url.pathname.slice(1));
if (!/^payload_typeid_acceptance_[a-z0-9_]+$/.test(database)) {
  throw new Error("Refusing acceptance run: use a uniquely named disposable payload_typeid_acceptance_* database.");
}
NODE

port="${TYPEID_PORT:-4300}"
if ! [[ "$port" =~ ^[0-9]+$ ]] || ((port < 1024 || port > 65535)); then
  echo 'TYPEID_PORT must be an integer from 1024 through 65535.' >&2
  exit 2
fi

consumer_dir="$(cd "$CONSUMER_DIR" && pwd)"
temporary_dir="$(mktemp -d "${TMPDIR:-/tmp}/payload-typeid-acceptance.XXXXXX")"
server_pid=''
cleanup() {
  if [[ -n "$server_pid" ]]; then
    kill "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
  fi
  rm -rf -- "$temporary_dir"
}
trap cleanup EXIT INT TERM

cd "$consumer_dir"
resolved_package="$(node --input-type=module -e 'import { fileURLToPath } from "node:url"; console.log(fileURLToPath(import.meta.resolve("@klnap/payload-typeid")))')"
case "$resolved_package" in
  "$consumer_dir"/node_modules/@klnap/payload-typeid/*) ;;
  *) echo "Package did not resolve from the isolated installation: $resolved_package" >&2; exit 1 ;;
esac
node --input-type=module - "$resolved_package" <<'NODE'
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
const entry = resolve(process.argv[2]);
const packageRoot = resolve(dirname(entry), "..");
const manifest = JSON.parse(await readFile(resolve(packageRoot, "package.json"), "utf8"));
assert.equal(manifest.name, "@klnap/payload-typeid");
assert.equal(manifest.version, "0.3.11");
assert.deepEqual(manifest.dependencies ?? {}, {}, "the packed package must have zero runtime dependencies");
NODE

export DATABASE_URL PAYLOAD_SECRET PLAYGROUND_ADMIN_EMAIL PLAYGROUND_ADMIN_PASSWORD
export TYPEID_STRATEGY TYPEID_PORT="$port"
export PAYLOAD_CONFIG_PATH="$consumer_dir/src/payload.config.ts"
unset TYPEID_SECONDARY_PREPARE PAYLOAD_DB_PUSH PAYLOAD_FORCE_DRIZZLE_PUSH
export ACCEPTANCE_BASE_URL="http://127.0.0.1:$port"
export ACCEPTANCE_STATE_FILE="$temporary_dir/admin-target.json"

PAYLOAD_ACCEPTANCE_MIGRATION="$PAYLOAD_ACCEPTANCE_MIGRATION" bun run verify:migrations
bun run seed
bun run types
bun run importmap
bun run acceptance:browser-install
bun run build
node "$consumer_dir/node_modules/next/dist/bin/next" start --hostname 127.0.0.1 --port "$port" \
  >"$temporary_dir/server.log" 2>&1 &
server_pid=$!

ready=0
for _ in $(seq 1 120); do
  if node --input-type=module -e 'fetch(process.argv[1]).then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))' "$ACCEPTANCE_BASE_URL/admin/login"; then
    ready=1
    break
  fi
  if ! kill -0 "$server_pid" 2>/dev/null; then
    echo 'Production Payload server exited before becoming ready; its temporary log was not printed.' >&2
    exit 1
  fi
  sleep 1
done
if ((ready == 0)); then
  echo 'Production Payload server did not become ready within 120 seconds; its temporary log was not printed.' >&2
  exit 1
fi

node scripts/acceptance-api.mjs
node scripts/acceptance-admin.mjs
echo "Packed production acceptance passed for $TYPEID_STRATEGY using $resolved_package."
