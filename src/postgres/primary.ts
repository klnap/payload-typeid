import type { Payload } from "payload";
import {
  catalogRow,
  checkConstraintMatches,
  checkFunction,
  identifierPattern,
  isTextColumn,
  type PostgresPool,
  qualifier,
  readCheckConstraint,
  readTrigger,
  resolveSchema,
  resolveTableName,
  triggerMatches,
  type TypeIdTableGuard,
  withInstallationLock,
} from "./shared.js";

const prefixSafePattern = /^[a-z]([a-z_]{0,61}[a-z])?$/;

// Mirrors encodeUuid/decodeSuffix: a 128-bit value as 26 Base32 characters, most significant first.
function functionSpecs(q: (name: string) => string) {
  const specs = [
    {
      name: "payload_typeid_encode",
      args: "hex text",
      returns: "text",
      volatility: "i",
      attributes: "LANGUAGE plpgsql IMMUTABLE",
      body: `
DECLARE
  value numeric := 0;
  remainder integer;
  result text := '';
  alphabet text := '0123456789abcdefghjkmnpqrstvwxyz';
BEGIN
  FOR i IN 1..32 LOOP
    value := value * 16 + ('x' || substr(hex, i, 1))::bit(4)::int;
  END LOOP;
  FOR i IN 1..26 LOOP
    remainder := (value % 32)::integer;
    result := substr(alphabet, remainder + 1, 1) || result;
    value := (value - remainder) / 32;
  END LOOP;
  RETURN result;
END `,
    },
    // UUIDv7 as described by RFC 9562: 48-bit milliseconds, version 7, RFC variant, random bits.
    {
      name: "payload_typeid_uuid_v7_hex",
      args: "",
      returns: "text",
      volatility: "v",
      attributes: "LANGUAGE plpgsql VOLATILE",
      body: `
DECLARE
  millis bigint := floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint;
  random_hex text := replace(gen_random_uuid()::text, '-', '');
BEGIN
  RETURN lpad(to_hex(millis), 12, '0')
    || '7' || substr(random_hex, 14, 3)
    || to_hex((('x' || substr(random_hex, 17, 1))::bit(4)::int & 3) | 8)
    || substr(random_hex, 18, 15);
END `,
    },
    // Generates an ID when none is supplied, and rejects any change to an existing ID.
    {
      name: "payload_typeid_guard",
      args: "",
      returns: "trigger",
      volatility: "v",
      attributes: "LANGUAGE plpgsql",
      body: `
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id THEN
      RAISE EXCEPTION 'TypeID document IDs are immutable (table %)', TG_TABLE_NAME
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.id IS NULL THEN
    NEW.id := TG_ARGV[0] || '_' || ${q("payload_typeid_encode")}(${q("payload_typeid_uuid_v7_hex")}());
  END IF;
  RETURN NEW;
END `,
    },
  ];
  return specs.map((spec) => ({
    // to_regprocedure takes argument types only, not parameter names.
    signature: `${q(spec.name)}(${spec.args.replace(/^\w+ /, "")})`,
    body: spec.body,
    returns: spec.returns,
    volatility: spec.volatility,
    create: `CREATE OR REPLACE FUNCTION ${q(spec.name)}(${spec.args}) RETURNS ${spec.returns} ${spec.attributes} AS $$${spec.body}$$;`,
  }));
}

/**
 * Installs the database guards on the Postgres adapter. Other adapters get a warning instead:
 * the guards are SQL and cannot be applied to them.
 */
export async function installTypeIdDatabaseGuards(
  payload: Payload,
  guards: ReadonlyArray<TypeIdTableGuard>,
): Promise<void> {
  if (guards.length === 0) return;
  if (payload.db.name !== "postgres") {
    payload.logger.warn(
      `payload-typeid: database guards are only installed on PostgreSQL; the "${payload.db.name}" adapter keeps application-level rules only.`,
    );
    return;
  }

  const db = payload.db as unknown as {
    idType?: string;
    pool: PostgresPool;
    schemaName?: string;
    tableNameMap?: Map<string, string>;
  };
  if (db.idType !== "uuid") {
    throw new TypeError(
      'payload-typeid: PostgreSQL requires postgresAdapter({ idType: "uuid" }) when TypeID collections are enabled.',
    );
  }
  const q = qualifier(resolveSchema(db));
  const tables = guards.map(({ slug, prefix }) => ({
    slug,
    prefix,
    table: resolveTableName(db, slug),
  }));

  // Catalog reads and the planned DDL run under one lock, so a concurrent instance never plans
  // from a catalog that this one is about to change.
  await withInstallationLock(db.pool, "payload-typeid:primary-guard-installation", async (pool) => {
    for (const { slug, prefix, table } of tables) {
      if (!identifierPattern.test(table) || !prefixSafePattern.test(prefix)) {
        throw new TypeError(
          `payload-typeid: refusing to guard unsafe table "${table}" or prefix "${prefix}".`,
        );
      }
      const relation = await catalogRow(pool, "SELECT to_regclass($1)::text AS value", [q(table)]);
      if (!relation?.value) {
        throw new TypeError(
          `payload-typeid: no table "${table}" for collection "${slug}". Set the collection's dbName or rename it before enabling TypeIDs.`,
        );
      }

      const idColumn = await catalogRow(
        pool,
        `SELECT format_type(a.atttypid, a.atttypmod) AS value
           FROM pg_attribute a
          WHERE a.attrelid = to_regclass($1) AND a.attname = 'id'
            AND a.attnum > 0 AND NOT a.attisdropped`,
        [q(table)],
      );
      if (!isTextColumn(idColumn?.value)) {
        throw new TypeError(
          `payload-typeid: column "id" on table "${table}" for collection "${slug}" must be text or unbounded varchar; found ${String(idColumn?.value ?? "no column")}.`,
        );
      }
    }

    // Missing guards are installed during setup. Existing but altered guards fail closed so startup
    // never silently drops or replaces database objects that may contain operator changes.
    const statements: string[] = [];
    const specs = functionSpecs(q);
    const guardSignature = `${q("payload_typeid_guard")}()`;
    const guardFunction = specs.find(({ signature }) => signature === guardSignature);
    if (!guardFunction) throw new Error("payload-typeid: internal guard function is missing.");
    for (const spec of specs) await checkFunction(pool, spec, statements);

    for (const { prefix, table } of tables) {
      const constraint = `payload_typeid_${table}_id_check`;
      const trigger = `payload_typeid_${table}_guard`;
      const constraintState = await readCheckConstraint(pool, q(table), constraint, "id");
      const expectedConstraint = `CHECK (((id)::text ~ '^${prefix}_[0-7][0-9a-hjkmnp-tv-z]{25}$'::text))`;
      if (!constraintState) {
        statements.push(
          `ALTER TABLE ${q(table)} ADD CONSTRAINT "${constraint}" CHECK (id ~ '^${prefix}_[0-7][0-9a-hjkmnp-tv-z]{25}$');`,
        );
      } else if (!checkConstraintMatches(constraintState, expectedConstraint)) {
        throw new TypeError(
          `payload-typeid: constraint "${constraint}" on table "${table}" is invalid or does not match the required TypeID check. Repair it manually; startup will not replace existing constraints.`,
        );
      }

      const triggerState = await readTrigger(pool, q(table), trigger, guardFunction.signature);
      if (!triggerState) {
        statements.push(
          `CREATE TRIGGER "${trigger}" BEFORE INSERT OR UPDATE ON ${q(table)} FOR EACH ROW EXECUTE FUNCTION ${q("payload_typeid_guard")}('${prefix}');`,
        );
      } else if (
        !triggerMatches(triggerState, { type: 23, events: "INSERT OR UPDATE", args: [prefix] })
      ) {
        throw new TypeError(
          `payload-typeid: trigger "${trigger}" on table "${table}" is not active for ordinary writes or does not match the required guard (${String(triggerState.definition)}). Repair it manually; startup will not replace existing triggers.`,
        );
      }
    }

    if (statements.length > 0) {
      // A multi-statement query runs as one transaction: a failure leaves the previous guards in place.
      await pool.query(statements.join("\n"));
    }
  });
}
