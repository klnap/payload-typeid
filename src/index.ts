import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { randomBytes } from "node:crypto";
import {
  APIError,
  type CollectionConfig,
  type Config,
  type Field,
  flattenAllFields,
  type Payload,
  formatLabels,
  type Plugin,
} from "payload";

interface TypeIdTableGuard {
  slug: string;
  prefix: string;
  versioned?: boolean;
}

const identifierPattern = /^[a-z_][a-z0-9_]*$/;
const prefixSafePattern = /^[a-z]([a-z_]{0,61}[a-z])?$/;
const adaptersWithSecondarySchemaHooks = new WeakSet<object>();

// Payload's Postgres table name for a collection slug: camelCase and hyphens become underscores.
function tableNameForSlug(slug: string): string {
  return slug
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z\d])([A-Z])/g, "$1_$2")
    .replace(/[-\s]+/g, "_")
    .toLowerCase();
}

// Objects are qualified with the adapter's schema; without one they stay unqualified, like Payload's tables.
function qualifier(schema: string | undefined): (name: string) => string {
  return (name) => (schema ? `"${schema}"."${name}"` : `"${name}"`);
}

function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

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

type PostgresPool = {
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
  connect?: () => Promise<PostgresConnection>;
};

type PostgresConnection = {
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
  release(): void;
};

async function catalogRow(pool: PostgresPool, sql: string, values: unknown[]) {
  const { rows } = await pool.query(sql, values);
  return rows[0];
}

/**
 * Installs the database guards on the Postgres adapter. Other adapters get a warning instead:
 * the guards are SQL and cannot be applied to them.
 */
async function installTypeIdDatabaseGuards(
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
  const schema = db.schemaName;
  if (schema !== undefined && !identifierPattern.test(schema)) {
    throw new TypeError(`payload-typeid: unsupported PostgreSQL schema name "${schema}".`);
  }
  const q = qualifier(schema);
  const pool = db.pool;

  const tables = guards.map(({ slug, prefix }) => {
    const defaultName = tableNameForSlug(slug);
    return { slug, prefix, table: db.tableNameMap?.get(defaultName) ?? defaultName };
  });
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
    if (idColumn?.value !== "character varying" && idColumn?.value !== "text") {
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
  for (const spec of specs) {
    const current = await catalogRow(
      pool,
      `SELECT p.prosrc AS body, l.lanname AS language, p.provolatile AS volatility,
              p.prorettype::regtype::text AS returns, p.prosecdef AS security_definer,
              p.proconfig AS configuration
         FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
        WHERE p.oid = to_regprocedure($1)`,
      [spec.signature],
    );
    if (!current) {
      statements.push(spec.create);
      continue;
    }
    const mismatches = [
      current.body !== spec.body && "body",
      current.language !== "plpgsql" && "language",
      current.volatility !== spec.volatility && "volatility",
      current.returns !== spec.returns && "return type",
      current.security_definer !== false && "security mode",
      current.configuration !== null && "function configuration",
    ].filter((value): value is string => Boolean(value));
    if (mismatches.length > 0) {
      throw new TypeError(
        `payload-typeid: function ${spec.signature} differs in ${mismatches.join(", ")}. Repair it manually; startup will not replace existing functions.`,
      );
    }
  }

  for (const { prefix, table } of tables) {
    const constraint = `payload_typeid_${table}_id_check`;
    const trigger = `payload_typeid_${table}_guard`;
    const constraintState = await catalogRow(
      pool,
      `SELECT pg_get_constraintdef(c.oid) AS definition, c.contype AS type,
              c.convalidated AS validated, c.conkey = ARRAY[a.attnum]::smallint[] AS checks_id_only
         FROM pg_constraint c
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attname = 'id'
                            AND a.attnum > 0 AND NOT a.attisdropped
        WHERE c.conrelid = to_regclass($1) AND c.conname = $2`,
      [q(table), constraint],
    );
    const expectedConstraint = `CHECK (((id)::text ~ '^${prefix}_[0-7][0-9a-hjkmnp-tv-z]{25}$'::text))`;
    if (!constraintState) {
      statements.push(
        `ALTER TABLE ${q(table)} ADD CONSTRAINT "${constraint}" CHECK (id ~ '^${prefix}_[0-7][0-9a-hjkmnp-tv-z]{25}$');`,
      );
    } else if (
      constraintState.type !== "c" ||
      constraintState.validated !== true ||
      constraintState.checks_id_only !== true ||
      constraintState.definition !== expectedConstraint
    ) {
      throw new TypeError(
        `payload-typeid: constraint "${constraint}" on table "${table}" is invalid or does not match the required TypeID check. Repair it manually; startup will not replace existing constraints.`,
      );
    }

    const triggerState = await catalogRow(
      pool,
      `SELECT pg_get_triggerdef(t.oid) AS definition, t.tgenabled AS enabled,
              t.tgtype::integer AS trigger_type, t.tgnargs::integer AS argument_count,
              encode(t.tgargs, 'hex') AS arguments,
              t.tgfoid = to_regprocedure($3) AS function_matches,
              cardinality(t.tgattr) = 0 AS all_columns, t.tgqual IS NULL AS no_condition
         FROM pg_trigger t
        WHERE t.tgrelid = to_regclass($1) AND t.tgname = $2 AND NOT t.tgisinternal`,
      [q(table), trigger, guardFunction.signature],
    );

    if (!triggerState) {
      statements.push(
        `CREATE TRIGGER "${trigger}" BEFORE INSERT OR UPDATE ON ${q(table)} FOR EACH ROW EXECUTE FUNCTION ${q("payload_typeid_guard")}('${prefix}');`,
      );
      continue;
    }

    const triggerDefinition = String(triggerState.definition);
    const expectedArguments = Buffer.from(`${prefix}\0`).toString("hex");
    const triggerIsActive = triggerState.enabled === "O" || triggerState.enabled === "A";
    const triggerIsCorrect =
      triggerIsActive &&
      Number(triggerState.trigger_type) === 23 &&
      Number(triggerState.argument_count) === 1 &&
      triggerState.arguments === expectedArguments &&
      triggerState.function_matches === true &&
      triggerState.all_columns === true &&
      triggerState.no_condition === true &&
      triggerDefinition.includes("BEFORE INSERT OR UPDATE") &&
      triggerDefinition.includes("FOR EACH ROW");
    if (!triggerIsCorrect) {
      throw new TypeError(
        `payload-typeid: trigger "${trigger}" on table "${table}" is not active for ordinary writes or does not match the required guard (${triggerDefinition}). Repair it manually; startup will not replace existing triggers.`,
      );
    }
  }

  if (statements.length > 0) {
    // A multi-statement query runs as one transaction: a failure leaves the previous guards in place.
    await pool.query(statements.join("\n"));
  }
}

async function validateSecondaryTypeIdSchema(
  payload: Payload,
  guards: ReadonlyArray<TypeIdTableGuard>,
  queryPool?: Pick<PostgresPool, "query">,
): Promise<
  | Array<
      TypeIdTableGuard & {
        table: string;
        tableSchema: string;
        versionTable?: string;
      }
    >
  | undefined
> {
  if (guards.length === 0) return [];
  if (payload.db.name !== "postgres") {
    payload.logger.warn(
      `payload-typeid: secondary database guards are only installed on PostgreSQL; the "${payload.db.name}" adapter relies on Payload field validation and hooks.`,
    );
    return undefined;
  }

  const db = payload.db as unknown as {
    pool: PostgresPool;
    schemaName?: string;
    versionsSuffix?: string;
    tableNameMap?: Map<string, string>;
  };
  const schema = db.schemaName;
  if (schema !== undefined && !identifierPattern.test(schema)) {
    throw new TypeError(`payload-typeid: unsupported PostgreSQL schema name "${schema}".`);
  }
  const q = qualifier(schema);
  const pool = queryPool ?? db.pool;

  const resolved: Array<
    TypeIdTableGuard & {
      table: string;
      tableSchema: string;
      versionTable?: string;
    }
  > = [];
  for (const { slug, prefix, versioned } of guards) {
    const defaultName = tableNameForSlug(slug);
    const table = db.tableNameMap?.get(defaultName) ?? defaultName;
    if (!identifierPattern.test(table)) {
      throw new TypeError(`payload-typeid: refusing to validate unsafe table "${table}".`);
    }
    const state = await catalogRow(
      pool,
      `SELECT format_type(a.atttypid, a.atttypmod) AS column_type, a.attnotnull AS required,
              n.nspname AS table_schema,
              EXISTS (
                SELECT 1 FROM pg_index i
                 WHERE i.indrelid = a.attrelid AND i.indisunique AND i.indisvalid AND i.indisready
                   AND i.indpred IS NULL AND i.indexprs IS NULL AND i.indnkeyatts = 1
                   AND i.indnatts = 1 AND i.indkey[0] = a.attnum
              ) AS unique
         FROM pg_attribute a
         JOIN pg_class r ON r.oid = a.attrelid
         JOIN pg_namespace n ON n.oid = r.relnamespace
        WHERE a.attrelid = to_regclass($1) AND a.attname = 'type_id'
          AND a.attnum > 0 AND NOT a.attisdropped`,
      [q(table)],
    );
    if (!state) {
      throw new TypeError(
        `payload-typeid: secondary strategy needs column "type_id" on table "${table}" for collection "${slug}". Add the field through a Payload migration and backfill existing documents before enabling the plugin.`,
      );
    }
    if (
      (state.column_type !== "character varying" && state.column_type !== "text") ||
      state.required !== true ||
      state.unique !== true
    ) {
      throw new TypeError(
        `payload-typeid: secondary column "type_id" on table "${table}" for collection "${slug}" must be text or unbounded varchar, NOT NULL, and uniquely indexed (schema ${String(state.table_schema)}, found type ${String(state.column_type)}, NOT NULL ${String(state.required)}, unique ${String(state.unique)}). Complete the adoption migration before enabling the plugin.`,
      );
    }

    let versionTable: string | undefined;
    if (versioned) {
      const versionsSuffix = db.versionsSuffix ?? "_v";
      const defaultVersionTableName = `_${defaultName}${versionsSuffix}`;
      const versionTableName = `_${table}${versionsSuffix}`;
      versionTable =
        db.tableNameMap?.get(defaultVersionTableName) ??
        db.tableNameMap?.get(versionTableName) ??
        versionTableName;
      const versionColumn = await catalogRow(
        pool,
        `SELECT format_type(a.atttypid, a.atttypmod) AS column_type, a.attnotnull AS required,
                n.nspname AS table_schema
           FROM pg_attribute a
           JOIN pg_class r ON r.oid = a.attrelid
           JOIN pg_namespace n ON n.oid = r.relnamespace
          WHERE a.attrelid = to_regclass($1) AND a.attname = 'version_type_id'
            AND a.attnum > 0 AND NOT a.attisdropped`,
        [q(versionTable)],
      );
      if (
        !versionColumn ||
        (versionColumn.column_type !== "character varying" && versionColumn.column_type !== "text")
      ) {
        throw new TypeError(
          `payload-typeid: versioned collection "${slug}" needs a text or unbounded varchar "version_type_id" column on table "${versionTable}" in schema ${String(versionColumn?.table_schema ?? schema ?? "search_path")}. Apply the Payload version-field migration before enabling the secondary strategy.`,
        );
      }
      if (versionColumn.required !== true) {
        throw new TypeError(
          `payload-typeid: versioned collection "${slug}" needs a NOT NULL "version_type_id" column on table "${versionTable}". Backfill version identities and apply the final Payload migration before enabling the secondary strategy.`,
        );
      }
    }
    resolved.push({
      slug,
      prefix,
      versioned,
      table,
      tableSchema: String(state.table_schema),
      versionTable,
    });
  }
  return resolved;
}

function secondaryGuardFunctionSpec(q: (name: string) => string) {
  const name = "payload_typeid_secondary_guard";
  const body = `
DECLARE
  parent_identity text;
BEGIN
  IF TG_OP = 'UPDATE'
     AND (to_jsonb(NEW) -> TG_ARGV[0]) IS DISTINCT FROM (to_jsonb(OLD) -> TG_ARGV[0]) THEN
    RAISE EXCEPTION 'Secondary TypeID values are immutable (table %, column %)', TG_TABLE_NAME, TG_ARGV[0]
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_NARGS = 3 THEN
    IF NEW.parent_id IS NULL THEN
      RAISE EXCEPTION 'Version TypeID must reference a parent document (table %)', TG_TABLE_NAME
        USING ERRCODE = 'check_violation';
    END IF;
    EXECUTE format('SELECT type_id FROM %I.%I WHERE id = $1', TG_ARGV[1], TG_ARGV[2])
      INTO parent_identity USING NEW.parent_id;
    IF parent_identity IS NULL OR (to_jsonb(NEW) -> TG_ARGV[0]) IS DISTINCT FROM to_jsonb(parent_identity) THEN
      RAISE EXCEPTION 'Version TypeID must match its parent document (table %)', TG_TABLE_NAME
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END `;
  return {
    name,
    signature: `${q(name)}()`,
    body,
    create: `CREATE FUNCTION ${q(name)}() RETURNS trigger LANGUAGE plpgsql AS $$${body}$$;`,
  };
}

function secondaryGuardObjectName(table: string, suffix: string): string {
  const digest = createHash("sha256").update(table).digest("hex").slice(0, 16);
  return `payload_typeid_secondary_${digest}_${suffix}`;
}

async function installSecondaryTypeIdDatabaseGuards(
  payload: Payload,
  guards: ReadonlyArray<TypeIdTableGuard>,
): Promise<void> {
  if (guards.length === 0) return;
  if (payload.db.name !== "postgres") {
    await validateSecondaryTypeIdSchema(payload, guards);
    return;
  }

  const db = payload.db as unknown as {
    pool: PostgresPool;
    schemaName?: string;
  };
  const connection = await db.pool.connect?.();
  if (!connection) {
    throw new TypeError(
      "payload-typeid: PostgreSQL adapter pool must support checked-out connections.",
    );
  }
  const lockKey = "payload-typeid:secondary-guard-installation";
  let locked = false;
  try {
    await connection.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [lockKey]);
    locked = true;
    const tables = await validateSecondaryTypeIdSchema(payload, guards, connection);
    if (!tables || tables.length === 0) return;

    const schema = db.schemaName;
    const q = qualifier(schema);
    const pool = connection;
    const statements: string[] = [];
    const spec = secondaryGuardFunctionSpec(q);
    const functionState = await catalogRow(
      pool,
      `SELECT p.prosrc AS body, l.lanname AS language, p.provolatile AS volatility,
            p.prorettype::regtype::text AS returns, p.prosecdef AS security_definer,
            p.proconfig AS configuration
       FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
      WHERE p.oid = to_regprocedure($1)`,
      [spec.signature],
    );
    if (!functionState) statements.push(spec.create);
    else {
      const mismatches = [
        functionState.body !== spec.body && "body",
        functionState.language !== "plpgsql" && "language",
        functionState.volatility !== "v" && "volatility",
        functionState.returns !== "trigger" && "return type",
        functionState.security_definer !== false && "security mode",
        functionState.configuration !== null && "function configuration",
      ].filter((value): value is string => Boolean(value));
      if (mismatches.length > 0) {
        throw new TypeError(
          `payload-typeid: function ${spec.signature} differs in ${mismatches.join(", ")}. Repair it manually; startup will not replace existing functions.`,
        );
      }
    }

    for (const { slug, prefix, table, tableSchema, versionTable } of tables) {
      const targets: Array<{
        table: string;
        column: string;
        requireValue: boolean;
        parentTable?: string;
        parentSchema?: string;
        constraintSuffix: string;
        triggerSuffix: string;
      }> = [
        {
          table,
          column: "type_id",
          requireValue: false,
          parentTable: undefined,
          parentSchema: undefined,
          constraintSuffix: "check",
          triggerSuffix: "immutable",
        },
        ...(versionTable
          ? [
              {
                table: versionTable,
                column: "version_type_id",
                requireValue: true,
                parentTable: table,
                parentSchema: tableSchema,
                constraintSuffix: "version_check",
                triggerSuffix: "version_immutable",
              },
            ]
          : []),
      ];
      for (const target of targets) {
        const { column } = target;
        const constraint = secondaryGuardObjectName(table, target.constraintSuffix);
        const trigger = secondaryGuardObjectName(table, target.triggerSuffix);
        const constraintState = await catalogRow(
          pool,
          `SELECT pg_get_constraintdef(c.oid) AS definition, c.contype AS type,
                c.convalidated AS validated, c.conkey = ARRAY[a.attnum]::smallint[] AS checks_column
           FROM pg_constraint c
           JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attname = $3
                              AND a.attnum > 0 AND NOT a.attisdropped
          WHERE c.conrelid = to_regclass($1) AND c.conname = $2`,
          [q(target.table), constraint, column],
        );
        const typeIdExpression = `${column} ~ '^${prefix}_[0-7][0-9a-hjkmnp-tv-z]{25}$'`;
        const expectedConstraint = target.requireValue
          ? `CHECK (((${column} IS NOT NULL) AND (${typeIdExpression}::text)))`
          : `CHECK ((${typeIdExpression}::text))`;
        if (!constraintState) {
          statements.push(
            `ALTER TABLE ${q(target.table)} ADD CONSTRAINT "${constraint}" CHECK (${target.requireValue ? `${column} IS NOT NULL AND (${typeIdExpression})` : typeIdExpression});`,
          );
        } else if (
          constraintState.type !== "c" ||
          constraintState.validated !== true ||
          constraintState.checks_column !== true ||
          String(constraintState.definition).replaceAll(`(${column})::text`, column) !==
            expectedConstraint
        ) {
          throw new TypeError(
            `payload-typeid: constraint "${constraint}" on table "${target.table}" for collection "${slug}" is invalid or does not match the required TypeID prefix and format check (found ${String(constraintState.definition)}). Repair it manually; startup will not replace existing constraints.`,
          );
        }

        const triggerState = await catalogRow(
          pool,
          `SELECT pg_get_triggerdef(t.oid) AS definition, t.tgenabled AS enabled,
                t.tgtype::integer AS trigger_type, t.tgnargs::integer AS argument_count,
                encode(t.tgargs, 'hex') AS arguments,
                t.tgfoid = to_regprocedure($3) AS function_matches,
                cardinality(t.tgattr) = 0 AS all_columns, t.tgqual IS NULL AS no_condition
           FROM pg_trigger t
          WHERE t.tgrelid = to_regclass($1) AND t.tgname = $2 AND NOT t.tgisinternal`,
          [q(target.table), trigger, spec.signature],
        );
        const triggerArguments = [
          column,
          ...(target.parentSchema && target.parentTable
            ? [target.parentSchema, target.parentTable]
            : []),
        ];
        const triggerEvents = target.parentTable ? "INSERT OR UPDATE" : "UPDATE";
        if (!triggerState) {
          statements.push(
            `CREATE TRIGGER "${trigger}" BEFORE ${triggerEvents} ON ${q(target.table)} FOR EACH ROW EXECUTE FUNCTION ${q(spec.name)}(${triggerArguments.map(quoteLiteral).join(", ")});`,
          );
          continue;
        }
        const expectedArguments = Buffer.from(`${triggerArguments.join("\0")}\0`).toString("hex");
        const triggerDefinition = String(triggerState.definition);
        const active = triggerState.enabled === "O" || triggerState.enabled === "A";
        const correct =
          active &&
          Number(triggerState.trigger_type) === (target.parentTable ? 23 : 19) &&
          Number(triggerState.argument_count) === triggerArguments.length &&
          triggerState.arguments === expectedArguments &&
          triggerState.function_matches === true &&
          triggerState.all_columns === true &&
          triggerState.no_condition === true &&
          triggerDefinition.includes(`BEFORE ${triggerEvents}`) &&
          triggerDefinition.includes("FOR EACH ROW");
        if (!correct) {
          throw new TypeError(
            `payload-typeid: trigger "${trigger}" on table "${target.table}" is not active for ordinary updates or does not match the required immutable TypeID guard (${triggerDefinition}). Repair it manually; startup will not replace existing triggers.`,
          );
        }
      }
    }

    if (statements.length > 0) {
      // PostgreSQL executes this multi-command query transactionally; a failed constraint leaves no partial guards.
      await pool.query(statements.join("\n"));
    }
  } finally {
    try {
      if (locked) {
        await connection.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [lockKey]);
      }
    } finally {
      connection.release();
    }
  }
}

export type TypeID<Prefix extends string = string> = string extends Prefix
  ? string
  : Prefix extends ""
    ? string
    : `${Prefix}_${string}`;

export type TypeIdStrategy = "primary" | "secondary";

export interface TypeIdOptions {
  strategy?: TypeIdStrategy;
  collections?: Record<string, boolean | string>;
}

interface ParsedTypeID<Prefix extends string = string> {
  prefix: Prefix;
  uuid: string;
}

const prefixPattern = /^([a-z]([a-z_]{0,61}[a-z])?)?$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const typeIdAlphabet = "0123456789abcdefghjkmnpqrstvwxyz";
const maxUuid = (1n << 128n) - 1n;

function validatePrefix(prefix: string): void {
  if (typeof prefix !== "string" || !prefixPattern.test(prefix)) {
    throw new TypeError(
      `Invalid TypeID prefix "${prefix}". Prefixes must be empty or 1–63 lowercase ASCII letters and underscores, starting and ending with a letter.`,
    );
  }
}

function uuidFromBytes(bytes: Uint8Array): string {
  const hex = Buffer.from(bytes).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function encodeUuid(uuid: string): string {
  let value = BigInt(`0x${uuid.replaceAll("-", "")}`);
  let suffix = "";
  for (let index = 0; index < 26; index += 1) {
    suffix = typeIdAlphabet[Number(value & 31n)] + suffix;
    value >>= 5n;
  }
  return suffix;
}

function decodeSuffix(suffix: string): string {
  let value = 0n;
  for (const character of suffix) {
    const digit = typeIdAlphabet.indexOf(character);
    if (digit === -1)
      throw new TypeError("Suffix contains a character outside the TypeID alphabet.");
    value = (value << 5n) | BigInt(digit);
  }
  if (value > maxUuid) throw new TypeError("Suffix exceeds the 128-bit UUID range.");
  return value.toString(16).padStart(32, "0");
}

export function fromUUID<const Prefix extends string>(
  prefix: Prefix,
  uuid: string,
): TypeID<Prefix> {
  validatePrefix(prefix);
  if (typeof uuid !== "string") {
    throw new TypeError("Invalid UUID. Expected a canonical 36-character UUID string.");
  }
  if (!uuidPattern.test(uuid)) {
    throw new TypeError(`Invalid UUID "${uuid}". Expected a canonical 36-character UUID.`);
  }
  return `${prefix ? `${prefix}_` : ""}${encodeUuid(uuid)}` as TypeID<Prefix>;
}

export function parseTypeId(value: unknown): ParsedTypeID<string>;
export function parseTypeId<const Prefix extends string>(
  value: unknown,
  expectedPrefix: Prefix,
): ParsedTypeID<Prefix>;
export function parseTypeId(value: unknown, expectedPrefix?: string): ParsedTypeID<string> {
  if (typeof value !== "string") throw new TypeError("TypeID must be a string.");
  if (expectedPrefix !== undefined) validatePrefix(expectedPrefix);
  const separator = value.lastIndexOf("_");
  const prefix = separator === -1 ? "" : value.slice(0, separator);
  const suffix = separator === -1 ? value : value.slice(separator + 1);
  let parsed: ParsedTypeID<string>;
  try {
    validatePrefix(prefix);
    if (separator !== -1 && prefix === "") {
      throw new TypeError("An empty prefix must not include a separator.");
    }
    if (suffix.length !== 26) throw new TypeError("Suffix must contain exactly 26 characters.");
    const hex = decodeSuffix(suffix);
    parsed = {
      prefix,
      uuid: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
    };
  } catch (error) {
    throw new TypeError(
      `Invalid TypeID "${value}": ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (expectedPrefix !== undefined && prefix !== expectedPrefix) {
    throw new TypeError(
      `TypeID prefix mismatch: expected "${expectedPrefix}", received "${prefix}".`,
    );
  }
  return parsed;
}

export function toUUID(value: string): string {
  return parseTypeId(value).uuid;
}

export function isTypeId(value: unknown): value is TypeID;
export function isTypeId<const Prefix extends string>(
  value: unknown,
  expectedPrefix: Prefix,
): value is TypeID<Prefix>;
export function isTypeId(value: unknown, expectedPrefix?: string): value is TypeID {
  if (typeof value !== "string") return false;
  try {
    const parsed = parseTypeId(value);
    return expectedPrefix === undefined || parsed.prefix === expectedPrefix;
  } catch {
    return false;
  }
}

export function generateTypeId<const Prefix extends string>(prefix: Prefix): TypeID<Prefix> {
  validatePrefix(prefix);
  const bytes = randomBytes(16);
  let timestamp = BigInt(Date.now());
  for (let index = 5; index >= 0; index -= 1) {
    bytes[index] = Number(timestamp & 0xffn);
    timestamp >>= 8n;
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return fromUUID(prefix, uuidFromBytes(bytes));
}

function deriveCollectionPrefix(slug: string): string {
  // Hyphens and underscores are word separators; Payload's formatLabels splits only on hyphens and whitespace.
  const singular = formatLabels(slug.replaceAll("_", "-")).singular;
  const words = singular.split(" ");
  // Acronyms such as "APIKeys" split into single letters, so they cannot be derived reliably.
  const derivable =
    singular !== "" &&
    words.every((word) => /^[A-Za-z]+$/.test(word)) &&
    !(words.length > 1 && words.some((word) => word.length === 1));
  if (!derivable) {
    throw new TypeError(
      `Collection "${slug}" cannot derive a TypeID prefix from its slug. Set custom.typeId or collections["${slug}"] to an explicit prefix string.`,
    );
  }
  return words.join("_").toLowerCase();
}

function createIDField(prefix: string): Field {
  return {
    name: "id",
    type: "text",
    // The primary key stays non-null in PostgreSQL. The optional Payload
    // field lets GraphQL omit a value that the plugin generates server-side.
    required: false,
    admin: { hidden: true, readOnly: true },
    access: {
      create: () => true,
      update: () => false,
    },
    hooks: {
      beforeChange: [
        ({ operation, originalDoc, value }) => {
          if (operation === "create") return value || generateTypeId(prefix);
          return originalDoc?.id ?? value;
        },
      ],
      beforeDuplicate: [() => generateTypeId(prefix)],
    },
  };
}

function createTypeIDField(prefix: string): Field {
  return {
    name: "type_id",
    label: "TypeID",
    type: "text",
    required: true,
    unique: true,
    localized: false,
    admin: {
      readOnly: true,
      condition: (_data, _siblingData, { operation }) => operation !== "create",
      description: "Automatically generated. This identifier cannot be changed.",
    },
    validate: (value: string | null | undefined) =>
      isTypeId(value, prefix) || `TypeID must be a valid identifier with prefix "${prefix}".`,
    hooks: {
      beforeChange: [
        ({ operation, originalDoc, req, value }) => {
          if (operation === "create") return value ?? generateTypeId(prefix);
          const existing = originalDoc?.type_id;
          if (req.context.isRestoringVersion) return existing ?? value ?? generateTypeId(prefix);
          if (existing !== undefined && value !== undefined && value !== existing) {
            throw new APIError(
              "TypeID values are immutable after document creation.",
              400,
              null,
              true,
            );
          }
          return existing ?? value ?? generateTypeId(prefix);
        },
      ],
      beforeDuplicate: [() => generateTypeId(prefix)],
    },
  };
}

function hasCollectionField(fields: Field[], name: string): boolean {
  return flattenAllFields({ fields }).some((field) => "name" in field && field.name === name);
}

function withIDOwnership(collection: CollectionConfig, prefix: string): CollectionConfig {
  const beforeOperation = collection.hooks?.beforeOperation ?? [];
  return {
    ...collection,
    // Payload stops custom ID discovery when it reaches structural fields.
    fields: [createIDField(prefix), ...collection.fields],
    hooks: {
      ...collection.hooks,
      beforeOperation: [
        ...beforeOperation,
        ({ operation, args }) => {
          if (operation === "create") {
            const createArgs = args as { customID?: unknown; data?: Record<string, unknown> };
            if (createArgs.customID !== undefined || createArgs.data?.id !== undefined) {
              throw new APIError(
                `Collection "${collection.slug}" owns its IDs; omit customID and data.id when creating documents.`,
                400,
                null,
                true,
              );
            }
          }
          if (operation === "update") {
            const updateArgs = args as { id?: unknown; data?: Record<string, unknown> };
            if (updateArgs.data?.id !== undefined) {
              if (updateArgs.data.id === updateArgs.id) {
                const data = { ...updateArgs.data };
                delete data.id;
                return { ...args, data };
              }
              throw new APIError(
                `Collection "${collection.slug}" IDs are immutable; omit data.id when updating documents.`,
                400,
                null,
                true,
              );
            }
          }
          return args;
        },
      ],
    },
  };
}

function withSecondaryIdentity(collection: CollectionConfig, prefix: string): CollectionConfig {
  const beforeOperation = collection.hooks?.beforeOperation ?? [];
  const beforeValidate = collection.hooks?.beforeValidate ?? [];
  return {
    ...collection,
    fields: [createTypeIDField(prefix), ...collection.fields],
    hooks: {
      ...collection.hooks,
      beforeOperation: [
        ...beforeOperation,
        ({ operation, args }) => {
          const operationArgs = args as {
            data?: Record<string, unknown>;
            duplicateFromID?: unknown;
            where?: unknown;
          };
          if (
            operation === "update" &&
            operationArgs.where !== undefined &&
            operationArgs.data &&
            Object.hasOwn(operationArgs.data, "type_id")
          ) {
            throw new APIError(
              `Collection "${collection.slug}" owns type_id; update-by-where cannot change it.`,
              400,
              null,
              true,
            );
          }
          if (
            operation === "create" &&
            operationArgs.data &&
            Object.hasOwn(operationArgs.data, "type_id")
          ) {
            if (operationArgs.duplicateFromID !== undefined) {
              const data = { ...operationArgs.data };
              delete data.type_id;
              return { ...args, data };
            }
            throw new APIError(
              `Collection "${collection.slug}" owns type_id; omit it when creating documents.`,
              400,
              null,
              true,
            );
          }
          return args;
        },
      ],
      beforeValidate: [
        ...beforeValidate,
        ({ data, operation, originalDoc, req }) => {
          const nextData = data ?? {};
          if (operation === "create") {
            if (nextData.type_id === undefined) nextData.type_id = generateTypeId(prefix);
            if (!isTypeId(nextData.type_id, prefix)) {
              throw new APIError(
                `Collection "${collection.slug}" requires a valid TypeID with prefix "${prefix}".`,
                400,
                null,
                true,
              );
            }
            return nextData;
          }

          // Payload Admin may resubmit a read-only field on update. Validate it
          // against originalDoc here, where the established identity is known.
          const current = originalDoc?.type_id;
          if (req.context.isRestoringVersion) {
            nextData.type_id = current ?? generateTypeId(prefix);
          } else if (current !== undefined) {
            if (nextData.type_id !== undefined && nextData.type_id !== current) {
              throw new APIError(
                "TypeID values are immutable after document creation.",
                400,
                null,
                true,
              );
            }
            nextData.type_id = current;
          } else if (nextData.type_id === undefined) {
            nextData.type_id = generateTypeId(prefix);
          }
          return nextData;
        },
      ],
    },
  };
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
    const database = config.db;
    const databaseInit = database?.init;
    const db =
      strategy === "secondary" && guards.length > 0 && databaseInit
        ? {
            ...database,
            init: (args: Parameters<typeof databaseInit>[0]) => {
              const adapter = databaseInit.call(database, args);
              if (
                strategy === "secondary" &&
                adapter.name === "postgres" &&
                !adaptersWithSecondarySchemaHooks.has(adapter)
              ) {
                adaptersWithSecondarySchemaHooks.add(adapter);
                // Payload suppresses NOT NULL for fields with conditional Admin visibility. Keep
                // type_id hidden on create while making the database schema reflect the required
                // identity contract. These are the adapter's public beforeSchemaInit and raw-table
                // schema extension points, so migrations and schema push see the same invariant.
                const postgres = adapter as unknown as {
                  beforeSchemaInit: Array<
                    (args: {
                      adapter: {
                        rawTables?: Record<
                          string,
                          { columns: Record<string, { notNull?: boolean }> }
                        >;
                        tableNameMap?: Map<string, string>;
                        versionsSuffix?: string;
                      };
                      schema: Record<string, unknown>;
                    }) => Record<string, unknown>
                  >;
                  afterSchemaInit: Array<
                    (args: {
                      adapter: {
                        rawTables?: Record<
                          string,
                          { columns: Record<string, { notNull?: boolean }> }
                        >;
                        tableNameMap?: Map<string, string>;
                        versionsSuffix?: string;
                      };
                      schema: {
                        tables: Record<string, Record<string, { notNull?: boolean }>>;
                      };
                    }) => Record<string, unknown>
                  >;
                };
                // Adapter options may be reused across initialization calls. Copy their hook arrays
                // before appending so consumer-owned configuration is not mutated and repeated init
                // calls register this plugin's hooks only once per adapter instance.
                postgres.beforeSchemaInit = [...postgres.beforeSchemaInit];
                postgres.afterSchemaInit = [...postgres.afterSchemaInit];
                postgres.beforeSchemaInit.push(({ adapter: schemaAdapter, schema }) => {
                  for (const { slug, versioned } of guards) {
                    const defaultTable = tableNameForSlug(slug);
                    const table = schemaAdapter.tableNameMap?.get(defaultTable) ?? defaultTable;
                    const documentColumn = schemaAdapter.rawTables?.[table]?.columns.type_id;
                    // Payload 3.1.x builds Drizzle tables directly and does not expose rawTables.
                    // Its public afterSchemaInit hook below applies the same invariant to the
                    // completed schema. Newer adapters expose rawTables before table generation.
                    if (!schemaAdapter.rawTables) continue;
                    if (!documentColumn) {
                      throw new TypeError(
                        `payload-typeid: cannot require secondary field "type_id" in the generated PostgreSQL schema for collection "${slug}" (table "${table}").`,
                      );
                    }
                    documentColumn.notNull = true;

                    if (versioned) {
                      const defaultVersionTable = `_${defaultTable}${schemaAdapter.versionsSuffix ?? "_v"}`;
                      const versionTable =
                        schemaAdapter.tableNameMap?.get(defaultVersionTable) ?? defaultVersionTable;
                      const versionColumn =
                        schemaAdapter.rawTables?.[versionTable]?.columns.version_type_id;
                      if (!versionColumn) {
                        throw new TypeError(
                          `payload-typeid: cannot require secondary field "version_type_id" in the generated PostgreSQL schema for versioned collection "${slug}" (table "${versionTable}").`,
                        );
                      }
                      versionColumn.notNull = true;
                    }
                  }
                  return schema;
                });
                postgres.afterSchemaInit.push(({ adapter: schemaAdapter, schema }) => {
                  if (schemaAdapter.rawTables) return schema;
                  for (const { slug, versioned } of guards) {
                    const defaultTable = tableNameForSlug(slug);
                    const table = schemaAdapter.tableNameMap?.get(defaultTable) ?? defaultTable;
                    const documentColumn = schema.tables[table]?.type_id;
                    if (!documentColumn) {
                      throw new TypeError(
                        `payload-typeid: cannot require secondary field "type_id" in the completed PostgreSQL schema for collection "${slug}" (table "${table}").`,
                      );
                    }
                    documentColumn.notNull = true;

                    if (versioned) {
                      const defaultVersionTable = `_${defaultTable}${schemaAdapter.versionsSuffix ?? "_v"}`;
                      const versionTable =
                        schemaAdapter.tableNameMap?.get(defaultVersionTable) ?? defaultVersionTable;
                      const versionColumn = schema.tables[versionTable]?.version_type_id;
                      if (!versionColumn) {
                        throw new TypeError(
                          `payload-typeid: cannot require secondary field "version_type_id" in the completed PostgreSQL schema for versioned collection "${slug}" (table "${versionTable}").`,
                        );
                      }
                      versionColumn.notNull = true;
                    }
                  }
                  return schema;
                });
              }
              return adapter;
            },
          }
        : database;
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
