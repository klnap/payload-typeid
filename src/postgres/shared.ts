import { Buffer } from "node:buffer";

export interface TypeIdTableGuard {
  slug: string;
  prefix: string;
  versioned?: boolean;
}

export type PostgresQueryable = {
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
};

export type PostgresPool = PostgresQueryable & {
  connect?: () => Promise<PostgresQueryable & { release(destroy?: boolean): void }>;
};

export const identifierPattern = /^[a-z_][a-z0-9_]*$/;

// Payload's Postgres table name for a collection slug: camelCase and hyphens become underscores.
export function tableNameForSlug(slug: string): string {
  return slug
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z\d])([A-Z])/g, "$1_$2")
    .replace(/[-\s]+/g, "_")
    .toLowerCase();
}

type TableNames = { tableNameMap?: Map<string, string>; versionsSuffix?: string };

export function resolveTableName(db: TableNames, slug: string): string {
  const defaultName = tableNameForSlug(slug);
  return db.tableNameMap?.get(defaultName) ?? defaultName;
}

export function resolveVersionTableName(db: TableNames, slug: string): string {
  const defaultName = tableNameForSlug(slug);
  const suffix = db.versionsSuffix ?? "_v";
  const versionTableName = `_${resolveTableName(db, slug)}${suffix}`;
  return (
    db.tableNameMap?.get(`_${defaultName}${suffix}`) ??
    db.tableNameMap?.get(versionTableName) ??
    versionTableName
  );
}

// Objects are qualified with the adapter's schema; without one they stay unqualified, like Payload's tables.
export function qualifier(schema: string | undefined): (name: string) => string {
  return (name) => (schema ? `"${schema}"."${name}"` : `"${name}"`);
}

export function resolveSchema(db: { schemaName?: string }): string | undefined {
  const schema = db.schemaName;
  if (schema !== undefined && !identifierPattern.test(schema)) {
    throw new TypeError(`payload-typeid: unsupported PostgreSQL schema name "${schema}".`);
  }
  return schema;
}

export function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export const isTextColumn = (type: unknown) => type === "character varying" || type === "text";

export async function catalogRow(pool: PostgresQueryable, sql: string, values: unknown[]) {
  const { rows } = await pool.query(sql, values);
  return rows[0];
}

/**
 * Runs `work` in one transaction on a checked-out connection that holds a transaction-scoped
 * advisory lock. Concurrent instances therefore read the catalog and run DDL one at a time, and a
 * waiting instance sees the committed result of the previous one. The lock ends with the
 * transaction, so it never depends on a stable backend session (transaction-mode poolers).
 * Advisory locks need no privileges. A connection whose transaction state is unknown is destroyed.
 */
export async function withInstallationLock<T>(
  pool: PostgresPool,
  lockKey: string,
  work: (connection: PostgresQueryable) => Promise<T>,
): Promise<T> {
  const connection = await pool.connect?.();
  if (!connection) {
    throw new TypeError(
      "payload-typeid: PostgreSQL adapter pool must support checked-out connections.",
    );
  }
  let destroy = false;
  try {
    await connection.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await connection.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [lockKey]);
    const result = await work(connection);
    await connection.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await connection.query("ROLLBACK");
    } catch {
      // The original error is the useful one; the connection is simply not reusable.
      destroy = true;
    }
    throw error;
  } finally {
    connection.release(destroy);
  }
}

export type FunctionSpec = {
  signature: string;
  body: string;
  returns: string;
  volatility: string;
  create: string;
};

/** Queues a missing function for creation; an existing one must match exactly or startup fails. */
export async function checkFunction(
  pool: PostgresQueryable,
  spec: FunctionSpec,
  statements: string[],
): Promise<void> {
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
    return;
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

export function readCheckConstraint(
  pool: PostgresQueryable,
  table: string,
  constraint: string,
  column: string,
) {
  return catalogRow(
    pool,
    `SELECT pg_get_constraintdef(c.oid) AS definition, c.contype AS type,
            c.convalidated AS validated, c.conkey = ARRAY[a.attnum]::smallint[] AS checks_column
       FROM pg_constraint c
       JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attname = $3
                          AND a.attnum > 0 AND NOT a.attisdropped
      WHERE c.conrelid = to_regclass($1) AND c.conname = $2`,
    [table, constraint, column],
  );
}

type CatalogRow = Record<string, unknown>;

export function checkConstraintMatches(
  state: CatalogRow,
  expected: string,
  normalize: (definition: string) => string = (definition) => definition,
): boolean {
  return (
    state.type === "c" &&
    state.validated === true &&
    state.checks_column === true &&
    normalize(String(state.definition)) === expected
  );
}

export function readTrigger(
  pool: PostgresQueryable,
  table: string,
  trigger: string,
  functionSignature: string,
) {
  return catalogRow(
    pool,
    `SELECT pg_get_triggerdef(t.oid) AS definition, t.tgenabled AS enabled,
            t.tgtype::integer AS trigger_type, t.tgnargs::integer AS argument_count,
            encode(t.tgargs, 'hex') AS arguments,
            t.tgfoid = to_regprocedure($3) AS function_matches,
            cardinality(t.tgattr) = 0 AS all_columns, t.tgqual IS NULL AS no_condition
       FROM pg_trigger t
      WHERE t.tgrelid = to_regclass($1) AND t.tgname = $2 AND NOT t.tgisinternal`,
    [table, trigger, functionSignature],
  );
}

export function triggerMatches(
  state: CatalogRow,
  expected: { type: number; events: string; args: string[] },
): boolean {
  const definition = String(state.definition);
  return (
    (state.enabled === "O" || state.enabled === "A") &&
    Number(state.trigger_type) === expected.type &&
    Number(state.argument_count) === expected.args.length &&
    state.arguments === Buffer.from(`${expected.args.join("\0")}\0`).toString("hex") &&
    state.function_matches === true &&
    state.all_columns === true &&
    state.no_condition === true &&
    definition.includes(`BEFORE ${expected.events}`) &&
    definition.includes("FOR EACH ROW")
  );
}
