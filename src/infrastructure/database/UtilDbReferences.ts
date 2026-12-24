import { getTableColumns, sql, type SQL } from "drizzle-orm";
import {
  getTableConfig,
  type PgColumn,
  type PgTable,
} from "drizzle-orm/pg-core";
import type { TDbOrTx } from "bedest-core";

/** A column that references a table's id through a foreign key. */
export interface IDbReference {
  schema: string;
  table: string;
  column: string;
  /** The referencing table has the `isDeleted` column of `baseColumns`. */
  softDeletes: boolean;
}

/**
 * Finds who points at a row by reading the foreign keys from the Postgres
 * catalog. A table added by an application is covered as soon as its
 * migration creates the foreign key: nothing has to be registered.
 */
export class UtilDbReferences {
  /** Every foreign key column that references `table.id`. */
  static async of(
    db: TDbOrTx,
    table: PgTable & { id: PgColumn },
  ): Promise<IDbReference[]> {
    const { name, schema } = getTableConfig(table);
    const res = await db.execute<{
      schema: string;
      table: string;
      column: string;
      softDeletes: boolean;
    }>(sql`
      SELECT
        n.nspname AS "schema",
        c.relname AS "table",
        a.attname AS "column",
        EXISTS (
          SELECT 1 FROM pg_attribute d
          WHERE d.attrelid = c.oid
            AND d.attname = 'isDeleted'
            AND d.atttypid = 'boolean'::regtype
            AND NOT d.attisdropped
        ) AS "softDeletes"
      FROM pg_constraint k
      JOIN pg_class c ON c.oid = k.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_class rc ON rc.oid = k.confrelid
      JOIN pg_namespace rn ON rn.oid = rc.relnamespace
      -- Composite keys, e.g. (tenantId, fileId): take the column that pairs
      -- with the referenced id.
      CROSS JOIN LATERAL unnest(k.conkey, k.confkey) AS p(own, referenced)
      JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = p.own
      JOIN pg_attribute ra ON ra.attrelid = k.confrelid AND ra.attnum = p.referenced
      WHERE k.contype = 'f'
        AND rn.nspname = ${schema ?? "public"}
        AND rc.relname = ${name}
        AND ra.attname = ${getTableColumns(table).id.name}
    `);
    return res.rows;
  }

  /**
   * Whether any of `references` holds `id`: active rows only, or also
   * soft-deleted ones (their foreign keys still block a hard delete). With
   * row-level security, call it in a scope that sees every tenant.
   */
  static async exists(
    db: TDbOrTx,
    references: IDbReference[],
    id: string,
    includeDeleted = false,
  ): Promise<boolean> {
    if (references.length === 0) {
      return false;
    }
    const checks = references.map((ref): SQL => {
      const active =
        ref.softDeletes && !includeDeleted
          ? sql` AND ${sql.identifier("isDeleted")} = false`
          : sql``;
      return sql`EXISTS (SELECT 1 FROM ${sql.identifier(ref.schema)}.${sql.identifier(ref.table)} WHERE ${sql.identifier(ref.column)} = ${id}${active})`;
    });
    const res = await db.execute<{ referenced: boolean }>(
      sql`SELECT (${sql.join(checks, sql` OR `)}) AS "referenced"`,
    );
    return res.rows[0]?.referenced === true;
  }
}
