import { createHash } from "node:crypto";
import type { Config, Payload } from "payload";
import {
  catalogRow,
  checkConstraintMatches,
  checkFunction,
  isTextColumn,
  type PostgresPool,
  type PostgresQueryable,
  qualifier,
  quoteLiteral,
  readCheckConstraint,
  readTrigger,
  resolveSchema,
  resolveTableName,
  resolveVersionTableName,
  tableNameForSlug,
  triggerMatches,
  type TypeIdTableGuard,
  identifierPattern,
  withInstallationLock,
} from "./shared.js";

const adaptersWithSecondarySchemaHooks = new WeakSet<object>();

type SecondaryTable = TypeIdTableGuard & {
  table: string;
  tableSchema: string;
  versionTable?: string;
};

async function validateSecondaryTypeIdSchema(
  payload: Payload,
  guards: ReadonlyArray<TypeIdTableGuard>,
  queryPool?: PostgresQueryable,
): Promise<SecondaryTable[] | undefined> {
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
  const schema = resolveSchema(db);
  const q = qualifier(schema);
  const pool = queryPool ?? db.pool;

  const resolved: SecondaryTable[] = [];
  for (const { slug, prefix, versioned } of guards) {
    const table = resolveTableName(db, slug);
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
    if (!isTextColumn(state.column_type) || state.required !== true || state.unique !== true) {
      throw new TypeError(
        `payload-typeid: secondary column "type_id" on table "${table}" for collection "${slug}" must be text or unbounded varchar, NOT NULL, and uniquely indexed (schema ${String(state.table_schema)}, found type ${String(state.column_type)}, NOT NULL ${String(state.required)}, unique ${String(state.unique)}). Complete the adoption migration before enabling the plugin.`,
      );
    }

    let versionTable: string | undefined;
    if (versioned) {
      versionTable = resolveVersionTableName(db, slug);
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
      if (!versionColumn || !isTextColumn(versionColumn.column_type)) {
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
    returns: "trigger",
    volatility: "v",
    create: `CREATE FUNCTION ${q(name)}() RETURNS trigger LANGUAGE plpgsql AS $$${body}$$;`,
  };
}

function secondaryGuardObjectName(table: string, suffix: string): string {
  const digest = createHash("sha256").update(table).digest("hex").slice(0, 16);
  return `payload_typeid_secondary_${digest}_${suffix}`;
}

export async function installSecondaryTypeIdDatabaseGuards(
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
  await withInstallationLock(
    db.pool,
    "payload-typeid:secondary-guard-installation",
    async (pool) => {
      const tables = await validateSecondaryTypeIdSchema(payload, guards, pool);
      if (!tables || tables.length === 0) return;

      const q = qualifier(db.schemaName);
      const statements: string[] = [];
      const spec = secondaryGuardFunctionSpec(q);
      await checkFunction(pool, spec, statements);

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
          const constraintState = await readCheckConstraint(
            pool,
            q(target.table),
            constraint,
            column,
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
            !checkConstraintMatches(constraintState, expectedConstraint, (definition) =>
              definition.replaceAll(`(${column})::text`, column),
            )
          ) {
            throw new TypeError(
              `payload-typeid: constraint "${constraint}" on table "${target.table}" for collection "${slug}" is invalid or does not match the required TypeID prefix and format check (found ${String(constraintState.definition)}). Repair it manually; startup will not replace existing constraints.`,
            );
          }

          const triggerState = await readTrigger(pool, q(target.table), trigger, spec.signature);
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
          } else if (
            !triggerMatches(triggerState, {
              type: target.parentTable ? 23 : 19,
              events: triggerEvents,
              args: triggerArguments,
            })
          ) {
            throw new TypeError(
              `payload-typeid: trigger "${trigger}" on table "${target.table}" is not active for ordinary updates or does not match the required immutable TypeID guard (${String(triggerState.definition)}). Repair it manually; startup will not replace existing triggers.`,
            );
          }
        }
      }

      if (statements.length > 0) {
        // PostgreSQL executes this multi-command query transactionally; a failed constraint leaves no partial guards.
        await pool.query(statements.join("\n"));
      }
    },
  );
}

type SchemaAdapter = {
  rawTables?: Record<string, { columns: Record<string, { notNull?: boolean }> }>;
  tableNameMap?: Map<string, string>;
  versionsSuffix?: string;
};

/**
 * Wraps the Payload database config so a PostgreSQL adapter's generated schema marks the secondary
 * identity columns NOT NULL. Other adapters, and configs without `init`, pass through unchanged.
 */
export function withSecondarySchemaHooks(
  database: Config["db"],
  guards: ReadonlyArray<TypeIdTableGuard>,
): Config["db"] {
  const databaseInit = database?.init;
  if (guards.length === 0 || !databaseInit) return database;
  return {
    ...database,
    init: (args: Parameters<typeof databaseInit>[0]) => {
      const adapter = databaseInit.call(database, args);
      if (adapter.name === "postgres" && !adaptersWithSecondarySchemaHooks.has(adapter)) {
        adaptersWithSecondarySchemaHooks.add(adapter);
        // Payload suppresses NOT NULL for fields with conditional Admin visibility. Keep
        // type_id hidden on create while making the database schema reflect the required
        // identity contract. These are the adapter's public beforeSchemaInit and raw-table
        // schema extension points, so migrations and schema push see the same invariant.
        const postgres = adapter as unknown as {
          beforeSchemaInit: Array<
            (args: {
              adapter: SchemaAdapter;
              schema: Record<string, unknown>;
            }) => Record<string, unknown>
          >;
          afterSchemaInit: Array<
            (args: {
              adapter: SchemaAdapter;
              schema: { tables: Record<string, Record<string, { notNull?: boolean }>> };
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
  };
}
